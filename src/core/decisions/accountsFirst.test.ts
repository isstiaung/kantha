// The account decisions apply as soon as their own files are in, ahead of an earlier decision still waiting and while a folder
// run holds the rest back; an account an import made under its guide's spelling is the user's account.

import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { nowIso } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { deferReplays, loadDecisions, replayWaiting } from "./journal";

const create = (seq: number, institution: string, name: string, type = "bond_platform") => ({ seq, kind: "account.create", payload: { institution, name, type, currency: "INR", country: "IN" }, requires: [], recordedAt: nowIso() });
const waitingOnAFile = (seq: number) => ({ seq, kind: "transfers.mirrorAll", payload: {}, requires: ["f".repeat(64)], recordedAt: nowIso() });

describe("account decisions first", () => {
  it("an account decision after one still waiting for its file applies now; the waiting one keeps waiting", async () => {
    const { db } = await testDb();
    const r = await loadDecisions(db, [waitingOnAFile(1), create(2, "Shriram Finance", "FD", "fd_platform")], [{ sha256: "f".repeat(64), filename: "later.csv" } as never]);
    expect(r.applied).toBe(1);
    expect(r.blocked?.seq).toBe(1);
    expect((await repo.listAccounts(db)).map((a) => a.institution)).toEqual(["Shriram Finance"]);
    expect((await repo.listDecisions(db)).map((d) => d.status)).toEqual(["waiting", "applied"]);
  });

  it("while a folder run holds replays back, account decisions still apply", async () => {
    const { db } = await testDb();
    const release = deferReplays(db);
    await loadDecisions(db, [waitingOnAFile(1)], [{ sha256: "f".repeat(64), filename: "later.csv" } as never]);
    await repo.insertDecisions(db, [{ ...create(2, "Stable Money", "FD", "fd_platform"), status: "waiting" as const }]);
    await replayWaiting(db);
    release();
    expect((await repo.listAccounts(db)).map((a) => `${a.institution} · ${a.name}`)).toEqual(["Stable Money · FD"]);
  });

  it("an account an import made as 'Wint Wealth · Bonds' is the user's 'WintWealth · Bonds': adopted and renamed, no second one", async () => {
    const { db } = await testDb();
    await repo.createAccount(db, { institution: "Wint Wealth", name: "Bonds", type: "bond_platform", currency: "INR", country: "IN" });
    const r = await loadDecisions(db, [create(1, "WintWealth", "Bonds")], []);
    expect(r.applied).toBe(1);
    expect((await repo.listAccounts(db)).map((a) => `${a.institution} · ${a.name}`)).toEqual(["WintWealth · Bonds"]);
  });
});
