import { afterEach, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account, Instrument, NewTransaction } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { eachMonthEnd } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { reconcileAccounts } from "@/core/reconcile";
import { openItems } from "@/core/settle/items";
import { acceptItem } from "@/core/settle/state";
import { confirmTransfer } from "@/core/transfers";
import { balanceCashlessAccounts } from "@/core/holdings/cashless";
import { fyLabel } from "@/core/analytics";
import { addCatalog, DEFAULT_LOCALE, en, setLocale, type Catalog } from "@/strings";
import { buildSnapshot, fyKey, isHandRow, lastCompleteDay, snapshotStrings, UUID_RE } from "./build";
import { diffSnapshots, groupDifferences, sameValue, sectionsNotCompared } from "./diff";
import { SECTION_IDS, parseSnapshot, serializeSnapshot, type ResultsSnapshot } from "./types";

const AS_OF = "2024-12-31";

// -- A synthetic world, loadable in either order ------------------------------------------------------------------------------

type Tag = string;
const ACCOUNTS: [Tag, repo.AccountInput][] = [
  ["hdfc", { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" }],
  ["zerodha", { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" }],
  ["indm", { name: "US Stocks", institution: "INDmoney", type: "broker", currency: "USD", country: "IN" }],
  ["amex", { name: "Card", institution: "Amex", type: "credit_card", currency: "INR", country: "IN" }],
  ["canara", { name: "Savings", institution: "Canara Bank", type: "bank", currency: "INR", country: "IN" }],
  ["epf", { name: "EPF", institution: "EPFO", type: "epf", currency: "INR", country: "IN" }],
];
const INSTRUMENTS: [Tag, repo.InstrumentInput][] = [
  ["rel", { kind: "equity", name: "Sample Industries", symbol: "SAMPLE", isin: "INE000X01011", currency: "INR", assetClass: "equity", geography: "india", priceSource: "yahoo" }],
  ["fund", { kind: "mf", name: "Sample Flexi Cap Fund", isin: "INF000X01022", currency: "INR", assetClass: "equity", geography: "india", priceSource: "mfapi" }],
  ["fund2", { kind: "mf", name: "Sample Large Cap Fund", isin: "INF000X01033", currency: "INR", assetClass: "equity", geography: "india" }],
  ["aapl", { kind: "equity", name: "Apple", symbol: "AAPL", currency: "USD", assetClass: "equity", geography: "us" }],
  ["sgb", { kind: "sgb", name: "SGB 2031", symbol: "SGBTEST", currency: "INR", assetClass: "gold", geography: "india", identifiers: { gold: "24k" } }],
];
interface Row {
  tag: Tag;
  account: Tag;
  instrument?: Tag;
  type: NewTransaction["type"];
  date: string;
  amount: string;
  fees?: string;
  taxes?: string;
  quantity?: string;
  price?: string;
  narration?: string;
  hand?: boolean;
  currency?: string;
}
const ROWS: Row[] = [
  { tag: "h0", account: "hdfc", type: "OPENING_BALANCE", date: "2024-01-01", amount: "500000" },
  { tag: "h1", account: "hdfc", type: "WITHDRAWAL", date: "2024-01-15", amount: "200000", narration: "NEFT ZERODHA BROKING" },
  { tag: "h2", account: "hdfc", type: "DEPOSIT", date: "2024-02-01", amount: "150000", narration: "SALARY" },
  { tag: "h3", account: "hdfc", type: "WITHDRAWAL", date: "2024-03-10", amount: "20000", narration: "AMEX CARD PAYMENT" },
  { tag: "h4", account: "hdfc", type: "INTEREST", date: "2024-06-30", amount: "1234.56", narration: "SB INTEREST" },
  { tag: "h5", account: "hdfc", type: "WITHDRAWAL", date: "2024-09-05", amount: "79990", narration: "REMIT INDMONEY" },
  { tag: "h6", account: "hdfc", type: "DEPOSIT", date: "2024-12-10", amount: "150000", narration: "SALARY" },
  { tag: "z0", account: "zerodha", type: "DEPOSIT", date: "2024-01-15", amount: "200000" },
  { tag: "z1", account: "zerodha", instrument: "rel", type: "BUY", date: "2024-01-20", quantity: "10", price: "2500", amount: "25000", fees: "20", taxes: "25" },
  { tag: "z2", account: "zerodha", instrument: "fund", type: "BUY", date: "2024-02-05", quantity: "1000.123", price: "50.5", amount: "50506.21" },
  { tag: "z3", account: "zerodha", instrument: "sgb", type: "BUY", date: "2024-03-01", quantity: "5", price: "6000", amount: "30000" },
  { tag: "z4", account: "zerodha", instrument: "rel", type: "SELL", date: "2024-05-10", quantity: "4", price: "2900", amount: "11600", fees: "15", taxes: "12" },
  { tag: "z5", account: "zerodha", instrument: "rel", type: "DIVIDEND", date: "2024-08-20", amount: "90", taxes: "9" },
  { tag: "z6", account: "zerodha", instrument: "rel", type: "BUY", date: "2024-11-15", quantity: "2", price: "2700", amount: "5400" },
  { tag: "u0", account: "indm", type: "DEPOSIT", date: "2024-09-06", amount: "950", currency: "USD" },
  { tag: "u1", account: "indm", instrument: "aapl", type: "BUY", date: "2024-09-10", quantity: "2.5", price: "220", amount: "550", fees: "1", currency: "USD" },
  { tag: "u2", account: "indm", instrument: "aapl", type: "DIVIDEND", date: "2024-11-20", amount: "0.62", taxes: "0.15", currency: "USD" },
  { tag: "a0", account: "amex", type: "CARD_SPEND", date: "2024-02-20", amount: "20000" },
  { tag: "a1", account: "amex", type: "CARD_PAYMENT", date: "2024-03-11", amount: "20000" },
  { tag: "a2", account: "amex", type: "CARD_SPEND", date: "2024-12-05", amount: "3456.78" },
  { tag: "c0", account: "canara", type: "DEPOSIT", date: "2024-04-01", amount: "10000", hand: true },
  { tag: "c1", account: "canara", type: "INTEREST", date: "2024-12-20", amount: "75.25", hand: true },
];
const LINKS: [Tag, Tag][] = [
  ["h1", "z0"],
  ["h3", "a1"],
  ["h5", "u0"],
];

interface World {
  db: Db;
  close: () => void;
  account: Map<Tag, Account>;
  instrument: Map<Tag, Instrument>;
  txn: Map<Tag, string>;
}

/** Load the world; `reverse` inserts everything in the opposite order (other ids, other creation times). */
async function load(reverse: boolean): Promise<World> {
  const { db, close } = await testDb();
  const order = <T>(xs: readonly T[]) => (reverse ? [...xs].reverse() : [...xs]);
  const account = new Map<Tag, Account>();
  for (const [tag, input] of order(ACCOUNTS)) account.set(tag, await repo.createAccount(db, input));
  const instrument = new Map<Tag, Instrument>();
  for (const [tag, input] of order(INSTRUMENTS)) instrument.set(tag, await repo.createInstrument(db, input));
  const batches = new Map<Tag, string>();
  for (const [tag] of order(ACCOUNTS)) {
    if (tag === "canara" || tag === "epf") continue;
    const b = await repo.createImportBatch(db, { source: "generic", accountId: account.get(tag)!.id, filename: `${tag}.csv`, sha256: `sha-${tag}`, storedPath: null, rowCount: 1, params: {} });
    batches.set(tag, b.id);
  }
  const txn = new Map<Tag, string>();
  for (const r of order(ROWS)) {
    const a = account.get(r.account)!;
    const t = await repo.createTransaction(db, {
      accountId: a.id,
      instrumentId: r.instrument ? instrument.get(r.instrument)!.id : null,
      type: r.type,
      tradeDate: r.date,
      quantity: r.quantity ? D(r.quantity) : null,
      price: r.price ? D(r.price) : null,
      amount: D(r.amount),
      fees: D(r.fees ?? 0),
      taxes: D(r.taxes ?? 0),
      currency: r.currency ?? a.currency,
      narration: r.narration ?? null,
      importBatchId: r.hand ? null : batches.get(r.account)!,
    });
    txn.set(r.tag, t.id);
  }
  for (const [o, i] of order(LINKS)) await confirmTransfer(db, { fromTxnId: txn.get(o)!, toTxnId: txn.get(i)!, madeBy: "you" });
  const id = (tag: Tag) => instrument.get(tag)!.id;
  const price = (tag: Tag, date: string, p: string, currency = "INR", source = "test") => ({ instrumentId: id(tag), date, price: D(p), currency, source });
  await repo.upsertPrices(
    db,
    order([
      price("rel", "2024-01-20", "2500"),
      price("rel", "2024-06-28", "2950"),
      price("rel", "2024-12-31", "2800"),
      price("fund", "2024-02-05", "50.5"),
      price("fund", "2024-06-28", "55.2"),
      price("fund", "2024-12-31", "58.75"),
      price("aapl", "2024-09-10", "220", "USD"),
      price("aapl", "2024-12-31", "250", "USD"),
      price("sgb", "2024-03-01", "6000"),
      price("sgb", "2024-12-31", "7600", "INR", "manual"),
    ]),
  );
  await repo.upsertFxRates(db, order([
    { base: "USD", quote: "INR", date: "2024-09-05", rate: D("84.2"), source: "test" },
    { base: "USD", quote: "INR", date: "2024-12-31", rate: D("85.6"), source: "test" },
  ]));
  const hdfcCash = (through: string) => ROWS.filter((r) => r.account === "hdfc" && r.date <= through).reduce((s, r) => (r.type === "WITHDRAWAL" ? s.minus(r.amount) : s.plus(r.amount)), D(0));
  const cps = [
    { accountId: account.get("hdfc")!.id, date: "2024-06-30", kind: "balance" as const, value: hdfcCash("2024-06-30"), currency: "INR", source: "generic" },
    // printed ₹10 above what the rows reach: a mismatch on Reconcile and on To settle
    { accountId: account.get("hdfc")!.id, date: "2024-12-31", kind: "balance" as const, value: hdfcCash("2024-12-31").plus(10), currency: "INR", source: "generic" },
    { accountId: account.get("amex")!.id, date: "2024-12-31", kind: "balance" as const, value: D("3456.78"), currency: "INR", source: "generic" },
    { accountId: account.get("zerodha")!.id, date: "2024-12-31", kind: "holding" as const, instrumentId: id("rel"), quantity: D(8), currency: "INR", source: "nsdl_cdsl_cas" },
    { accountId: account.get("zerodha")!.id, date: "2024-12-31", kind: "holding" as const, instrumentId: id("sgb"), quantity: D(5), currency: "INR", source: "nsdl_cdsl_cas" },
  ];
  for (const cp of order(cps)) await repo.addCheckpoint(db, cp);
  await repo.addValuation(db, { accountId: account.get("epf")!.id, date: "2024-12-31", value: D("300000"), currency: "INR" });
  await repo.saveAppSettings(db, { staleDays: 10 });
  await repo.upsertTarget(db, { dimension: "asset_class", key: "equity", targetPct: D(60) });
  const goal = await repo.createGoal(db, { name: "House", targetAmount: D(5000000), targetDate: "2029-03-31", expectedReturnPct: D(10) });
  await repo.addGoalLink(db, { goalId: goal.id, accountId: account.get("zerodha")!.id, allocationPct: D(50) });
  await repo.createFundEvent(db, { instrumentId: id("fund"), accountId: account.get("zerodha")!.id, kind: "merger", date: "2024-12-31", params: { toInstrumentId: id("fund2"), ratio: "1.2" } });
  // the user accepted the ₹10 mismatch
  const mismatch = (await openItems(db, AS_OF)).find((i) => i.kind === "mismatch" && i.accountId === account.get("hdfc")!.id);
  if (!mismatch) throw new Error("fixture: expected the HDFC mismatch");
  await acceptItem(db, mismatch, "bank charge, statement lost", AS_OF);
  return { db, close, account, instrument, txn };
}

const open: World[] = [];
async function world(reverse = false): Promise<World> {
  const w = await load(reverse);
  open.push(w);
  return w;
}
afterEach(() => {
  vi.useRealTimers();
  for (const w of open.splice(0)) w.close();
});

const brief = (s: ResultsSnapshot, s2: ResultsSnapshot) => diffSnapshots(s, s2).map((d) => `${d.section} | ${d.key} | ${d.field ?? "*"} | ${d.change}`);

// -- Tests ----------------------------------------------------------------------------------------------------------------------

describe("buildSnapshot", () => {
  it("is the same for the same rows inserted in another order, with other ids", async () => {
    const a = await world(false);
    const b = await world(true);
    expect(a.account.get("hdfc")!.id).not.toBe(b.account.get("hdfc")!.id);
    const sa = await buildSnapshot(a.db, AS_OF);
    const sb = await buildSnapshot(b.db, AS_OF);
    expect(diffSnapshots(sa, sb)).toEqual([]);
    // and every section has something in it, so the comparison is not vacuous
    for (const id of SECTION_IDS) expect(Object.keys(sa.sections[id] ?? {}).length, id).toBeGreaterThan(0);
  });

  it("carries no internal id in any key or value", async () => {
    const w = await world();
    const s = await buildSnapshot(w.db, AS_OF);
    const text = serializeSnapshot(s);
    expect(text.match(UUID_RE)).toBeNull();
    const ids = [...w.account.values(), ...w.instrument.values()].map((x) => x.id).concat([...w.txn.values()]);
    for (const str of snapshotStrings(s)) for (const id of ids) expect(str.includes(id), str).toBe(false);
  });

  it("lists what an FD paid over what was put in as interest, before its TDS, and not as a realised gain", async () => {
    const w = await world();
    const fd = await repo.createInstrument(w.db, { kind: "fd", name: "Sample FD", symbol: "FD-0001", currency: "INR", assetClass: "debt", geography: "india", identifiers: {} });
    const bank = w.account.get("canara")!;
    const row = (type: NewTransaction["type"], tradeDate: string, amount: string, taxes = "0") =>
      repo.createTransaction(w.db, { accountId: bank.id, instrumentId: fd.id, type, tradeDate, quantity: D(1), price: null, amount: D(amount), fees: D(0), taxes: D(taxes), currency: "INR", narration: null });
    await row("BUY", "2024-05-01", "9000");
    await row("MATURITY", "2024-11-01", "9300", "30");
    const s = await buildSnapshot(w.db, AS_OF);
    expect(s.sections.income!["FY 2024-25 | Canara Bank · Savings | INTEREST | fd:FD-0001 | INR"]).toEqual({ rows: 1, amount: "300", taxes: "30" });
    expect(Object.keys(s.sections.realised!).filter((k) => k.includes("FD-0001"))).toEqual([]);
  });

  it("gives what NPS units that left had gained a field of its own, not a realised gain", async () => {
    const w = await world();
    const pension = await repo.createAccount(w.db, { institution: "Sample CRA", name: "Tier I", type: "nps", currency: "INR", country: "IN" });
    const scheme = await repo.createInstrument(w.db, { kind: "nps_scheme", name: "Sample Scheme E", symbol: "NPS-SMP-E-T1", currency: "INR", assetClass: "equity", geography: "india", identifiers: {} });
    const row = (type: NewTransaction["type"], tradeDate: string, quantity: string, amount: string) =>
      repo.createTransaction(w.db, { accountId: pension.id, instrumentId: scheme.id, type, tradeDate, quantity: D(quantity), price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration: null });
    await row("BUY", "2024-05-01", "100", "1000");
    await row("SELL", "2024-11-01", "40", "460");
    const s = await buildSnapshot(w.db, AS_OF);
    expect(s.sections.realised!["FY 2024-25 | Sample CRA · Tier I | nps_scheme:NPS-SMP-E-T1"]).toEqual({ sales: 1, proceedsInr: "460", costInr: "400", npsInr: "60" });
  });

  it("compares a file of version 1 with results worked out as that version did: a rule changed since is no difference", async () => {
    const w = await world();
    const pension = await repo.createAccount(w.db, { institution: "Sample CRA", name: "Tier I", type: "nps", currency: "INR", country: "IN" });
    const scheme = await repo.createInstrument(w.db, { kind: "nps_scheme", name: "Sample Scheme E", symbol: "NPS-SMP-E-T1", currency: "INR", assetClass: "equity", geography: "india", identifiers: {} });
    const fd = await repo.createInstrument(w.db, { kind: "fd", name: "Sample FD", symbol: "FD-0001", currency: "INR", assetClass: "debt", geography: "india", identifiers: {} });
    const row = (accountId: string, instrumentId: string, type: NewTransaction["type"], tradeDate: string, quantity: string, amount: string, taxes = "0") =>
      repo.createTransaction(w.db, { accountId, instrumentId, type, tradeDate, quantity: D(quantity), price: null, amount: D(amount), fees: D(0), taxes: D(taxes), currency: "INR", narration: null });
    await row(pension.id, scheme.id, "BUY", "2024-05-01", "100", "1000");
    await row(pension.id, scheme.id, "SELL", "2024-11-01", "40", "460");
    await row(w.account.get("canara")!.id, fd.id, "BUY", "2024-05-01", "1", "9000");
    await row(w.account.get("canara")!.id, fd.id, "MATURITY", "2024-11-01", "1", "9300", "30");
    const now = await buildSnapshot(w.db, AS_OF);
    const v1 = await buildSnapshot(w.db, AS_OF, 1);
    expect([now.version, v1.version]).toEqual([2, 1]);
    // the lines as version 1 wrote them
    expect(v1.sections.realised!["FY 2024-25 | Sample CRA · Tier I | nps_scheme:NPS-SMP-E-T1"]).toEqual({ sales: 1, proceedsInr: "460", costInr: "400", gainInr: "60", shortTermInr: "60", longTermInr: "0" });
    expect(v1.sections.realised!["FY 2024-25 | Canara Bank · Savings | fd:FD-0001"]).toEqual({ sales: 1, proceedsInr: "9270", costInr: "9000", gainInr: "270", shortTermInr: "270", longTermInr: "0" });
    expect(Object.keys(v1.sections.income!).filter((k) => k.includes("FD-0001"))).toEqual([]);
    // the file read back is compared under its own version; under today's it would show differences nothing in the data made
    const saved = parseSnapshot(serializeSnapshot(v1));
    expect(diffSnapshots(saved, await buildSnapshot(w.db, saved.asOf, saved.version))).toEqual([]);
    expect(diffSnapshots(saved, now).length).toBeGreaterThan(0);
  });

  it("keys accounts by institution and name, instruments by ISIN or kind and symbol, and rewrites ids in To settle", async () => {
    const w = await world();
    const s = await buildSnapshot(w.db, AS_OF);
    expect(Object.keys(s.sections.accounts!)).toEqual(["Amex · Card", "Canara Bank · Savings", "EPFO · EPF", "HDFC Bank · Savings", "INDmoney · US Stocks", "Zerodha · Demat"]);
    expect(s.sections.holdings!["Zerodha · Demat | INE000X01011"]).toEqual({ costInr: expect.any(String), quantity: "8", valueInr: "22400" });
    expect(s.sections.holdings!["INDmoney · US Stocks | equity:AAPL"]).toMatchObject({ quantity: "2.5", valueInr: "53500" }); // 2.5 × 250 × 85.6
    expect(s.sections.instruments!["sgb:SGBTEST"]).toMatchObject({ kind: "sgb", gold: "24k" });
    expect(s.sections.settle!["mismatch:HDFC Bank · Savings:cash:cash"]).toEqual({ kind: "mismatch", state: "accepted", amount: "10", currency: "INR", measure: "off" });
    expect(s.sections.fundEvents!["Zerodha · Demat | INF000X01022 | 2024-12-31 | merger"]).toEqual({ "params.ratio": "1.2", "params.toInstrumentId": "INF000X01033" });
    expect(s.sections.settings!["goal | House"]).toMatchObject({ links: "Zerodha · Demat 50%" });
    expect(s.sections.manualValues!["price | sgb:SGBTEST | 2024-12-31"]).toEqual({ currency: "INR", price: "7600" });
  });

  it("puts the ledger's cash beside every printed balance, as Reconcile compares it", async () => {
    const w = await world();
    const s = await buildSnapshot(w.db, AS_OF);
    expect(s.sections.balances!["HDFC Bank · Savings | 2024-06-30 | INR | generic"]).toEqual({ printed: "431234.56", ledger: "431234.56", difference: "0" });
    expect(s.sections.balances!["HDFC Bank · Savings | 2024-12-31 | INR | generic"]).toEqual({ printed: "501254.56", ledger: "501244.56", difference: "-10" });
    expect(s.sections.balances!["Amex · Card | 2024-12-31 | INR | generic"]).toEqual({ printed: "3456.78", ledger: "3456.78", difference: "0" });
    const rec = (await reconcileAccounts(w.db, AS_OF)).find((r) => r.account.institution === "HDFC Bank")!;
    expect(rec.lines[0]!.engine!.toFixed()).toBe("501244.56");
    expect(s.sections.reconcile!["HDFC Bank · Savings | cash"]).toMatchObject({ ledger: "501244.56", statement: "501254.56", difference: "-10", status: "warn" });
  });

  it("one amount changed: exactly the differences that follow from it", async () => {
    const a = await world();
    const b = await world(true);
    await repo.updateTransaction(b.db, b.txn.get("c1")!, { amount: D("80.25") });
    const diffs = diffSnapshots(await buildSnapshot(a.db, AS_OF), await buildSnapshot(b.db, AS_OF));
    expect(diffs.map((d) => `${d.section} | ${d.key} | ${d.field ?? "*"} | ${String(d.before)} → ${String(d.after)}`)).toEqual([
      "ledger | Canara Bank · Savings | 2024 | INTEREST | INR | amount | 75.25 → 80.25",
      "handRows | Canara Bank · Savings | 2024-12-20 | INTEREST | cash | INR | amount | 75.25 → 80.25",
      "holdings | Canara Bank · Savings | cash INR | quantity | 10075.25 → 10080.25",
      "holdings | Canara Bank · Savings | cash INR | valueInr | 10075.25 → 10080.25",
      "income | FY 2024-25 | Canara Bank · Savings | INTEREST | unattributed | INR | amount | 75.25 → 80.25",
      "netWorth | 2024-12-31 | totalInr | 1115417.67825 → 1115422.67825",
      "netWorthByClass | cash | valueInr | 646217.232 → 646222.232",
    ]);
  });

  it("one hand row dropped: exactly the differences that follow from it", async () => {
    const a = await world();
    const b = await world(true);
    await repo.deleteTransaction(b.db, b.txn.get("c0")!);
    const diffs = brief(await buildSnapshot(a.db, AS_OF), await buildSnapshot(b.db, AS_OF));
    const months = eachMonthEnd("2024-01-01", AS_OF).filter((d) => d >= "2024-04-30");
    expect(diffs).toEqual([
      "ledger | Canara Bank · Savings | 2024 | DEPOSIT | INR | * | removed",
      "handRows | Canara Bank · Savings | 2024-04-01 | DEPOSIT | cash | INR | * | removed",
      "holdings | Canara Bank · Savings | cash INR | quantity | changed",
      "holdings | Canara Bank · Savings | cash INR | valueInr | changed",
      ...months.map((m) => `netWorth | ${m} | totalInr | changed`),
      "netWorthByClass | cash | valueInr | changed",
    ]);
  });

  it("as of a past date, built later, is the snapshot built that day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2024, 11, 31, 18, 0, 0)); // 31 Dec 2024, local time: "today" is AS_OF
    const w = await world();
    const thatDay = await buildSnapshot(w.db, AS_OF);
    vi.setSystemTime(new Date(2026, 9, 29, 10, 0, 0));
    const later = await buildSnapshot(w.db, AS_OF);
    expect(diffSnapshots(thatDay, later)).toEqual([]);
    expect(later.asOf).toBe(AS_OF);
    expect(later.createdAt).not.toBe(thatDay.createdAt);
  });

  it("leaves out rows, balances, values and links dated after the snapshot", async () => {
    const w = await world();
    const before = await buildSnapshot(w.db, AS_OF);
    const hdfc = w.account.get("hdfc")!;
    const out = await repo.createTransaction(w.db, { accountId: hdfc.id, type: "WITHDRAWAL", tradeDate: "2025-01-05", amount: D(5000), fees: D(0), taxes: D(0), currency: "INR" });
    const inn = await repo.createTransaction(w.db, { accountId: w.account.get("canara")!.id, type: "DEPOSIT", tradeDate: "2025-01-05", amount: D(5000), fees: D(0), taxes: D(0), currency: "INR" });
    await confirmTransfer(w.db, { fromTxnId: out.id, toTxnId: inn.id, madeBy: "you" });
    await repo.addCheckpoint(w.db, { accountId: hdfc.id, date: "2025-01-31", kind: "balance", value: D(1), currency: "INR", source: "generic" });
    await repo.addValuation(w.db, { accountId: w.account.get("epf")!.id, date: "2025-01-31", value: D("310000"), currency: "INR" });
    await repo.upsertPrices(w.db, [{ instrumentId: w.instrument.get("rel")!.id, date: "2025-01-10", price: D(3000), currency: "INR", source: "manual" }]);
    const after = await buildSnapshot(w.db, AS_OF);
    expect(diffSnapshots(before, after)).toEqual([]);
  });

  it("changes nothing in the database", async () => {
    const w = await world();
    const dump = async () => JSON.stringify(await Promise.all([repo.allTransactions(w.db), repo.allCheckpoints(w.db), repo.getSetting(w.db, "settle.registry"), repo.getSetting(w.db, "settle.accepted")]));
    const before = await dump();
    await buildSnapshot(w.db, AS_OF);
    expect(await dump()).toBe(before);
  });
});

describe("as of the last complete day (saved on a day whose prices are not final yet)", () => {
  /** 1 Jan 2025, afternoon, local time: the last complete day is AS_OF. */
  const SAVE_DAY = "2025-01-01";
  const afternoon = () => vi.setSystemTime(new Date(2025, 0, 1, 15, 0, 0));
  const delta = (s: ResultsSnapshot, s2: ResultsSnapshot) => diffSnapshots(s, s2).map((d) => `${d.section} | ${d.key} | ${d.field ?? "*"} | ${D(String(d.after)).minus(D(String(d.before))).toFixed()}`);

  it("is the last day every feed has closed: 00:30 UTC the day after (06:00 IST)", () => {
    const ist = (t: string) => new Date(`${t}+05:30`);
    expect(lastCompleteDay(ist("2026-10-30T07:00:00"))).toBe("2026-10-29");
    // past midnight in India, the US session and the UTC day of FX are still open
    expect(lastCompleteDay(ist("2026-10-30T01:00:00"))).toBe("2026-10-28");
    expect(lastCompleteDay(ist("2026-10-30T23:30:00"))).toBe("2026-10-29");
    expect(lastCompleteDay(ist("2026-10-30T05:59:59"))).toBe("2026-10-28");
    expect(lastCompleteDay(ist("2026-10-30T06:00:00"))).toBe("2026-10-29");
    // month, year and leap-day boundaries
    expect(lastCompleteDay(ist("2026-11-01T07:00:00"))).toBe("2026-10-31");
    expect(lastCompleteDay(ist("2026-11-01T01:00:00"))).toBe("2026-10-30");
    expect(lastCompleteDay(ist("2027-01-01T07:00:00"))).toBe("2026-12-31");
    expect(lastCompleteDay(ist("2027-01-01T01:00:00"))).toBe("2026-12-30");
    expect(lastCompleteDay(ist("2028-03-01T07:00:00"))).toBe("2028-02-29");
    expect(lastCompleteDay(ist("2028-03-01T01:00:00"))).toBe("2028-02-28");
    expect(lastCompleteDay(ist("2028-02-29T09:00:00"))).toBe("2028-02-28");
    // the clock, when no time is given
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ist("2026-10-30T07:00:00"));
    expect(lastCompleteDay()).toBe("2026-10-29");
  });

  it("a price, NAV or rate dated today that changes after saving changes no figure compared the same day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    afternoon();
    const w = await world();
    // gold coins in a locker with a printed value, so an account valued whole is compared too
    const locker = await repo.createAccount(w.db, { name: "Locker", institution: "Sample Bank", type: "physical", currency: "INR", country: "IN" });
    const coin = await repo.createInstrument(w.db, { kind: "gold_physical", name: "Gold coin", symbol: "COIN10G", currency: "INR", assetClass: "gold", geography: "india", identifiers: { gold: "24k" }, priceSource: "gold:india" });
    await repo.createTransaction(w.db, { accountId: locker.id, instrumentId: coin.id, type: "BUY", tradeDate: "2024-07-01", quantity: D(10), price: D(7000), amount: D(70000), fees: D(0), taxes: D(0), currency: "INR" });
    await balanceCashlessAccounts(w.db);
    const id = (tag: Tag) => w.instrument.get(tag)!.id;
    await repo.upsertPrices(w.db, [{ instrumentId: coin.id, date: AS_OF, price: D("7650"), currency: "INR", source: "gold:india" }]);
    await repo.addCheckpoint(w.db, { accountId: locker.id, date: AS_OF, kind: "balance", value: D(76500), currency: "INR", source: "generic" });
    // today's figures as a refresh leaves them: the opening gold rate, a NAV, a US close, a rate
    const todaysFigures = async (gold: string, nav: string, usd: string, fx: string) => {
      await repo.upsertPrices(w.db, [
        { instrumentId: coin.id, date: SAVE_DAY, price: D(gold), currency: "INR", source: "gold:india" },
        { instrumentId: id("sgb"), date: SAVE_DAY, price: D(gold), currency: "INR", source: "gold:india" },
        { instrumentId: id("fund"), date: SAVE_DAY, price: D(nav), currency: "INR", source: "mfapi" },
        { instrumentId: id("aapl"), date: SAVE_DAY, price: D(usd), currency: "USD", source: "yahoo" },
      ]);
      await repo.upsertFxRates(w.db, [{ base: "USD", quote: "INR", date: SAVE_DAY, rate: D(fx), source: "test" }]);
    };
    await todaysFigures("7700", "59", "252", "85.7");
    const saved = await buildSnapshot(w.db, lastCompleteDay());
    expect(saved.asOf).toBe(AS_OF);
    // valued at yesterday's prices, not today's: 5 × 7600 and 10 × 7650, and the locker's printed value agrees
    expect(saved.sections.holdings!["Zerodha · Demat | sgb:SGBTEST"]).toMatchObject({ valueInr: "38000" });
    expect(saved.sections.holdings!["Sample Bank · Locker | gold_physical:COIN10G"]).toMatchObject({ valueInr: "76500" });
    expect(saved.sections.balances!["Sample Bank · Locker | 2024-12-31 | INR | generic"]).toEqual({ printed: "76500", ledger: "76500", difference: "0" });
    const savedAsOfToday = await buildSnapshot(w.db, SAVE_DAY); // as it was saved before
    // that evening: the closing gold rate, the final NAV and close, another rate
    vi.setSystemTime(new Date(2025, 0, 1, 21, 0, 0));
    await todaysFigures("7712.5", "59.25", "251.4", "85.75");
    expect(diffSnapshots(saved, await buildSnapshot(w.db, saved.asOf))).toEqual([]);
    // saved as of the day itself, the same comparison would have failed on the gold bond, the coins, the fund and the US stock
    const asOfToday = brief(savedAsOfToday, await buildSnapshot(w.db, savedAsOfToday.asOf));
    for (const line of [
      "holdings | Zerodha · Demat | sgb:SGBTEST | valueInr | changed",
      "holdings | Sample Bank · Locker | gold_physical:COIN10G | valueInr | changed",
      "holdings | Zerodha · Demat | INF000X01022 | valueInr | changed",
      "holdings | INDmoney · US Stocks | equity:AAPL | valueInr | changed",
    ])
      expect(asOfToday).toContain(line);
  });

  it("a price dated yesterday that changes still shows, so the check catches a real change", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    afternoon();
    const w = await world();
    const saved = await buildSnapshot(w.db, lastCompleteDay());
    await repo.upsertPrices(w.db, [{ instrumentId: w.instrument.get("rel")!.id, date: AS_OF, price: D("2810"), currency: "INR", source: "test" }]);
    // 8 shares, ₹10 more each
    expect(delta(saved, await buildSnapshot(w.db, saved.asOf))).toEqual([
      "holdings | Zerodha · Demat | INE000X01011 | valueInr | 80",
      `netWorth | ${AS_OF} | totalInr | 80`,
      "netWorthByClass | equity | valueInr | 80",
    ]);
  });
});

