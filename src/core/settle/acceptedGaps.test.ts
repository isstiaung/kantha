// To settle and Sources, rule by rule: behind from the day the next statement is out, deposit
// advices are no statement, hand values stale after 90 days, accepted items reopen when what they rest on changes,
// activity-only cadences, and no month gaps on Sources. Synthetic accounts and rows; no real names.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { guideById, statementGuideFor } from "./catalogue";
import { firstActivityAfter, nextStatement, sourceDue } from "./due";
import { settleList } from "./index";
import { openItems } from "./items";
import { sourcesOverview } from "./sources";
import { acceptItem, movedSinceAccepted } from "./state";
import type { OpenItem } from "./types";

const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00`));
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => {
  vi.useRealTimers();
});

function cash(db: Db, a: Account, date: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, importBatchId?: string) {
  return repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "x", ...(importBatchId ? { importBatchId } : {}) });
}
const ids = (items: readonly OpenItem[], prefix: string) => items.filter((i) => i.id.startsWith(prefix)).map((i) => i.id);

/** A bank statement printing its period, downloaded on its last day, with its closing balance. */
async function statement(db: Db, a: Account, from: string, to: string, balance: string, rows: [string, "DEPOSIT" | "WITHDRAWAL", string][] = []) {
  const b = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: `${a.name}-${to}.csv`, sha256: `${a.id}-${to}`, storedPath: null, rowCount: rows.length, params: { period: { from, to }, fileDay: to } });
  for (const [d, type, amount] of rows) await cash(db, a, d, type, amount, b.id);
  await repo.addCheckpoint(db, { accountId: a.id, date: to, kind: "balance", value: D(balance), currency: "INR", source: "statement", importBatchId: b.id });
  return b;
}

describe("19a: behind from the day the next statement is out, no 45-day floor where the document has a cadence", () => {
  it("a monthly bank statement to 31 Oct: behind from 5 Dec (November's is out 5 days after 30 Nov), not 16 Dec", async () => {
    const { db, close } = await testDb();
    at("2026-10-31");
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    await statement(db, a, "2026-10-01", "2026-10-31", "1000", [["2026-10-15", "DEPOSIT", "1000"]]);
    at("2026-12-04");
    expect(ids(await openItems(db, "2026-12-04"), "gap:behind:")).toEqual([]);
    at("2026-12-05");
    expect(ids(await openItems(db, "2026-12-05"), "gap:behind:")).toEqual([`gap:behind:${a.id}`]);
    close();
  });

  it("a document with no cadence keeps the 45 days: covered to 31 Oct, behind from 16 Dec", async () => {
    const { db, close } = await testDb();
    at("2026-10-31");
    const a = await repo.createAccount(db, { name: "Savings", institution: "Sample Cooperative Bank", type: "bank", currency: "INR", country: "IN" });
    expect(guideById(statementGuideFor(a)).cadence).toBeUndefined();
    await statement(db, a, "2026-10-01", "2026-10-31", "1000", [["2026-10-15", "DEPOSIT", "1000"]]);
    at("2026-12-15");
    expect(ids(await openItems(db, "2026-12-15"), "gap:behind:")).toEqual([]);
    at("2026-12-16");
    expect(ids(await openItems(db, "2026-12-16"), "gap:behind:")).toEqual([`gap:behind:${a.id}`]);
    close();
  });
});

describe("20a: a deposit advice is no statement", () => {
  it("Bank of India and Canara Bank FDs, and a deposit company the catalogue does not know: no 'no statement imported' for their typed-in deposits", async () => {
    const { db, close } = await testDb();
    at("2026-12-21");
    const fd = await repo.createInstrument(db, { kind: "fd", name: "Sample FD", symbol: "FD-SAMPLE-1", currency: "INR", assetClass: "debt", geography: "india" });
    for (const institution of ["Bank of India", "Sample Finance Ltd", "Canara Bank"]) {
      const a = await repo.createAccount(db, { name: "FDs", institution, type: "fd_platform", currency: "INR", country: "IN" });
      expect(guideById(statementGuideFor(a)).noReader).toBe(true);
      await repo.createTransaction(db, { accountId: a.id, instrumentId: fd.id, type: "OPENING_BALANCE", tradeDate: "2026-01-10", quantity: D(1), price: D(50000), amount: D(50000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "FD booked" });
    }
    expect(statementGuideFor({ institution: "Bank of India", name: "FDs", type: "fd_platform" })).toBe("fd-advice-boi");
    expect(statementGuideFor({ institution: "Sample Finance Ltd", name: "FDs", type: "fd_platform" })).toBe("fd-advice");
    expect(statementGuideFor({ institution: "Canara Bank", name: "FDs", type: "fd_platform" })).toBe("fd-advice-canara");
    expect(ids(await openItems(db, "2026-12-21"), "gap:none:")).toEqual([]);
    close();
  });
});

describe("21a: a value typed in more than 90 days ago is listed", () => {
  it("a manual price 91 days old is listed; one 90 days old, a feed's old price and a property's estimate are not", async () => {
    const { db, close } = await testDb();
    at("2026-12-21");
    const a = await repo.createAccount(db, { name: "Unlisted", institution: "Sample Registrar", type: "broker", currency: "INR", country: "IN" });
    const mk = async (symbol: string, kind: "equity" | "real_estate" = "equity") =>
      repo.createInstrument(db, { kind, name: `Sample ${symbol}`, symbol, currency: "INR", assetClass: kind === "real_estate" ? "real_estate" : "equity", geography: "india" });
    const [old, fresh, fed, home] = [await mk("OLD"), await mk("FRESH"), await mk("FED"), await mk("HOME", "real_estate")];
    for (const i of [old, fresh, fed, home])
      await repo.createTransaction(db, { accountId: a.id, instrumentId: i.id, type: "BUY", tradeDate: "2026-01-10", quantity: D(1), price: D(100), amount: D(100), fees: ZERO, taxes: ZERO, currency: "INR", narration: "buy" });
    // 21 Dec - 91 days = 21 Sep; - 90 days = 22 Sep
    await repo.upsertPrices(db, [
      { instrumentId: old.id, date: "2026-09-21", price: D(150), currency: "INR", source: "manual" },
      { instrumentId: fresh.id, date: "2026-09-22", price: D(150), currency: "INR", source: "manual" },
      { instrumentId: fed.id, date: "2026-08-01", price: D(150), currency: "INR", source: "yahoo" },
      { instrumentId: home.id, date: "2026-08-01", price: D(150), currency: "INR", source: "manual" },
    ]);
    const stale = (await openItems(db, "2026-12-21")).filter((i) => i.id.startsWith("doubt:stale-value:"));
    expect(stale.map((i) => i.id)).toEqual([`doubt:stale-value:${old.id}`]);
    expect(stale[0]!.title).toMatch(/21 Sep 2026, 91 days ago/);
    expect(stale[0]!.atStake?.inr?.toFixed(2)).toBe("150.00");
    close();
  });

  it("a whole account valued by hand a year ago is listed too", async () => {
    const { db, close } = await testDb();
    at("2026-12-21");
    const a = await repo.createAccount(db, { name: "Pension", institution: "Sample Employer Fund", type: "epf", currency: "INR", country: "IN" });
    await cash(db, a, "2025-06-01", "DEPOSIT", "1000");
    await repo.addValuation(db, { accountId: a.id, date: "2025-12-01", value: D(150000), currency: "INR" });
    expect(ids(await openItems(db, "2026-12-21"), "doubt:stale-value:")).toEqual([`doubt:stale-value:account:${a.id}`]);
    close();
  });
});

describe("23a: an accepted item reopens when what it rests on changes", () => {
  it("'behind' accepted with statements to 31 Oct reopens once a November statement moves the last covered day, still behind", async () => {
    const { db, close } = await testDb();
    at("2026-10-31");
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    await statement(db, a, "2026-10-01", "2026-10-31", "1000", [["2026-10-15", "DEPOSIT", "1000"]]);
    at("2026-12-21");
    const behind = (await openItems(db, "2026-12-21")).find((i) => i.id === `gap:behind:${a.id}`)!;
    expect(behind.basis).toBe("2026-10-31");
    await acceptItem(db, behind, "old account, statements on paper", "2026-12-21");
    expect((await settleList(db, "2026-12-21")).accepted.map((x) => x.item.id)).toEqual([`gap:behind:${a.id}`]);
    // the days passing do not reopen it
    at("2026-12-22");
    expect((await settleList(db, "2026-12-22")).accepted.map((x) => x.item.id)).toEqual([`gap:behind:${a.id}`]);
    // a November statement: covered to 30 Nov, December's not out until 5 Jan, so not behind; back to behind in January, open
    await statement(db, a, "2026-11-01", "2026-11-30", "1000");
    expect(ids(await openItems(db, "2026-12-22"), "gap:behind:")).toEqual([]);
    at("2027-01-06");
    const list = await settleList(db, "2027-01-06");
    expect(list.accepted).toEqual([]);
    expect(list.open.find((i) => i.id === `gap:behind:${a.id}`)?.basis).toBe("2026-11-30");
    close();
  });

  it("'no statement imported' accepted with one row reopens at the second", async () => {
    const { db, close } = await testDb();
    at("2026-12-21");
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    await cash(db, a, "2026-12-01", "DEPOSIT", "100");
    const none = (await openItems(db, "2026-12-21")).find((i) => i.id === `gap:none:${a.id}`)!;
    await acceptItem(db, none, "kept by hand", "2026-12-21");
    expect((await settleList(db, "2026-12-21")).open.map((i) => i.id)).not.toContain(none.id);
    await cash(db, a, "2026-12-02", "DEPOSIT", "100");
    expect((await settleList(db, "2026-12-21")).open.map((i) => i.id)).toContain(none.id);
    close();
  });

  it("an acceptance recorded before its kind of item had a basis is judged by its amount, as it was then", () => {
    const item: OpenItem = { id: "gap:behind:x", basis: "2026-10-31", kind: "gap", title: "t", detail: "", atStake: null, settlers: [], route: "/import" };
    const legacy = { reason: "r", amount: null, currency: null, acceptedAt: "2026-11-01", title: "t", kind: "gap" as const };
    expect(movedSinceAccepted(legacy, item)).toBe(false);
    expect(movedSinceAccepted({ ...legacy, basis: "2026-10-31" }, item)).toBe(false);
    expect(movedSinceAccepted({ ...legacy, basis: "2026-09-30" }, item)).toBe(true);
  });
});

describe("24a: statements issued only on activity", () => {
  const cas = guideById("depository-cas").cadence!;
  const card = guideById("card-statement-hdfc").cadence!;
  const units = (...days: string[]) => ({ rows: days.map((tradeDate) => ({ tradeDate, instrumentId: "i", quantity: D(1) })), balances: [] });

  it("the depository statement: monthly after a month with a trade, else at the end of the next whole quiet half-year", () => {
    // a trade on 5 Oct after the August statement: October's, out 15 Nov
    expect(nextStatement(cas, "2026-08-31", firstActivityAfter("units", "2026-08-31", units("2026-10-05")))).toEqual({ periodEnd: "2026-10-31", nextDue: "2026-11-15" });
    // none since the half-yearly one to 30 Sep: the next half-year's, to 31 Mar
    expect(nextStatement(cas, "2026-09-30", firstActivityAfter("units", "2026-09-30", units("2026-09-10")))).toEqual({ periodEnd: "2027-03-31", nextDue: "2027-04-15" });
    // none since August's monthly one (that half-year had a trade, so no half-yearly to 30 Sep): the one to 31 Mar
    expect(nextStatement(cas, "2026-08-31", null)).toEqual({ periodEnd: "2027-03-31", nextDue: "2027-04-15" });
    // cash moving is no transaction in the demat
    expect(firstActivityAfter("units", "2026-08-31", { rows: [{ tradeDate: "2026-09-02", instrumentId: null, quantity: null }], balances: [] })).toBeNull();
  });

  it("a card: none while nothing is spent or owed; the bill for the billing month that holds the first spend; the next bill while something is owed", () => {
    const owed = (v: string) => ({ rows: [], balances: [{ date: "2026-08-15", value: D(v) }] });
    expect(nextStatement(card, "2026-08-15", firstActivityAfter("any", "2026-08-15", owed("0")))).toBeNull();
    expect(nextStatement(card, "2026-08-15", firstActivityAfter("any", "2026-08-15", owed("1200")))).toEqual({ periodEnd: "2026-09-15", nextDue: "2026-09-18" });
    expect(nextStatement(card, "2026-08-15", firstActivityAfter("any", "2026-08-15", { rows: [{ tradeDate: "2026-10-20", instrumentId: null, quantity: null }], balances: owed("0").balances }))).toEqual({ periodEnd: "2026-11-15", nextDue: "2026-11-18" });
    expect(sourceDue({ guides: [guideById("card-statement-hdfc")], lastCovered: "2026-08-15", activity: { "card-statement-hdfc": owed("0") }, closed: false }, "2026-12-21")).toMatchObject({ status: "up_to_date", nextDue: null, dueGuides: [] });
  });

  it("To settle and Sources agree: a card paid off on its last statement and not used since is not behind; a spend after it makes it so", async () => {
    const { db, close } = await testDb();
    at("2026-08-15");
    const c = await repo.createAccount(db, { name: "Regalia", institution: "HDFC Credit Card", type: "credit_card", currency: "INR", country: "IN" });
    await statement(db, c, "2026-07-16", "2026-08-15", "0", [["2026-08-01", "WITHDRAWAL", "500"], ["2026-08-10", "DEPOSIT", "500"]]);
    at("2026-12-21");
    const row = async () => (await sourcesOverview(db, "2026-12-21", { withOpenItems: false })).groups.flatMap((g) => g.sources).find((s) => s.id === "hdfc-card")!;
    expect((await row()).due).toMatchObject({ status: "up_to_date", nextDue: null });
    expect(ids(await openItems(db, "2026-12-21"), "gap:behind:")).toEqual([]);
    await cash(db, c, "2026-09-01", "WITHDRAWAL", "300");
    expect((await row()).due).toMatchObject({ status: "overdue", nextDue: "2026-09-18" });
    expect(ids(await openItems(db, "2026-12-21"), "gap:behind:")).toEqual([`gap:behind:${c.id}`]);
    close();
  });

  it("holdings a depository statement confirmed stay confirmed with no trade since; a trade makes them unconfirmed once its month's statement is out", async () => {
    const { db, close } = await testDb();
    at("2026-12-15");
    const z = await repo.createAccount(db, { name: "Kite", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const share = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", isin: "INE000A01010", currency: "INR", assetClass: "equity", geography: "india" });
    const buy = (date: string, qty: number) => repo.createTransaction(db, { accountId: z.id, instrumentId: share.id, type: "BUY", tradeDate: date, quantity: D(qty), price: D(100), amount: D(qty * 100), fees: ZERO, taxes: ZERO, currency: "INR", narration: "buy" });
    await buy("2026-10-10", 10);
    await repo.addCheckpoint(db, { accountId: z.id, date: "2026-10-31", kind: "holding", instrumentId: share.id, quantity: D(10), currency: "INR", source: "nsdl_cdsl_cas" });
    expect(ids(await openItems(db, "2026-12-15"), "doubt:holdings:")).toEqual([]);
    // a purchase on 2 Nov: November's statement is out on 15 Dec (the 45-day floor would have waited to 16 Dec)
    await buy("2026-11-02", 5);
    expect(ids(await openItems(db, "2026-12-15"), "doubt:holdings:")).toEqual([`doubt:holdings:${z.id}`]);
    close();
  });
});

describe("40a: Sources shows missing statements only for monthly documents, never months without rows", () => {
  it("a quarterly report with a real hole between two printed periods: To settle lists it, Sources shows no gap", async () => {
    const { db, close } = await testDb();
    at("2026-10-05");
    const x = await repo.createAccount(db, { name: "Bonds", institution: "Stable Money", type: "bond_platform", currency: "INR", country: "IN" });
    expect(guideById(statementGuideFor(x)).cadence?.every).toBe("quarter");
    const q = async (from: string, to: string, day: string) => {
      const b = await repo.createImportBatch(db, { source: "generic_csv", accountId: x.id, filename: `${to}.csv`, sha256: to, storedPath: null, rowCount: 1, params: { period: { from, to }, fileDay: to } });
      await cash(db, x, day, "DEPOSIT", "100", b.id);
    };
    await q("2026-01-01", "2026-03-31", "2026-02-10");
    await q("2026-07-01", "2026-09-30", "2026-08-10");
    expect(ids(await openItems(db, "2026-10-05"), "gap:hole:")).toEqual([`gap:hole:${x.id}:2026-04-01`]);
    const row = (await sourcesOverview(db, "2026-10-05")).groups.flatMap((g) => g.sources).find((s) => s.id === "stable-bonds")!;
    expect(row.accounts[0]!.gaps).toEqual([]);
    close();
  });
});
