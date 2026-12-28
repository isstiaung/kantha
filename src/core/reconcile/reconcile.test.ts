import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account, Instrument } from "@/core/db/schema";
import type { LedgerWarning } from "@/core/engine/positions";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { confirmTransfer } from "@/core/transfers";
import { addCatalog, DEFAULT_LOCALE, setLocale } from "@/strings";
import { dataHealth, describeLedgerWarning, reconcileAccounts, statusFor } from "./index";

let db: Db;
let close: () => void;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

function acct(name: string, institution: string, type: Account["type"], currency = "INR") {
  return repo.createAccount(db, { name, institution, type, currency, country: currency === "USD" ? "US" : "IN" });
}
function txn(account: Account, type: repo.TransactionInput["type"], tradeDate: string, amount: number | string, extra: Partial<repo.TransactionInput> = {}) {
  return repo.createTransaction(db, { accountId: account.id, type, tradeDate, amount: D(amount), fees: D(0), taxes: D(0), currency: account.currency, ...extra });
}

describe("statusFor", () => {
  it("ok within tolerance, warn within 10× tolerance or 0.1%, fail beyond", () => {
    expect(statusFor(D("0.5"), D(100000), D(1))).toBe("ok");
    expect(statusFor(D(-1), D(100000), D(1))).toBe("ok");
    expect(statusFor(D(8), D(100000), D(1))).toBe("warn");
    expect(statusFor(D(90), D(100000), D(1))).toBe("warn"); // 0.1% of 1L = 100
    expect(statusFor(D(101), D(100000), D(1))).toBe("fail");
    expect(statusFor(D("0.0005"), D(10), D("0.001"))).toBe("ok");
    expect(statusFor(D(2), D(12), D("0.001"))).toBe("fail");
  });
});

