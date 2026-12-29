// What an add-on can bring, shown with a small one made up here: a wine cellar, with a reader for its list, a price source, a
// tax rule, a guide and words of its own. (The one that ships with the app has its own tests: src/addons/property.)
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { parseSetup, serialiseSetup } from "@/core/decisions/file";
import { buildPositionBook, instrumentKey } from "@/core/engine/positions";
import { buy, mkAccount, mkInstrument, sell } from "@/core/engine/testutil";
import { buildAnalytics } from "@/core/analytics/context";
import { detectAll, parserById, PARSERS } from "@/core/importers/bespoke/registry";
import type { BespokeParser } from "@/core/importers/bespoke/types";
import { READER_DEFAULTS } from "@/core/importers/resolve";
import { READER_GUIDES } from "@/core/importers/readerGuides";
import { inKindRow, tradeRow } from "@/core/importers/readerKit";
import { commitStatement, readStatement } from "@/core/importers/statementImport";
import { createDefaultSources, resolveSources, PRICE_SOURCES } from "@/core/market/resolve";
import type { PriceSource } from "@/core/market/types";
import { D, ZERO } from "@/core/model/decimal";
import { ACCOUNT_TYPES, ASSET_CLASSES, HOLDING_ACCOUNT_TYPES, INSTRUMENT_KINDS, PORTFOLIO_ACCOUNT_TYPES, type AccountType, type AssetClass, type InstrumentKind } from "@/core/model/enums";
import { AddOnMissing, unknownKinds } from "@/core/model/known";
import { ACCOUNT_TYPE_KEYS, ASSET_CLASS_KEYS, INSTRUMENT_KIND_KEYS } from "@/core/model/labelKeys";
import * as repo from "@/core/repo";
import { DOCUMENT_GUIDES, GUIDES_BY_ID, guideById, guideOf } from "@/core/settle/catalogue";
import { CLASS_OF_KIND } from "@/core/tax/classify";
import { capitalGains } from "@/core/tax/gains";
import { GAIN_RULES, TAX_CLASSES, type TaxClass } from "@/core/tax/rules";
import { t, type StringKey } from "@/strings";
import { hasAddOns, installAddOn } from "./install";
import { ADD_ON_INTERFACE, type AddOn } from "./types";

/** The ids it brings, as the app's own types. (A kind of account, holding or asset can also be declared: see model/enums.ts.) */
const own = <T extends string>(id: string): T => id as T;
const CELLAR = own<AccountType>("wine_cellar");
const WINE = own<InstrumentKind>("wine");
const WINES = own<AssetClass>("wines");
const WINE_TAXED = own<TaxClass>("wine");
const word = (key: string) => own<StringKey>(key);

/** The cellar's list: Date,What,Wine,Bottles,Paid. */
const cellarList: BespokeParser = {
  id: "wine_cellar_list",
  label: "Wine cellar (CSV)",
  accountTypes: [CELLAR],
  detect: async (input) => (new TextDecoder().decode(input.bytes).startsWith("Date,What,Wine,Bottles,Paid") ? 0.95 : 0),
  async parse(input) {
    const lines = new TextDecoder().decode(input.bytes).trim().split("\n").slice(1);
    const rows = lines.map((line, i) => {
      const [date, what, wine, bottles, paid] = line.split(",") as [string, string, string, string, string];
      const base = { tradeDate: date, currency: "INR", narration: line, rowIndex: i, raw: { line } };
      return what === "bought" ? tradeRow("BUY", base, wine, D(bottles), null, D(paid), ZERO) : inKindRow("WITHDRAWAL", base, wine, D(bottles), null);
    });
    return { rows, warnings: [], checkpoints: [], instrumentsSeen: [...new Set(lines.map((l) => l.split(",")[2]!))].map((symbol) => ({ symbol, kind: WINE })) };
  },
};
const merchant: PriceSource = { id: "wine_merchant", supports: (i) => i.kind === WINE, fetchDaily: async () => ({ points: [] }) };

