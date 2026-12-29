// A decision is written down before it applies. One an earlier build was closed in the middle of has no note of what it had
// written: it is applied again only where that is safe, and otherwise the app asks (one of this build: replayWhole.test.ts). And a decision that needs no statement does not wait behind one that does.
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { decisions } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, replayWaiting, serialiseSetup, settleCutShort, setupStatus } from "@/core/decisions";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";

const BANK = { institution: "Testbank", name: "Savings", type: "bank", currency: "INR", country: "IN" } as const;
const cash = (accountId: string) => ({ accountId, instrumentId: null, type: "WITHDRAWAL" as const, tradeDate: "2026-06-10", quantity: null, price: null, amount: D(300), fees: D(0), taxes: D(0), currency: "INR", narration: "cash by hand" });
const GOAL = { name: "House", targetAmount: D(500000), targetDate: "2030-03-31", expectedReturnPct: D(8) };
const last = async (db: Db) => (await repo.listDecisions(db)).at(-1)!;
/** The app closed after the change was made and before it was marked applied. */
const closedBeforeTheMark = (db: Db, id: string) => db.update(decisions).set({ status: "applying", appliedAt: null }).where(eq(decisions.id, id));

describe("a decision the app was closed in the middle of", () => {
  it("is in the journal, is not entered a second time by a replay, and asks", async () => {
    const { db } = await testDb();
    const bank = await perform(db, "account.create", BANK);
    await perform(db, "txn.create", cash(bank.id));
    const d = await last(db);
    await closedBeforeTheMark(db, d.id);
    await replayWaiting(db);
    expect(await repo.allTransactions(db)).toHaveLength(1);
    expect((await setupStatus(db)).cutShort).toEqual([{ seq: d.seq, what: expect.stringContaining("cash by hand") }]);

    await settleCutShort(db, d.seq, true);
    expect(await repo.allTransactions(db)).toHaveLength(1);
    expect(await setupStatus(db)).toMatchObject({ cutShort: [], applied: 2, total: 2 });
    await expect(settleCutShort(db, d.seq, true)).rejects.toThrow("already settled");
  });

  it("is applied when the user says it is not there", async () => {
    const { db } = await testDb();
    const bank = await perform(db, "account.create", BANK);
    const row = await perform(db, "txn.create", cash(bank.id));
    const d = await last(db);
    await repo.deleteTransaction(db, row.id);
    await closedBeforeTheMark(db, d.id);
    expect(await settleCutShort(db, d.seq, false)).toMatchObject({ status: "applied" });
    expect((await repo.allTransactions(db)).map((x) => x.narration)).toEqual(["cash by hand"]);
  });

  it("finishes by itself where applying twice changes nothing", async () => {
    const { db } = await testDb();
    await perform(db, "settings.save", { staleDays: 9 });
    await closedBeforeTheMark(db, (await last(db)).id);
    expect(await setupStatus(db)).toMatchObject({ cutShort: [], ready: 1 });
    await replayWaiting(db);
    expect(await setupStatus(db)).toMatchObject({ ready: 0, applied: 1 });
    expect((await repo.getAppSettings(db)).staleDays).toBe(9);
  });

  it("a change that is refused leaves nothing in the journal", async () => {
    const { db } = await testDb();
    const goal = await perform(db, "goal.create", GOAL);
    await repo.deleteGoal(db, goal.id).catch(() => undefined);
    const n = await repo.countDecisions(db);
    await expect(perform(db, "goal.delete", { id: goal.id })).rejects.toThrow();
    expect(await repo.countDecisions(db)).toBe(n);
  });
});

/** The journal of `make` loaded into an empty app, its first decision waiting for a statement that is not there. */
async function loadedBehindAMissingFile(make: (db: Db) => Promise<unknown>) {
  const one = await testDb();
  const bank = await perform(one.db, "account.create", BANK);
  await perform(one.db, "txn.create", cash(bank.id));
  await one.db.update(decisions).set({ requires: ["f".repeat(64)] }).where(eq(decisions.kind, "txn.create"));
  await make(one.db);
  const setup = parseSetup(await serialiseSetup(one.db));
  const two = await testDb();
  await loadSetup(two.db, setup);
  return two.db;
}

describe("a decision that needs no statement", () => {
  it("a goal and a target are there at once; the hand row waits for its statement", async () => {
    const db = await loadedBehindAMissingFile(async (one) => {
      await perform(one, "goal.create", GOAL);
      await perform(one, "targets.replace", { dimension: "asset_class", rows: [{ key: "equity", targetPct: D(100) }] });
    });
    expect((await repo.listGoals(db)).map((g) => g.name)).toEqual(["House"]);
    expect(await setupStatus(db)).toMatchObject({ waiting: 1 });
  });

  it("but keeps its place behind a waiting one about the same thing", async () => {
    const db = await loadedBehindAMissingFile(async (one) => {
      const goal = await perform(one, "goal.create", GOAL);
      const bank = (await repo.listAccounts(one))[0]!;
      await perform(one, "goalLink.add", { goalId: goal.id, accountId: bank.id, instrumentId: null, allocationPct: D(50) });
      await perform(one, "goal.delete", { id: goal.id });
      await perform(one, "goal.create", GOAL);
    });
    // the link waits in its place, so the delete and the second goal wait behind it: the link never lands on the second goal
    expect(await repo.listGoals(db)).toHaveLength(1);
    expect(await setupStatus(db)).toMatchObject({ waiting: 4 });
  });

  it("an app setting waits as before, and one the user chose since then stands", async () => {
    const db = await loadedBehindAMissingFile((one) => perform(one, "settings.save", { staleDays: 9, esopVestedInNetWorth: true }));
    expect((await repo.getAppSettings(db)).staleDays).not.toBe(9);
    await perform(db, "settings.save", { staleDays: 21 });
    await db.update(decisions).set({ requires: [] }).where(eq(decisions.kind, "txn.create"));
    await replayWaiting(db);
    expect(await repo.getAppSettings(db)).toMatchObject({ staleDays: 21, esopVestedInNetWorth: true });
  });
});