describe("reconcileAccounts", () => {
  it("cash balance checkpoints: ok / warn / fail, and the transactions after the checkpoint", async () => {
    const hdfc = await acct("Savings", "HDFC Bank", "bank");
    const axis = await acct("Savings", "Axis Bank", "bank");
    const boi = await acct("Savings", "Bank of India", "bank");
    const none = await acct("Savings", "Canara", "bank");
    await txn(hdfc, "OPENING_BALANCE", "2024-01-01", 100000);
    await txn(hdfc, "WITHDRAWAL", "2024-01-05", 25000);
    const after = await txn(hdfc, "WITHDRAWAL", "2024-01-10", 1000);
    await repo.addCheckpoint(db, { accountId: hdfc.id, date: "2024-01-05", kind: "balance", value: D(75000), currency: "INR", source: "generic" });
    await repo.addCheckpoint(db, { accountId: hdfc.id, date: "2024-01-02", kind: "balance", value: D(999), currency: "INR", source: "old" }); // superseded
    await txn(axis, "DEPOSIT", "2024-02-01", 50010);
    await repo.addCheckpoint(db, { accountId: axis.id, date: "2024-02-01", kind: "balance", value: D(50000), currency: "INR", source: "generic" });
    await txn(boi, "DEPOSIT", "2024-02-01", 60000);
    await repo.addCheckpoint(db, { accountId: boi.id, date: "2024-02-01", kind: "balance", value: D(50000), currency: "INR", source: "generic" });

    const r = await reconcileAccounts(db, "2024-12-31");
    const byName = new Map(r.map((x) => [x.account.institution, x]));

    const h = byName.get("HDFC Bank")!;
    expect(h.status).toBe("ok");
    expect(h.checkpointDate).toBe("2024-01-05");
    expect(h.checkpointSource).toBe("generic");
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toMatchObject({ kind: "balance", basis: "cash", measure: "value", currency: "INR", status: "ok" });
    expect(h.lines[0]!.statement.toFixed()).toBe("75000");
    expect(h.lines[0]!.engine!.toFixed()).toBe("75000");
    expect(h.lines[0]!.diff!.isZero()).toBe(true);
    expect(h.transactionsAfter.map((t) => t.id)).toEqual([after.id]);
    expect(h.checkpointAgeDays).toBe(361);

    expect(byName.get("Axis Bank")!.status).toBe("warn");
    expect(byName.get("Axis Bank")!.lines[0]!.diff!.toFixed()).toBe("10");
    expect(byName.get("Bank of India")!.status).toBe("fail");
    expect(byName.get("Bank of India")!.lines[0]!.diff!.toFixed()).toBe("10000");
    expect(byName.get("Canara")!).toMatchObject({ status: "none", checkpointDate: null, lines: [], transactionsAfter: [] });
    expect(none.id).toBeTruthy();

    // asOf before the checkpoint hides it
    const early = await reconcileAccounts(db, "2024-01-03");
    expect(early.find((x) => x.account.id === hdfc.id)!.checkpointDate).toBe("2024-01-02");
  });

  it("holding checkpoints compare quantity (or value when quantity is absent) per instrument on the latest holdings date", async () => {
    const zerodha = await acct("Demat", "Zerodha", "broker");
    const infy = await repo.createInstrument(db, { kind: "equity", name: "Infosys", symbol: "INFY", currency: "INR", assetClass: "equity", geography: "india" });
    const tcs = await repo.createInstrument(db, { kind: "equity", name: "TCS", symbol: "TCS", currency: "INR", assetClass: "equity", geography: "india" });
    const gold = await repo.createInstrument(db, { kind: "etf", name: "Gold BeES", currency: "INR", assetClass: "gold", geography: "india" });
    await txn(zerodha, "DEPOSIT", "2024-01-01", 100000);
    await txn(zerodha, "BUY", "2024-01-02", 15000, { instrumentId: infy.id, quantity: D(10), price: D(1500) });
    await txn(zerodha, "BUY", "2024-01-02", 8000, { instrumentId: tcs.id, quantity: D(2), price: D(4000) });
    await txn(zerodha, "BUY", "2024-01-02", 5500, { instrumentId: gold.id, quantity: D(100), price: D(55) });
    await repo.upsertPrices(db, [{ instrumentId: infy.id, date: "2024-01-31", price: D(1600), currency: "INR", source: "test" }]);
    // older holdings statement, superseded
    await repo.addCheckpoint(db, { accountId: zerodha.id, date: "2024-01-15", kind: "holding", instrumentId: infy.id, quantity: D(999), currency: "INR", source: "old" });
    // latest holdings statement
    await repo.addCheckpoint(db, { accountId: zerodha.id, date: "2024-01-31", kind: "holding", instrumentId: infy.id, quantity: D(10), currency: "INR", source: "cas" });
    await repo.addCheckpoint(db, { accountId: zerodha.id, date: "2024-01-31", kind: "holding", instrumentId: tcs.id, quantity: D(3), currency: "INR", source: "cas" });
    await repo.addCheckpoint(db, { accountId: zerodha.id, date: "2024-01-31", kind: "holding", instrumentId: gold.id, value: D(5600), currency: "INR", source: "cas" });
    // plus a ledger cash balance
    await repo.addCheckpoint(db, { accountId: zerodha.id, date: "2024-01-31", kind: "balance", value: D(71500), currency: "INR", source: "ledger" });

    const [r] = await reconcileAccounts(db);
    expect(r!.status).toBe("fail");
    expect(r!.checkpointDate).toBe("2024-01-31");
    const lines = new Map(r!.lines.map((l) => [l.instrumentName ?? "cash", l]));
    expect(lines.get("cash")).toMatchObject({ basis: "cash", status: "ok" });
    expect(lines.get("cash")!.engine!.toFixed()).toBe("71500");
    expect(lines.get("Infosys")).toMatchObject({ measure: "quantity", status: "ok" });
    expect(lines.get("Infosys")!.engine!.toFixed()).toBe("10");
    expect(lines.get("TCS")).toMatchObject({ measure: "quantity", status: "fail" });
    expect(lines.get("TCS")!.diff!.toFixed()).toBe("-1");
    // gold: value checkpoint but no price → engine null → warn with a note
    expect(lines.get("Gold BeES")).toMatchObject({ measure: "value", engine: null, status: "warn" });
    expect(lines.get("Gold BeES")!.note).toMatch(/no INR value/);
  });

  it("credit cards compare the amount owed; account-level valuations roll forward for EPF-style balances", async () => {
    const amex = await acct("Platinum", "Amex", "credit_card");
    await txn(amex, "CARD_SPEND", "2024-03-01", 5000);
    await txn(amex, "CARD_PAYMENT", "2024-03-10", 2000);
    await repo.addCheckpoint(db, { accountId: amex.id, date: "2024-03-10", kind: "balance", value: D(3000), currency: "INR", source: "card" });

    const epf = await acct("EPF", "EPFO", "epf");
    await repo.addValuation(db, { accountId: epf.id, date: "2024-01-01", value: D(500000), currency: "INR" });
    await txn(epf, "DEPOSIT", "2024-02-01", 10000);
    await repo.addCheckpoint(db, { accountId: epf.id, date: "2024-02-01", kind: "balance", value: D(510000), currency: "INR", source: "passbook" });

    const r = await reconcileAccounts(db);
    const card = r.find((x) => x.account.id === amex.id)!;
    expect(card.lines[0]).toMatchObject({ status: "ok", note: "shown as amount owed" });
    expect(card.lines[0]!.engine!.toFixed()).toBe("3000");
    const e = r.find((x) => x.account.id === epf.id)!;
    expect(e.lines[0]).toMatchObject({ basis: "account_value", status: "ok" });
    expect(e.lines[0]!.engine!.toFixed()).toBe("510000");
  });
});