const cellar: AddOn = {
  name: "wine",
  interface: ADD_ON_INTERFACE,
  install(fill) {
    fill.words({ wine: { account: "Wine cellar", kind: "Wine", class: "Wines", guide: { title: "Wine cellar list", steps: "Cellar → Lists → Save as CSV", format: "CSV", range: "everything so far" } } });
    fill.list(ACCOUNT_TYPES, [CELLAR], (x) => x === "physical");
    fill.list(INSTRUMENT_KINDS, [WINE]);
    fill.list(ASSET_CLASSES, [WINES], (x) => x === "cash");
    fill.record(ACCOUNT_TYPE_KEYS, { [CELLAR]: word("wine.account") }, "physical");
    fill.record(INSTRUMENT_KIND_KEYS, { [WINE]: word("wine.kind") });
    fill.record(ASSET_CLASS_KEYS, { [WINES]: word("wine.class") }, "cash");
    fill.set(PORTFOLIO_ACCOUNT_TYPES, [CELLAR]);
    fill.set(HOLDING_ACCOUNT_TYPES, [CELLAR]);
    fill.list(PARSERS, [cellarList]);
    fill.map(READER_DEFAULTS, [[cellarList.id, () => ({ kind: WINE, currency: "INR", assetClass: WINES, geography: "india", liquidity: "illiquid" })]]);
    fill.record(READER_GUIDES, { [cellarList.id]: "wine-cellar-list" });
    const guide = guideOf({ id: "wine-cellar-list", institution: "Wine cellar", account: "Wine cellar", title: word("wine.guide.title"), steps: word("wine.guide.steps"), format: word("wine.guide.format"), range: word("wine.guide.range"), saveAs: "wine/cellar.csv" });
    fill.list(DOCUMENT_GUIDES, [guide]);
    fill.map(GUIDES_BY_ID, [[guide.id, guide]]);
    fill.list(PRICE_SOURCES, [() => merchant]);
    // taxed as jewellery is: 24 months, then 12.5%
    fill.list(TAX_CLASSES, [WINE_TAXED]);
    const short = { rate: { type: "slab" }, charge: "normal", act1961: null, act2025: null } as const;
    const long = { rate: { type: "flat", percent: "12.5" }, charge: "112", act1961: "112", act2025: "197" } as const;
    fill.list(GAIN_RULES, [{ row: "wine", classes: [WINE_TAXED], longTermMonths: 24, short, long, sure: true }]);
    fill.map(CLASS_OF_KIND, [[WINE, { taxClass: WINE_TAXED }]]);
  },
};

const file = (text: string) => ({ filename: "cellar.csv", bytes: new TextEncoder().encode(text) });
const LIST = ["Date,What,Wine,Bottles,Paid", "2024-01-05,bought,NASHIK RED,24,24000", "2024-02-05,bought,NANDI WHITE,6,3000", "2024-03-05,gave,NASHIK RED,1,0", ""].join("\n");

async function importList(db: Db, accountId: string) {
  const account = (await repo.getAccount(db, accountId))!;
  const read = await readStatement({ ...file(LIST), sha256: "cellar", day: "2024-06-01" }, { kind: "parser", id: cellarList.id, label: cellarList.label, parser: cellarList }, account);
  return commitStatement(db, account, read);
}

