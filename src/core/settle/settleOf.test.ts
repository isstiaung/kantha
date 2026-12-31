// The number Sources shows beside a source ("2 to settle") and what Reconcile shows when opened from it are one rule
// (`itemIsOf`): as many items, and no other source's. Synthetic accounts and rows.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { itemIsOf, settleList, sourcesOverview } from "./index";

const ASOF = "2026-10-29";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${ASOF}T12:00:00`));
});
afterAll(() => {
  vi.useRealTimers();
});

function cash(db: Db, a: Account, date: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, importBatchId: string) {
  return repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "x", importBatchId });
}

/** A bank account with a January and a March statement and nothing between or after: a hole, and statements missing since. */
async function bank(db: Db, institution: string) {
  const a = await repo.createAccount(db, { name: "Savings", institution, type: "bank", currency: "INR", country: "IN" });
  const jan = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: `${institution} jan.csv`, sha256: `${institution} jan`, storedPath: null, rowCount: 1, params: {} });
  const mar = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: `${institution} mar.csv`, sha256: `${institution} mar`, storedPath: null, rowCount: 1, params: { period: { from: "2026-03-01", to: "2026-03-31" } } });
  await cash(db, a, "2026-01-05", "DEPOSIT", "1000", jan.id);
  await repo.addCheckpoint(db, { accountId: a.id, date: "2026-01-31", kind: "balance", value: D(1000), currency: "INR", source: "statement", importBatchId: jan.id });
  await cash(db, a, "2026-03-10", "WITHDRAWAL", "100", mar.id);
  await repo.addCheckpoint(db, { accountId: a.id, date: "2026-03-31", kind: "balance", value: D(1400), currency: "INR", source: "statement", importBatchId: mar.id });
  return a;
}

describe("what is to settle for one source", () => {
  it("Reconcile opened from a source's number shows that many items, all of that source's accounts", async () => {
    const { db, close } = await testDb();
    const axis = await bank(db, "Axis Bank");
    const hdfc = await bank(db, "HDFC Bank");
    const sources = (await sourcesOverview(db, ASOF)).groups.flatMap((g) => g.sources);
    const { open } = await settleList(db, ASOF);
    for (const a of [axis, hdfc]) {
      const source = sources.find((s) => s.accounts.some((x) => x.id === a.id))!;
      const shown = open.filter((i) => itemIsOf(i, { sourceId: source.id, accountIds: source.accounts.map((x) => x.id) }));
      expect(source.openItems).toBeGreaterThanOrEqual(1);
      expect(shown).toHaveLength(source.openItems);
      expect(shown.every((i) => i.accountId === a.id || i.sourceId === source.id)).toBe(true);
    }
    close();
  });
});