describe("dataHealth", () => {
  it("flags missing/stale checkpoints, prices, sources, fx and large unlinked legs; links clear transfer issues", async () => {
    const hdfc = await acct("Savings", "HDFC Bank", "bank");
    const zerodha = await acct("Demat", "Zerodha", "broker");
    const indmoney = await acct("US", "INDmoney", "broker", "USD");
    const closed = await repo.createAccount(db, { name: "Old", institution: "Sample Broking", type: "broker", currency: "INR", country: "IN", status: "closed", closedAt: "2023-12-31" });
    const infy = await repo.createInstrument(db, { kind: "equity", name: "Infosys", currency: "INR", assetClass: "equity", geography: "india", priceSource: "yahoo" });
    const gold = await repo.createInstrument(db, { kind: "etf", name: "Gold BeES", currency: "INR", assetClass: "gold", geography: "india" });
    const unheld = await repo.createInstrument(db, { kind: "equity", name: "Unheld Co", currency: "INR", assetClass: "equity", geography: "india" });
    const fd = await repo.createInstrument(db, { kind: "fd", name: "Bank FD", currency: "INR", assetClass: "debt", geography: "india", manualValued: true });

    await txn(hdfc, "OPENING_BALANCE", "2023-12-31", 500000);
    const big = await txn(hdfc, "WITHDRAWAL", "2024-01-05", 100000, { narration: "NEFT ZERODHA" });
    const bigIn = await txn(zerodha, "DEPOSIT", "2024-01-05", 100000, { narration: "Funds added from HDFC Bank" });
    await txn(hdfc, "DEPOSIT", "2024-01-10", 300000, { narration: "NEFT CR-SOME EMPLOYER PVT LTD-SALARY" }); // large, names no account of ours: income, not a transfer
    await txn(hdfc, "WITHDRAWAL", "2024-01-06", 500); // below threshold
    await txn(hdfc, "DEPOSIT", "2024-01-07", 285000, { flowClass: "income" }); // classified: not flagged
    await txn(zerodha, "BUY", "2024-01-08", 15000, { instrumentId: infy.id, quantity: D(10), price: D(1500) });
    await txn(zerodha, "BUY", "2024-01-08", 5500, { instrumentId: gold.id, quantity: D(100), price: D(55) });
    await txn(zerodha, "BUY", "2024-01-08", 100000, { instrumentId: fd.id, quantity: D(1) });
    const usdIn = await txn(indmoney, "DEPOSIT", "2024-01-09", 1200, { narration: "Remittance from HDFC Bank" });
    await txn(indmoney, "DEPOSIT", "2024-02-09", 300);
    await repo.upsertPrices(db, [{ instrumentId: infy.id, date: "2024-01-10", price: D(1550), currency: "INR", source: "test" }]);
    await repo.addCheckpoint(db, { accountId: hdfc.id, date: "2024-01-10", kind: "balance", value: D(684500), currency: "INR", source: "generic" });

    const issues = await dataHealth(db, "2024-03-01", { largeTransferInr: D(50000) });
    const kinds = (k: string) => issues.filter((i) => i.kind === k);

    expect(kinds("no_checkpoint").map((i) => i.accountId).sort()).toEqual([indmoney.id, zerodha.id].sort());
    expect(kinds("no_checkpoint")[0]!.route).toBe("/accounts");
    expect(issues.some((i) => i.accountId === closed.id)).toBe(false);
    expect(kinds("stale_checkpoint")).toEqual([]); // 51 days < 90
    expect(kinds("stale_price")).toHaveLength(1);
    expect(kinds("stale_price")[0]).toMatchObject({ instrumentId: infy.id, route: "/market", severity: "warn" });
    expect(kinds("stale_price")[0]!.title).toMatch(/51 days old/);
    expect(kinds("no_price").map((i) => i.instrumentId)).toEqual([gold.id]);
    // carried at cost by the engine: a warning that says so, not "cannot be valued"
    expect(kinds("no_price")[0]!.severity).toBe("warn");
    expect(kinds("no_price")[0]!.title).toContain("valued at what it cost (₹5,500)");
    const sources = new Map(kinds("no_price_source").map((i) => [i.instrumentId, i.severity]));
    expect(sources.get(gold.id)).toBe("warn");
    expect(sources.get(unheld.id)).toBe("info");
    expect(sources.has(infy.id)).toBe(false);
    expect(sources.has(fd.id)).toBe(false); // manual: no price source expected
    expect(kinds("no_valuation").map((i) => i.instrumentId)).toEqual([fd.id]);
    expect(kinds("unmatched_transfer").map((i) => i.transactionId).sort()).toEqual([big.id, bigIn.id].sort());
    expect(kinds("unmatched_transfer")[0]!.route).toBe("/transfers");
    expect(kinds("missing_fx")).toHaveLength(1);
    expect(kinds("missing_fx")[0]).toMatchObject({ severity: "error", route: "/market" });
    expect(kinds("missing_fx")[0]!.title).toMatch(/2 USD transaction/);
    expect(issues[0]!.severity).toBe("error"); // sorted worst-first

    await confirmTransfer(db, { fromTxnId: big.id, toTxnId: bigIn.id, madeBy: "you" });
    await repo.upsertFxRates(db, [{ base: "USD", quote: "INR", date: "2024-01-01", rate: D(83), source: "test" }]);
    const again = await dataHealth(db, "2024-06-01", { largeTransferInr: D(50000) });
    // With a rate available the 1,200 USD deposit (~99,600 INR) now clears the threshold; the linked INR pair is gone.
    expect(again.filter((i) => i.kind === "unmatched_transfer").map((i) => i.transactionId)).toEqual([usdIn.id]);
    expect(again.filter((i) => i.kind === "missing_fx")).toEqual([]);
    expect(again.filter((i) => i.kind === "stale_checkpoint").map((i) => i.accountId)).toEqual([hdfc.id]); // 143 days
  });

  it("surfaces ledger anomalies from the position engine", async () => {
    const z = await acct("Demat", "Zerodha", "broker");
    const infy = await repo.createInstrument(db, { kind: "equity", name: "Infosys", currency: "INR", assetClass: "equity", geography: "india", priceSource: "yahoo" });
    await txn(z, "SELL", "2024-01-02", 1500, { instrumentId: infy.id, quantity: D(1), price: D(1500) });
    const issues = await dataHealth(db, "2024-01-31");
    const ledger = issues.filter((i) => i.kind === "ledger_warning");
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.detail).toMatch(/than held/);
    // the day as the app writes a day, the account and the holding by name, the units as a quantity
    expect(ledger[0]!.detail).toBe("2 Jan 2024 Sell [Zerodha · Demat]: removes 1 more of Infosys than held; quantity goes negative. Import the tradebook covering the purchase, or record the bonus, split or rights that gave the units.");
    expect(ledger[0]!.title).toBe("Infosys: sold more than the ledger holds");
    expect(ledger[0]!.instrumentId).toBe(infy.id);
    expect(ledger[0]!.route).toBe("/transactions");
  });
});