describe("stable keys", () => {
  it("a results file is the same in every language: no key and no value is a text of the catalog", async () => {
    // another language: every text of the app marked, the financial year and the months worded another way
    const marked = (c: Catalog): Catalog => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, typeof v === "string" ? `¤${v}` : marked(v as Catalog)]));
    const other = marked(en as unknown as Catalog) as { terms: { format: Record<string, string> } };
    other.terms.format.financialYear = "AF {from}/{to}";
    addCatalog("xx", other as unknown as Catalog);
    const w = await world();
    const inEnglish = await buildSnapshot(w.db, AS_OF);
    try {
      setLocale("xx");
      expect(fyLabel(2024)).toBe("AF 2024/25");
      const inOther = await buildSnapshot(w.db, AS_OF);
      for (const id of SECTION_IDS) expect(Object.keys(inOther.sections[id] ?? {}), id).toEqual(Object.keys(inEnglish.sections[id] ?? {}));
      expect(diffSnapshots(inEnglish, inOther)).toEqual([]);
    } finally {
      setLocale(DEFAULT_LOCALE);
    }
    // the year in a key is written one way, the way every file saved so far has it
    expect([fyKey(2024), fyKey(2099)]).toEqual(["FY 2024-25", "FY 2099-00"]);
    expect(Object.keys(inEnglish.sections.realised ?? {}).concat(Object.keys(inEnglish.sections.income ?? {})).filter((k) => k.startsWith("FY 2024-25 | ")).length).toBeGreaterThan(0);
  });

  it("tells apart accounts that share a name, and adds up one security entered twice", async () => {
    const { db, close } = await testDb();
    try {
      const card = await repo.createAccount(db, { name: "Main", institution: "HDFC Bank", type: "credit_card", currency: "INR", country: "IN" });
      const bank = await repo.createAccount(db, { name: "Main", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
      const demat = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
      const one = await repo.createInstrument(db, { kind: "equity", name: "Twice Ltd", symbol: "TWICE", isin: "INE999X01019", currency: "INR", assetClass: "equity", geography: "india" });
      const two = await repo.createInstrument(db, { kind: "equity", name: "TWICE LTD", isin: "INE999X01019", currency: "INR", assetClass: "equity", geography: "india", priceSource: "yahoo" });
      const row = (accountId: string, type: NewTransaction["type"], amount: number, extra: Partial<repo.TransactionInput> = {}) =>
        repo.createTransaction(db, { accountId, type, tradeDate: "2024-03-01", amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", ...extra });
      await row(card.id, "CARD_SPEND", 100);
      await row(bank.id, "DEPOSIT", 500);
      await row(demat.id, "BUY", 1000, { instrumentId: one.id, quantity: D(10) });
      await row(demat.id, "BUY", 300, { instrumentId: two.id, quantity: D(3) });
      const s = await buildSnapshot(db, "2024-03-31");
      expect(Object.keys(s.sections.accounts!)).toEqual(["HDFC Bank · Main (bank, INR)", "HDFC Bank · Main (credit_card, INR)", "Zerodha · Demat"]);
      expect(s.sections.holdings!["Zerodha · Demat | INE999X01019"]).toEqual({ costInr: "1300", quantity: "13", valueInr: "1300" });
      expect(Object.keys(s.sections.instruments!)).toEqual(["INE999X01019 (1)", "INE999X01019 (2)"]);
    } finally {
      close();
    }
  });

  it("counts as entered by hand only rows the user typed: not statement rows, created counterparts or locker companions", () => {
    const base = { importBatchId: null, raw: null } as unknown as Parameters<typeof isHandRow>[0];
    expect(isHandRow(base)).toBe(true);
    expect(isHandRow({ ...base, importBatchId: "b" })).toBe(false);
    expect(isHandRow({ ...base, raw: { mirrorOf: "x" } })).toBe(false);
    expect(isHandRow({ ...base, raw: { cashless: "x" } })).toBe(false);
    expect(isHandRow({ ...base, raw: { fundEvent: "x" } })).toBe(false);
    expect(isHandRow({ ...base, raw: { impliedBalance: "0" } })).toBe(false);
  });
});

describe("snapshot files", () => {
  it("round-trips through its file form", async () => {
    const w = await world();
    const s = await buildSnapshot(w.db, AS_OF);
    const back = parseSnapshot(serializeSnapshot(s));
    expect(back.asOf).toBe(AS_OF);
    expect(diffSnapshots(s, back)).toEqual([]);
  });

  it("refuses a file that is not a snapshot", () => {
    expect(() => parseSnapshot("not json")).toThrow(/not a results export/);
    expect(() => parseSnapshot(JSON.stringify({ kind: "other" }))).toThrow(/not a results export/);
    expect(() => parseSnapshot(JSON.stringify({ kind: "kantha.results-snapshot", version: 99, asOf: AS_OF, sections: {} }))).toThrow(/newer version/);
  });
});

describe("diffSnapshots", () => {
  const snap = (sections: ResultsSnapshot["sections"]): ResultsSnapshot => ({ kind: "kantha.results-snapshot", version: 1, asOf: AS_OF, createdAt: "", sections });

  it("lists lines added, removed and changed, in section, key and field order", () => {
    const before = snap({ ledger: { b: { amount: "1.50", rows: 1 }, a: { amount: "2" } }, accounts: { x: { status: "active" } } });
    const after = snap({ ledger: { b: { amount: "1.5", rows: 2 }, c: { amount: "3" } }, accounts: { x: { status: "closed", closedAt: "2024-01-01" } } });
    expect(diffSnapshots(before, after)).toEqual([
      { section: "accounts", key: "x", field: "closedAt", before: null, after: "2024-01-01", change: "added" },
      { section: "accounts", key: "x", field: "status", before: "active", after: "closed", change: "changed" },
      { section: "ledger", key: "a", field: null, before: { amount: "2" }, after: null, change: "removed" },
      { section: "ledger", key: "b", field: "rows", before: 1, after: 2, change: "changed" },
      { section: "ledger", key: "c", field: null, before: null, after: { amount: "3" }, change: "added" },
    ]);
    expect(groupDifferences(diffSnapshots(before, after)).map((g) => [g.section, g.differences.length])).toEqual([
      ["accounts", 2],
      ["ledger", 3],
    ]);
  });

  it("rounds nothing away, and skips a section only one snapshot has", () => {
    expect(sameValue("0.0000000000000000000001", "0")).toBe(false);
    expect(sameValue("2024-01-01", "2024-01-01")).toBe(true);
    const before = snap({ ledger: { a: { amount: "1" } } });
    const after = snap({ ledger: { a: { amount: "1" } }, fundEvents: { e: { x: "1" } } });
    expect(diffSnapshots(before, after)).toEqual([]);
    expect(sectionsNotCompared(before, after)).toEqual(["fundEvents"]);
  });
});
