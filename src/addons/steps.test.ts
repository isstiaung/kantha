// Add-ons beside each other: two that act on the same file, what is booked with a row, and one that cannot be put in.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { ACCOUNT_STEPS, type AccountStep } from "@/core/importers/accountSteps";
import { PARSERS } from "@/core/importers/bespoke/registry";
import type { BespokeParser } from "@/core/importers/bespoke/types";
import { MONEY_CODES, tradeRow } from "@/core/importers/readerKit";
import { READER_DEFAULTS } from "@/core/importers/resolve";
import { commitStatement, readStatement } from "@/core/importers/statementImport";
import { manualTemplate } from "@/core/importers/template/template";
import type { CanonicalRow } from "@/core/importers/types";
import { resizeAdjustments } from "@/core/importers/opening";
import { D, ZERO } from "@/core/model/decimal";
import { unknownKinds } from "@/core/model/known";
import * as repo from "@/core/repo";
import { INTEREST_TOPICS, tdsGroupOf } from "@/core/taxdocs/figures";
import type { TaxTopic } from "@/core/taxdocs/types";
import { addOnProblems, fromAddOn, installAddOn, installFolder } from "./install";
import { ADD_ON as property } from "./property";
import { ADD_ON_INTERFACE, type AddOn, type Fill } from "./types";

const taken: (() => void)[] = [];
afterEach(() => {
  while (taken.length > 0) taken.pop()!();
  addOnProblems.length = 0;
});
const addOn = (name: string, install: (fill: Fill) => void, more: Partial<AddOn> = {}): AddOn => ({ name, interface: ADD_ON_INTERFACE, install, ...more });
const put = (name: string, install: (fill: Fill) => void) => taken.push(installAddOn(addOn(name, install)));

/** Date,Share,Units,Paid */
const list: BespokeParser = {
  id: "sample_list",
  label: "Sample list",
  accountTypes: ["broker"],
  detect: async () => 0.95,
  async parse(input) {
    const lines = new TextDecoder().decode(input.bytes).trim().split("\n").slice(1);
    const rows = lines.map((line, rowIndex) => {
      const [tradeDate, share, units, paid] = line.split(",") as [string, string, string, string];
      return tradeRow("BUY", { tradeDate, currency: "INR", narration: line, rowIndex, raw: { line } }, share, D(units), null, D(paid), ZERO);
    });
    return { rows, warnings: [], checkpoints: [], instrumentsSeen: [{ symbol: "ALPHA", kind: "equity" }] };
  },
};
const beside = (row: CanonicalRow, more: Partial<CanonicalRow>): CanonicalRow => ({ tradeDate: row.tradeDate, type: "BUY", amount: D(1), fees: ZERO, taxes: ZERO, currency: "INR", rowIndex: row.rowIndex, raw: {}, ...more });
const units = { quantity: D(1), price: D(1) };
/** Books one unit of `symbol` beside every row. */
const books = (symbol: string): AccountStep => ({
  id: symbol,
  before: async () => ({ seen: (soFar) => [...soFar, { symbol, kind: "equity" }], booked: (row) => [row, beside(row, { ...units, instrumentRef: { symbol }, narration: symbol })] }),
});

async function importList(db: Db) {
  const account = await repo.createAccount(db, { institution: "Sample", name: "Broker", type: "broker", currency: "INR", country: "IN" });
  const bytes = new TextEncoder().encode("Date,Share,Units,Paid\n2024-01-05,ALPHA,10,1000\n");
  const read = await readStatement({ filename: "a.csv", bytes, sha256: "a", day: "2024-06-01" }, { kind: "parser", id: list.id, label: list.label, parser: list }, account);
  await commitStatement(db, account, read);
  return repo.allTransactions(db);
}
const withReader = () =>
  put("reader", (fill) => {
    fill.list(PARSERS, [list]);
    fill.map(READER_DEFAULTS, [[list.id, () => ({ kind: "equity", currency: "INR", assetClass: "equity", geography: "india", liquidity: "liquid" })]]);
  });

describe("steps of add-ons on one file", () => {
  it("two that each book a row beside the file's: both are booked", async () => {
    withReader();
    put("a", (fill) => fill.list(ACCOUNT_STEPS, [books("AAA")]));
    put("b", (fill) => fill.list(ACCOUNT_STEPS, [books("BBB")]));
    const { db, close } = await testDb();
    const rows = await importList(db);
    const symbol = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.symbol]));
    expect(rows.map((t) => symbol.get(t.instrumentId!)).sort()).toEqual(["AAA", "ALPHA", "BBB"]);
    close();
  });

  it("a row deleted by hand takes what was booked with it, money alone too", async () => {
    withReader();
    put("a", (fill) => fill.list(ACCOUNT_STEPS, [books("AAA"), { id: "fee", before: async () => ({ booked: (row) => [row, beside(row, { type: "FEE", amount: D(7) })] }) }]));
    const { db, close } = await testDb();
    const rows = await importList(db);
    expect(rows.map((t) => t.type).sort()).toEqual(["BUY", "BUY", "FEE"]);
    await perform(db, "txn.delete", { id: rows.find((t) => t.sourceRowHash !== null)!.id });
    expect(await repo.allTransactions(db)).toEqual([]);
    close();
  });

  it("a row in a holding that was not listed is never left out quietly: the import fails and adds nothing", async () => {
    withReader();
    put("a", (fill) => fill.list(ACCOUNT_STEPS, [{ ...books("AAA"), before: async () => ({ booked: (row) => [row, beside(row, { ...units, instrumentRef: { symbol: "AAA" } })] }) }]));
    const { db, close } = await testDb();
    await expect(importList(db)).rejects.toThrow(/books a row in AAA/);
    expect(await repo.allTransactions(db)).toEqual([]);
    expect(await repo.listImportBatches(db)).toEqual([]);
    close();
  });
});