describe("a ledger warning is worded where it is shown", () => {
  const account = { id: "a1", institution: "Sample Broker", name: "Demat" } as Account;
  const share = { id: "i1", name: "Sample Co" } as Instrument;
  const accounts = new Map([[account.id, account]]);
  const instruments = new Map([[share.id, share]]);
  const of = { txnId: "t1", accountId: "a1", date: "2026-12-24", type: "BUY" } as const;
  afterEach(() => setLocale(DEFAULT_LOCALE));

  it("money is grouped in lakhs with its sign, units are a quantity, the day is a day, and ids are names", () => {
    const covered: LedgerWarning = { ...of, code: "coveredShort", instrumentId: "i1", units: D("1234567.5"), cost: D("1039238.26"), currency: "INR" };
    expect(describeLedgerWarning(covered, instruments, accounts)).toEqual({
      title: "Sample Co: a purchase covered an earlier oversell",
      detail: "24 Dec 2026 Buy [Sample Broker · Demat]: covers 12,34,567.5 units sold short earlier; cost ₹10,39,238.26 booked as realised. Its cost is booked as realised; if the sale really came first, the buy before it is still missing.",
      instrumentId: "i1",
    });
    // one unit is "unit"; money in another currency keeps its own sign and a whole amount drops its cents
    expect(describeLedgerWarning({ ...covered, units: D(1), cost: D(46000), currency: "USD" }, instruments, accounts).detail).toContain("covers 1 unit sold short earlier; cost $46,000 booked");
    // a holding or an account the app no longer has is said in words, never by its id
    const gone = describeLedgerWarning({ ...of, accountId: "a9", type: "SELL", code: "oversold", instrumentId: "i9", units: D("0.125") }, instruments, accounts);
    expect(gone).toEqual({ title: "A holding: sold more than the ledger holds", detail: "24 Dec 2026 Sell: removes 0.125 more of a holding than held; quantity goes negative. Import the tradebook covering the purchase, or record the bonus, split or rights that gave the units." });
    expect(describeLedgerWarning({ ...of, type: "DEPOSIT", code: "lotsNotCarriedHere", otherAccountId: "a9" }, instruments, accounts)).toEqual({
      title: "Ledger warning",
      detail: "24 Dec 2026 Deposit [Sample Broker · Demat]: its units left another account earlier under the same reference, but what they cost could not be carried here; it keeps its own amount as cost",
    });
  });

  it("which warning it is comes from its code, so another language's words change nothing but the words", () => {
    addCatalog("xx", { core: { positions: { oversold: "{units} de trop pour {instrument}" } }, reconcile: { health: { ledger: { oversold: "{name} : trop vendu" } } } });
    setLocale("xx");
    const d = describeLedgerWarning({ ...of, type: "SELL", code: "oversold", instrumentId: "i1", units: D(3) }, instruments, accounts);
    expect(d.title).toBe("Sample Co : trop vendu");
    expect(d.detail).toContain("3 de trop pour Sample Co");
    expect(d.instrumentId).toBe("i1");
  });
});

