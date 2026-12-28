import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import { createAccount } from "@/core/repo/accounts";
import { deleteTarget, listTargets, replaceTargets, upsertTarget } from "@/core/repo/targets";
import { addGoalLink, createGoal, deleteGoal, deleteGoalLink, listGoalLinks, listGoals, updateGoal, updateGoalLink } from "@/core/repo/goals";

let db: Db;
let close: () => void;
beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

describe("targets repo", () => {
  it("upserts by (dimension, key), lists per dimension, replaces wholesale", async () => {
    await upsertTarget(db, { dimension: "asset_class", key: "equity", targetPct: D(60) });
    await upsertTarget(db, { dimension: "asset_class", key: "equity", targetPct: D(65) });
    await upsertTarget(db, { dimension: "geography", key: "india", targetPct: D(70) });
    expect((await listTargets(db)).map((t) => [t.dimension, t.key, t.targetPct.toFixed()])).toEqual([["asset_class", "equity", "65"], ["geography", "india", "70"]]);
    expect(await listTargets(db, "geography")).toHaveLength(1);
    await replaceTargets(db, "asset_class", [{ key: "debt", targetPct: D("30.5") }, { key: "gold", targetPct: D(10) }]);
    expect((await listTargets(db, "asset_class")).map((t) => t.key)).toEqual(["debt", "gold"]);
    await deleteTarget(db, "asset_class", "debt");
    expect((await listTargets(db, "asset_class")).map((t) => t.key)).toEqual(["gold"]);
    await replaceTargets(db, "geography", []);
    expect(await listTargets(db, "geography")).toEqual([]);
  });
});

describe("goals repo", () => {
  it("CRUD on goals and links; deleting a goal removes its links", async () => {
    const acct = await createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const g = await createGoal(db, { name: "House", targetAmount: D(5000000), targetDate: "2029-03-31", expectedReturnPct: D(10) });
    expect(g.targetAmount.toFixed()).toBe("5000000");
    const g2 = await updateGoal(db, g.id, { expectedReturnPct: D(12) });
    expect(g2.expectedReturnPct.toFixed()).toBe("12");
    expect((await listGoals(db)).map((x) => x.id)).toEqual([g.id]);

    await expect(addGoalLink(db, { goalId: g.id, accountId: null, instrumentId: null, allocationPct: D(100) })).rejects.toThrow(/account or an instrument/);
    const l = await addGoalLink(db, { goalId: g.id, accountId: acct.id, instrumentId: null, allocationPct: D(100) });
    expect((await listGoalLinks(db, g.id)).map((x) => x.id)).toEqual([l.id]);
    const l2 = await updateGoalLink(db, l.id, { allocationPct: D(40) });
    expect(l2.allocationPct.toFixed()).toBe("40");
    await deleteGoalLink(db, l.id);
    expect(await listGoalLinks(db)).toEqual([]);

    await addGoalLink(db, { goalId: g.id, accountId: acct.id, instrumentId: null, allocationPct: D(50) });
    await deleteGoal(db, g.id);
    expect(await listGoals(db)).toEqual([]);
    expect(await listGoalLinks(db)).toEqual([]);
  });
});