describe("a step whose add-on brings no kind", () => {
  it("its rows are its own by their mark, and without the add-on the data says it lacks one", async () => {
    const { db, exec, close } = await testDb();
    const takeOut = installAddOn(addOn("a", (fill) => fill.list(ACCOUNT_STEPS, [{ id: "own-opening" }])));
    const bank = await repo.createAccount(db, { institution: "Sample", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const row = { accountId: bank.id, instrumentId: null, quantity: null, price: null, fees: ZERO, taxes: ZERO, currency: "INR", narration: "sample" };
    await repo.createTransaction(db, { ...row, type: "OPENING_BALANCE", tradeDate: "2024-01-01", amount: D(500), raw: { addOnStep: "own-opening" } });
    await resizeAdjustments(db, bank.id, "2000-01-01");
    expect((await repo.allTransactions(db)).map((t) => t.amount.toFixed())).toEqual(["500"]);
    expect(await unknownKinds(exec)).toEqual([]);
    takeOut();
    expect(await unknownKinds(exec)).toEqual(["own-opening"]);
    close();
  });
});

describe("docs/ADD-ONS.md", () => {
  it("names only lists that are where it says", () => {
    const rows = readFileSync("docs/ADD-ONS.md", "utf8").split("\n").filter((l) => /^\| \**`[A-Z]/.test(l));
    expect(rows.length).toBeGreaterThan(25);
    for (const row of rows) {
      const [, names, where] = row.split("|") as [string, string, string];
      const files = [...where.matchAll(/`([^`]+)`/g)].map((m) => readFileSync(`src/${m[1]}`, "utf8"));
      for (const [, name] of names.matchAll(/`([^`]+)`/g)) expect(files.some((f) => new RegExp(`export const ${name}\\b`).test(f)), `${name} in ${where}`).toBe(true);
    }
  });
});

describe("lists of the app that an add-on adds to are read as they are now", () => {
  it("a currency added to the app's is one the CSV template takes", async () => {
    put("a", (fill) => fill.set(MONEY_CODES, ["XTS"]));
    const text = "date,account,type,asset,quantity,price,amount,currency\n2024-01-02,Ex,buy,SAMPLE,10,100,,XTS\n";
    const r = await manualTemplate.parse({ filename: "t.csv", bytes: new TextEncoder().encode(text) }, { accountCurrency: "INR", part: "Ex" });
    expect(r.rows).toHaveLength(1);
  });

  it("a word every object has is no type of row", async () => {
    const text = "date,account,type,asset,quantity,price,amount,currency\n2024-01-02,Ex,constructor,,,,100,INR\n2024-01-02,Ex,__proto__,,,,100,INR\n";
    const r = await manualTemplate.parse({ filename: "t.csv", bytes: new TextEncoder().encode(text) }, { accountCurrency: "INR", part: "Ex" });
    expect(r.rows).toEqual([]);
  });

  it("the tax cut on a kind of interest added to the app's is interest's", () => {
    const topic = "interest.sample" as TaxTopic;
    expect(tdsGroupOf(topic)).toBe("other");
    put("a", (fill) => fill.list(INTEREST_TOPICS as readonly TaxTopic[], [topic]));
    expect(tdsGroupOf(topic)).toBe("interest");
  });

  it("what an add-on put into a list is known from the app's own, until it is taken out", () => {
    put("reader", (fill) => fill.list(PARSERS, [list]));
    expect([fromAddOn(list), fromAddOn(PARSERS[0])]).toEqual([true, false]);
    taken.pop()!();
    expect(fromAddOn(list)).toBe(false);
  });
});

describe("an add-on that cannot be put in", () => {
  it("is named with its folder and the reason, and the others stay", () => {
    installFolder("empty", undefined);
    installFolder("copied", addOn("copied", () => {}, { shipped: true }));
    installFolder("newer", addOn("newer", () => {}, { interface: ADD_ON_INTERFACE + 1 }));
    installFolder("throws", addOn("throws", (fill) => {
      fill.list(PARSERS, [list]);
      throw new Error("no such list");
    }));
    installFolder("again", addOn("again", (fill) => fill.list(PARSERS, [{ ...list, id: PARSERS[0]!.id }])));
    installFolder("property", property);
    expect(addOnProblems).toEqual([
      "src/addons/empty: its index.ts exports no ADD_ON",
      "src/addons/copied: leave out `shipped`: it is only for the add-ons that come with the app",
      `src/addons/newer: it is written for version ${ADD_ON_INTERFACE + 1} of the add-on interface, and this app has version ${ADD_ON_INTERFACE} (src/addons/types.ts)`,
      "src/addons/throws: no such list",
      `src/addons/again: there is already a reader with the id "${PARSERS[0]!.id}"`,
    ]);
    // what it had put in before it failed is taken out again
    expect(PARSERS).not.toContain(list);
  });
});