describe("printed deposits not yet booked", () => {
  it("a holding checkpoint on a deposit with no ledger rows is a warning that says what to do, not a failure", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const fd = await repo.createInstrument(db, { kind: "fd", name: "FD 55512 · Axis Bank", symbol: "FD-55512", isin: null, exchange: null, currency: "INR", assetClass: "debt", subClass: "FD", geography: "india", liquidity: "locked", identifiers: { kind: "fd", principal: "90000", rate: "7", startDate: "2021-01-20", maturityDate: "2024-01-20", reference: "5XXXXXXXXX5512" }, priceSource: "accrual", manualValued: true, notes: null });
    await repo.addCheckpoint(db, { accountId: bank.id, date: "2021-12-31", kind: "holding", instrumentId: fd.id, value: D(96100), currency: "INR", source: "axis_relationship" });
    const [r] = await reconcileAccounts(db, "2022-01-01");
    const line = r!.lines.find((l) => l.instrumentId === fd.id)!;
    expect(line.status).toBe("warn");
    expect(line.note).toMatch(/not booked yet/);
    expect(r!.status).toBe("warn");
    close();
  });
});

describe("own-account transfer detection", () => {
  it("a UPI handle at another bank or a merchant payment does not make a large leg a transfer", async () => {
    const { db, close } = await testDb();
    const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const mk = (narration: string, type: "DEPOSIT" | "WITHDRAWAL" = "WITHDRAWAL") => repo.createTransaction(db, { accountId: hdfc.id, instrumentId: null, type, tradeDate: "2025-01-10", quantity: null, price: null, amount: D(80000), fees: D(0), taxes: D(0), currency: "INR", narration });
    await mk("UPI-CRED CLUB-CRED.CLUB@AXISB-UTIB0000001-123-PAYMENT ON CRED");
    await mk("UPI/P2M/123/ICCL ZERODHA /x/AXIS BANK LTD");
    const real = await mk("NEFT DR-UTIB0000001-SELF-AXIS BANK SAVINGS");
    const health = await dataHealth(db, "2025-02-01");
    // the real one is a transfer whose other side is missing: listed once, on the missing-counterparts line
    expect(health.filter((i) => i.kind === "unmatched_transfer")).toEqual([]);
    const missing = health.find((i) => i.kind === "missing_counterparts")!;
    expect(missing.title).toBe("1 transfer between your accounts (₹80,000) has no other side yet");
    expect(missing.detail).toContain("HDFC Bank → Axis Bank · Savings: 1");
    void real;
    close();
  });
});

