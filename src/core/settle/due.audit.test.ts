// AUDIT, Sources / Due list. Each test states what the list should say and
// Synthetic accounts and rows; no real names.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { sourcesOverview, type SourceRow, type SourcesOverview } from "./sources";

const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00`));
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => {
  vi.useRealTimers();
});

const find = (o: SourcesOverview, id: string): SourceRow => o.groups.flatMap((g) => g.sources).find((s) => s.id === id)!;
function cash(db: Db, a: Account, date: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, importBatchId?: string) {
  return repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "x", ...(importBatchId ? { importBatchId } : {}) });
}

describe("AUDIT due list: a period printed past the day the file was downloaded", () => {
  it("a bank statement downloaded on 30 Apr that prints 'period 1 Jan to 31 Dec' is covered to 30 Apr, not to December: by 21 Dec it is overdue", async () => {
    const { db, close } = await testDb();
    at("2026-04-30");
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const year = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "year.xlsx", sha256: "year", storedPath: null, rowCount: 1, params: { covers: { from: "2026-01-01", to: "2026-12-31" } } });
    await cash(db, a, "2026-04-22", "DEPOSIT", "500", year.id);
    at("2026-12-21");
    const due = find(await sourcesOverview(db, "2026-12-21", { withOpenItems: false }), "axis-bank").due!;
    // nothing after the download day can be in the file
    expect(due.lastCovered! <= "2026-04-30").toBe(true);
    expect(due.status).toBe("overdue");
    close();
  });

  it("a broker's FY report (period to 31 Mar 2027) imported in July does not make its quarterly tradebook up to date until mid-2027", async () => {
    const { db, close } = await testDb();
    at("2026-07-15");
    const z = await repo.createAccount(db, { name: "Kite", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const share = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", isin: "INE000A01010", currency: "INR", assetClass: "equity", geography: "india" });
    const tb = await repo.createImportBatch(db, { source: "zerodha_tradebook", accountId: z.id, filename: "tradebook-EQ-2026.csv", sha256: "tb", storedPath: null, rowCount: 1, params: { span: { from: "2026-07-10", to: "2026-07-10" } } });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: share.id, type: "BUY", tradeDate: "2026-07-10", quantity: D(10), price: D(100), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "buy", importBatchId: tb.id });
    await repo.createImportBatch(db, { source: "zerodha_taxpnl", accountId: z.id, filename: "taxpnl-2026-27.xlsx", sha256: "tp", storedPath: null, rowCount: 0, params: { period: { from: "2026-04-01", to: "2027-03-31" } } });
    at("2026-12-21");
    const due = find(await sourcesOverview(db, "2026-12-21", { withOpenItems: false }), "zerodha").due!;
    // nothing after 15 Jul is in: the tradebook for the quarter to 30 Sep was out on 5 Oct
    expect(due.lastCovered! <= "2026-12-21").toBe(true);
    expect(due.status).not.toBe("up_to_date");
    close();
  });
});

describe("AUDIT due list: one 'covered to' for a source with several documents", () => {
  it("a tradebook downloaded yesterday does not make the same broker's Tax P&L, last taken for the quarter to 30 Jun, up to date", async () => {
    const { db, close } = await testDb();
    at("2026-12-20");
    const z = await repo.createAccount(db, { name: "Kite", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const share = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", isin: "INE000A01010", currency: "INR", assetClass: "equity", geography: "india" });
    const tb = await repo.createImportBatch(db, { source: "zerodha_tradebook", accountId: z.id, filename: "tradebook-EQ-2026.csv", sha256: "tb", storedPath: null, rowCount: 1, params: { span: { from: "2026-12-18", to: "2026-12-18" } } });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: share.id, type: "BUY", tradeDate: "2026-12-18", quantity: D(10), price: D(100), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "buy", importBatchId: tb.id });
    await repo.createImportBatch(db, { source: "zerodha_taxpnl", accountId: z.id, filename: "taxpnl-q1.xlsx", sha256: "tp", storedPath: null, rowCount: 0, params: { period: { from: "2026-04-01", to: "2026-06-30" } } });
    at("2026-12-21");
    const due = find(await sourcesOverview(db, "2026-12-21", { withOpenItems: false }), "zerodha").due!;
    // the Tax P&L for the quarter to 30 Sep was out on 5 Oct and is not in: it is due, whatever the tradebook covers
    expect(due.dueGuides).toContain("zerodha-taxpnl");
    close();
  });
});