describe("an add-on brings kinds, readers, prices, tax rules, guides and words", () => {
  let takeOut: () => void;
  beforeEach(() => {
    takeOut = installAddOn(cellar);
  });
  afterEach(() => takeOut());

  it("its kinds stand where it puts them, in its words", () => {
    expect(ACCOUNT_TYPES[ACCOUNT_TYPES.indexOf("physical") - 1]).toBe(CELLAR);
    expect(Object.keys(ACCOUNT_TYPE_KEYS)[Object.keys(ACCOUNT_TYPE_KEYS).indexOf("physical") - 1]).toBe(CELLAR);
    expect([t(ACCOUNT_TYPE_KEYS[CELLAR]!), t(INSTRUMENT_KIND_KEYS[WINE]!), t(ASSET_CLASS_KEYS[WINES]!)]).toEqual(["Wine cellar", "Wine", "Wines"]);
    expect(guideById(READER_GUIDES[cellarList.id]!)).toMatchObject({ title: "Wine cellar list", steps: "Cellar → Lists → Save as CSV" });
  });

  it("its reader is found by the file, and its price source for its holdings", async () => {
    expect((await detectAll(file(LIST)))[0]).toMatchObject({ parser: { id: cellarList.id }, confidence: 0.95 });
    const sources = createDefaultSources({ usdInr: () => null });
    expect(resolveSources(mkInstrument({ kind: WINE, assetClass: WINES, symbol: "NASHIK RED" }), sources).map((s) => s.id)).toContain(merchant.id);
    expect(resolveSources(mkInstrument({ kind: "equity", symbol: "INFY" }), sources).map((s) => s.id)).not.toContain(merchant.id);
  });

  it("its list is imported once, as its kind of holding, and gone when the import is deleted", async () => {
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { institution: "Wine cellar", name: "First", type: CELLAR, currency: "INR", country: "IN" });
    const { commit } = await importList(db, account.id);
    const made = await repo.listInstruments(db);
    expect(made.map((i) => [i.symbol, i.kind, i.assetClass]).sort()).toEqual([["NANDI WHITE", "wine", "wines"], ["NASHIK RED", "wine", "wines"]]);
    const red = made.find((i) => i.symbol === "NASHIK RED")!.id;
    const txns = await repo.allTransactions(db);
    // 24 bought, one given away
    expect(buildPositionBook(txns).get(instrumentKey(account.id, red))!.quantity.toFixed()).toBe("23");
    expect((await importList(db, account.id)).nothingNew).toBe(true);
    const { deleteImport } = await import("@/core/importers/commit");
    await deleteImport(db, commit!.batchId);
    expect(await repo.allTransactions(db)).toEqual([]);
    close();
  });

  it("its tax rule: a gain is taxed by it, and set off with the year's others", () => {
    const account = mkAccount({ id: "cellar", type: CELLAR });
    const red = mkInstrument({ id: "red", kind: WINE, assetClass: WINES });
    const share = mkInstrument({ id: "share", exchange: "NSE" });
    const broker = mkAccount({ id: "broker", type: "broker" });
    const transactions = [
      buy(account.id, red.id, "2020-01-06", 24, 1000),
      sell(account.id, red.id, "2024-08-05", 12, 1700),
      buy(broker.id, share.id, "2024-07-01", 10, 100),
      sell(broker.id, share.id, "2024-08-05", 10, 90),
    ];
    const input = { accounts: [account, broker], instruments: [red, share], transactions, prices: [], fxRates: [], valuations: [] };
    const { lines, years } = capitalGains(buildAnalytics(input));
    expect(lines.map((l) => [l.taxClass, l.term, l.row, l.gainForTax.toFixed()])).toEqual([["listed_equity", "short", "shares", "-100"], ["wine", "long", "wine", "8400"]]);
    const b = years.find((x) => x.fy === 2024)!.buckets.find((x) => x.term === "long")!;
    expect([b.net, b.setOffCurrent, b.taxable, b.tax!].map((x) => x.toFixed())).toEqual(["8400", "100", "8300", "1037.5"]);
  });
});

