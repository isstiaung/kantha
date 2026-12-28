// REVIEW 4: "behind" and holes under the cadence rules. Each test states what the list
// should say. Synthetic accounts and rows.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { openItems } from "./items";
import { sourcesOverview } from "./sources";

const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00`));
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => {
  vi.useRealTimers();
});

function cash(db: Db, a: Account, date: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, importBatchId: string) {
  return repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "x", importBatchId });
}

describe("REVIEW4 false comfort: the 10-day margin after a file's last row carries 'covered to' over a period end", () => {
  it("a quarterly report whose last row is 25 Sep is behind on 21 Dec (the Sources page says Overdue): the quarter to 30 Sep was out on 5 Oct", async () => {
    const { db, close } = await testDb();
    at("2026-09-28");
    const x = await repo.createAccount(db, { name: "Bonds", institution: "Stable Money", type: "bond_platform", currency: "INR", country: "IN" });
    const q3 = await repo.createImportBatch(db, { source: "generic_csv", accountId: x.id, filename: "2026-Q3.csv", sha256: "q3", storedPath: null, rowCount: 2, params: {} });
    await cash(db, x, "2026-07-10", "DEPOSIT", "5000", q3.id);
    await cash(db, x, "2026-09-25", "WITHDRAWAL", "1000", q3.id);
    at("2026-12-21");
    const row = (await sourcesOverview(db, "2026-12-21", { withOpenItems: false })).groups.flatMap((g) => g.sources).find((s) => s.id === "stable-bonds")!;
    expect(row.due!.status).toBe("overdue");
    // 87 days after the last row, 77 after the quarter's file was out: behind from Due (5 Oct; no 45-day floor where the
    // document has a cadence)
    expect((await openItems(db, "2026-12-21")).filter((i) => i.id.startsWith("gap:behind:")).map((i) => i.id)).toEqual([`gap:behind:${x.id}`]);
    close();
  });
});

describe("REVIEW4 false comfort: days between two printed periods are not a 'quiet stretch'", () => {
  it("statements printing 1 to 20 Jan and 10 to 28 Feb, no balances: 21 Jan to 9 Feb has no statement", async () => {
    const { db, close } = await testDb();
    at("2026-03-05");
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const jan = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "jan.csv", sha256: "jan", storedPath: null, rowCount: 1, params: { period: { from: "2026-01-01", to: "2026-01-20" } } });
    const feb = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "feb.csv", sha256: "feb", storedPath: null, rowCount: 1, params: { period: { from: "2026-02-10", to: "2026-02-28" } } });
    await cash(db, a, "2026-01-05", "DEPOSIT", "5000", jan.id);
    await cash(db, a, "2026-02-15", "WITHDRAWAL", "1000", feb.id);
    const holes = (await openItems(db, "2026-03-05")).filter((i) => i.id.startsWith("gap:hole:"));
    expect(holes.map((i) => [i.settlers[0]!.from, i.settlers[0]!.to])).toEqual([["2026-01-21", "2026-02-09"]]);
    close();
  });
});
