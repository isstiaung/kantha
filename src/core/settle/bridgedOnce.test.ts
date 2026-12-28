// An adjustment the app booked to bridge a hole between two statements is listed once, as the hole (what bridged it), not a
// second time as "the statement's rows do not add up". Synthetic accounts and rows.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { openItems } from "./items";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-30T12:00:00"));
});
afterAll(() => {
  vi.useRealTimers();
});

describe("an adjustment bridging a hole between statements", () => {
  it("is listed as the hole only", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const jan = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "jan.csv", sha256: "jan", storedPath: null, rowCount: 1, params: {} });
    const mar = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "mar.csv", sha256: "mar", storedPath: null, rowCount: 2, params: {} });
    const row = (date: string, type: "DEPOSIT" | "WITHDRAWAL" | "OPENING_BALANCE", amount: string, batch: string, raw?: Record<string, unknown>) =>
      repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "x", importBatchId: batch, raw: raw ?? null });
    await row("2026-01-05", "DEPOSIT", "1000", jan.id);
    await repo.addCheckpoint(db, { accountId: a.id, date: "2026-01-31", kind: "balance", value: D(1000), currency: "INR", source: "statement", importBatchId: jan.id });
    await row("2026-03-10", "WITHDRAWAL", "100", mar.id);
    // February is missing: March's printed balance is 500 above the ledger, booked as an adjustment on its day (a database
    // from before statement starts were recorded)
    await row("2026-03-31", "OPENING_BALANCE", "500", mar.id, { impliedBalance: "1400", firstRowDate: "2026-03-31", adjustment: "statement_gap" });
    await repo.addCheckpoint(db, { accountId: a.id, date: "2026-03-31", kind: "balance", value: D(1400), currency: "INR", source: "statement", importBatchId: mar.id });
    const ids = (await openItems(db, "2026-04-15")).map((i) => i.id);
    expect(ids.filter((id) => id.startsWith("gap:hole:"))).toEqual([`gap:hole:${a.id}:2026-02-01`]);
    expect(ids.filter((id) => id.startsWith("doubt:adjusted:"))).toEqual([]);
    close();
  });
});