describe("an add-on and the app it is put into", () => {
  it("one written for another version of the interface is refused, and nothing of it stays", () => {
    expect(() => installAddOn({ ...cellar, interface: ADD_ON_INTERFACE + 1 })).toThrow(/version/);
    expect(ACCOUNT_TYPES).not.toContain(CELLAR);
  });

  it("one that ships with the app is in every copy, so it does not make this one a copy with an add-on", () => {
    const had = hasAddOns(); // a clone may have one of its own
    const withShipped = installAddOn({ ...cellar, shipped: true });
    expect(hasAddOns()).toBe(had);
    withShipped();
    const withOwn = installAddOn(cellar);
    expect(hasAddOns()).toBe(true);
    withOwn();
    expect(hasAddOns()).toBe(had);
  });

  it("taken out, every list is as it was; one that fails half-way leaves nothing behind", () => {
    const state = () => JSON.stringify([ACCOUNT_TYPES, INSTRUMENT_KINDS, ASSET_CLASSES, ACCOUNT_TYPE_KEYS, ASSET_CLASS_KEYS, [...PORTFOLIO_ACCOUNT_TYPES], [...READER_DEFAULTS.keys()], GAIN_RULES.length, PARSERS.map((p) => p.id), DOCUMENT_GUIDES.map((g) => g.id), GAIN_RULES, Object.keys(READER_GUIDES)]);
    const before = state();
    installAddOn(cellar)();
    expect(state()).toBe(before);
    expect(() =>
      installAddOn({
        ...cellar,
        install(fill) {
          cellar.install(fill);
          throw new Error("half-way");
        },
      }),
    ).toThrow("half-way");
    expect(state()).toBe(before);
    expect(parserById(cellarList.id)).toBeUndefined();
    expect(t(word("wine.account"))).toBe("wine.account");
  });

  it("data made with it, opened without it: the kinds it holds are named, and a setup file with them is refused whole", async () => {
    const takeOut = installAddOn(cellar);
    const { db, exec, close } = await testDb();
    let setup: string;
    try {
      await perform(db, "account.create", { institution: "Wine cellar", name: "First", type: CELLAR, currency: "INR", country: "IN" });
      await perform(db, "instrument.create", { kind: WINE, name: "Nashik red", symbol: "NASHIK RED", currency: "INR", assetClass: WINES, geography: "india" });
      setup = await serialiseSetup(db);
      expect(await unknownKinds(exec)).toEqual([]);
      expect(parseSetup(setup).decisions).toHaveLength(2);
    } finally {
      takeOut();
    }
    expect(await unknownKinds(exec)).toEqual(["wine", "wine_cellar", "wines"]);
    expect(() => parseSetup(setup)).toThrow(AddOnMissing);
    expect(() => parseSetup(setup)).toThrow(/wine, wine_cellar, wines/);
    close();
  });

  it("a kind that only an edit or a target brings is named too, in the setup file and in the database", async () => {
    const takeOut = installAddOn(cellar);
    const { db, exec, close } = await testDb();
    const setups: string[] = [];
    try {
      const account = await perform(db, "account.create", { institution: "Bank", name: "First", type: "bank", currency: "INR", country: "IN" });
      const holding = await perform(db, "instrument.create", { kind: "equity", name: "Nashik red", symbol: "NASHIK RED", currency: "INR", assetClass: "equity", geography: "india" });
      const plain = await serialiseSetup(db);
      for (const change of [
        () => perform(db, "account.update", { id: account.id, patch: { type: CELLAR } }),
        () => perform(db, "instrument.update", { id: holding.id, patch: { kind: WINE } }),
        () => perform(db, "targets.replace", { dimension: "asset_class", rows: [{ key: "equity", targetPct: D(60) }, { key: WINES, targetPct: D(40) }] }),
      ]) {
        const before = parseSetup(await serialiseSetup(db)).decisions.length;
        await change();
        const all = JSON.parse(await serialiseSetup(db)) as { decisions: unknown[] };
        // this change alone, on top of the two plain decisions
        setups.push(JSON.stringify({ ...all, decisions: [...(JSON.parse(plain) as { decisions: unknown[] }).decisions, ...all.decisions.slice(before)] }));
      }
      for (const s of setups) expect(parseSetup(s).decisions).toHaveLength(3);
      setups.push(plain);
    } finally {
      takeOut();
    }
    const named = (s: string) => {
      try {
        parseSetup(s);
        return [];
      } catch (e) {
        return (e as AddOnMissing).kinds;
      }
    };
    expect(setups.map(named)).toEqual([[CELLAR], [WINE], [WINES], []]);
    expect(await unknownKinds(exec)).toEqual(["wine", "wine_cellar", "wines"]);
    close();
  });
});