describe("a feed that ended", () => {
  it("names a wound-up or merged fund and the statement that settles it, instead of a bare day count", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Kite-Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const fund = await repo.createInstrument(db, { kind: "mf", name: "Nippon India Sample Income Fund", currency: "INR", assetClass: "debt", geography: "india", identifiers: { amfi: "999001" } });
    const share = await repo.createInstrument(db, { kind: "equity", name: "Delisted Ltd", symbol: "DELISTED", currency: "INR", assetClass: "equity", geography: "india" });
    const quiet = await repo.createInstrument(db, { kind: "equity", name: "Quiet Ltd", symbol: "QUIET", currency: "INR", assetClass: "equity", geography: "india" });
    for (const [inst, qty] of [[fund, "650"], [share, "10"], [quiet, "5"]] as const) await repo.createTransaction(db, { accountId: broker.id, instrumentId: inst.id, type: "BUY", tradeDate: "2020-02-17", quantity: D(qty), price: D(10), amount: D(qty).times(10), fees: D(0), taxes: D(0), currency: "INR" });
    await repo.upsertPrices(db, [
      { instrumentId: fund.id, date: "2023-08-18", price: D("22.1"), currency: "INR", source: "mfapi" },
      { instrumentId: share.id, date: "2026-06-01", price: D(100), currency: "INR", source: "yahoo" },
      { instrumentId: quiet.id, date: "2026-10-01", price: D(100), currency: "INR", source: "yahoo" },
    ]);
    // the wind-up's tranches reached the bank from the fund house's redemption account
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    void bank;
    // no refresh since: every old price is merely stale, nothing is said to have ended
    const before = await dataHealth(db, "2026-10-29");
    expect(before.filter((i) => i.kind === "stale_price").every((i) => /last price is \d+ days old/.test(i.title))).toBe(true);
    await repo.setSetting(db, "market", { lastRefreshAt: "2026-10-29T06:00:00.000Z", lastFullRefreshAt: "2026-10-29T06:00:00.000Z", lastErrors: [] });
    const issues = await dataHealth(db, "2026-10-29");
    const stale = new Map(issues.filter((i) => i.kind === "stale_price").map((i) => [i.instrumentId, i]));
    expect(stale.get(fund.id)!.title).toBe("Nippon India Sample Income Fund: its price source stopped pricing it on 18 Aug 2023 (1168 days ago)");
    expect(stale.get(fund.id)!.detail).toContain("wound up or merged");
    expect(stale.get(fund.id)!.detail).toContain("CAMS / KFintech");
    expect(stale.get(fund.id)!.detail).not.toContain("credits from the fund house");
    expect(stale.get(share.id)!.title).toContain("its price source stopped pricing it on 1 Jun 2026");
    expect(stale.get(share.id)!.detail).toContain("CDSL / NSDL");
    expect(stale.get(quiet.id)!.title).toMatch(/last price is 28 days old/);
    close();
  });

  it("a wound-up fund's line counts the fund house's payouts the bank shows", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Kite-Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const fund = await repo.createInstrument(db, { kind: "mf", name: "Nippon India Sample Income Fund", currency: "INR", assetClass: "debt", geography: "india", identifiers: { amfi: "999001" } });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: fund.id, type: "BUY", tradeDate: "2020-02-17", quantity: D(650), price: D(20), amount: D(13000), fees: D(0), taxes: D(0), currency: "INR" });
    await repo.upsertPrices(db, [{ instrumentId: fund.id, date: "2023-08-18", price: D("22.1"), currency: "INR", source: "mfapi" }]);
    for (const [d, a] of [["2023-10-09", "12000"], ["2024-03-27", "2350.40"]] as const) await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: d, quantity: null, price: null, amount: D(a), fees: D(0), taxes: D(0), currency: "INR", narration: "NEFT CR-CITI0000-NIMF REDEMPTION ACCOUNT-OWNER NAME" });
    await repo.setSetting(db, "market", { lastRefreshAt: "2026-10-29T06:00:00.000Z", lastFullRefreshAt: "2026-10-29T06:00:00.000Z", lastErrors: [] });
    const line = (await dataHealth(db, "2026-10-29")).find((i) => i.kind === "stale_price" && i.instrumentId === fund.id)!;
    expect(line.detail).toContain("The bank shows 2 credits from the fund house since then (₹14,350.40, 9 Oct 2023 to 27 Mar 2024): the payouts.");
    close();
  });
});