// A saved decision that could not apply is tried again whenever the replay passes it: what it needed may be there later.

import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { nowIso } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { loadDecisions, replayWaiting } from "./journal";

describe("a failed decision", () => {
  it("applies on a later replay once what it is about exists", async () => {
    const { db } = await testDb();
    const account = { institution: "Sample Bank", name: "Savings", type: "bank", currency: "INR" };
    const r = await loadDecisions(db, [{ seq: 1, kind: "account.update", payload: { account, patch: { notes: "joint" } }, requires: [], recordedAt: nowIso() }], []);
    expect(r.failed).toBe(1);
    await repo.createAccount(db, { institution: "Sample Bank", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const again = await replayWaiting(db);
    expect(again.applied).toBe(1);
    expect((await repo.listDecisions(db)).map((d) => d.status)).toEqual(["applied"]);
    expect((await repo.listAccounts(db))[0]!.notes).toBe("joint");
  });
});

describe("a failed decision of an action not safe to apply twice", () => {
  it("is not retried: a row-writing action could write its row twice", async () => {
    const { db } = await testDb();
    const r = await loadDecisions(db, [{ seq: 1, kind: "goal.delete", payload: { goal: { name: "Nothing" } }, requires: [], recordedAt: nowIso() }], []);
    expect(r.failed).toBe(1);
    expect((await replayWaiting(db)).outcomes).toEqual([]);
  });
});
