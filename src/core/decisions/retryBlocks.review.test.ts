// Review: the replay now retries failed decisions in their place. A failed decision
// whose file has since gone (Import → Delete) is treated like a waiting one: it blocks every decision after it, where before
// it was skipped. Synthetic data.

import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { commitImport, deleteImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import { D, ZERO } from "@/core/model/decimal";
import { nowIso } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { loadDecisions, replayWaiting, setupStatus } from "./journal";

const sha = (file: string) => Buffer.from(file).toString("hex").padEnd(64, "0");

async function statement(db: Db, accountId: string, file: string, date: string): Promise<string> {
  const fresh: HashedRow[] = [{ row: { tradeDate: date, type: "DEPOSIT", amount: D(100), fees: ZERO, taxes: ZERO, currency: "INR", narration: `CREDIT ${file}`, balance: D(100), rowIndex: 0, raw: {} }, hash: `${file}-0` }];
  return (await commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${file}.csv`, sha256: sha(file), storedPath: null, params: {}, fresh, checkpoint: { date, balance: D(100) } })).batchId;
}

describe("a decision that could not apply, whose file is later deleted", () => {
  it("does not stop the decisions after it from applying when their own files are back", async () => {
    const { db } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const f = await statement(db, a.id, "f", "2024-01-05");
    // seq 1 fails on apply (its target never existed); seq 2 waits for file g
    const r1 = await loadDecisions(
      db,
      [
        { seq: 1, kind: "account.delete", payload: { account: { institution: "Ghost", name: "None", type: "bank", currency: "INR" } }, requires: [sha("f")], recordedAt: nowIso() },
        { seq: 2, kind: "settings.save", payload: { patch: { autoAfterImport: false } }, requires: [sha("g")], recordedAt: nowIso() },
      ],
      [
        { sha256: sha("f"), filename: "f.csv" },
        { sha256: sha("g"), filename: "g.csv" },
      ],
    );
    expect(r1.outcomes.map((o) => [o.seq, o.status])).toEqual([[1, "failed"]]);
    expect(r1.blocked?.seq).toBe(2);
    // the user deletes the import of f (Import → Delete), then imports g
    await deleteImport(db, f);
    await statement(db, a.id, "g", "2024-02-05");
    const r2 = await replayWaiting(db);
    // FINDING: the failed seq 1 is tried again first, its file f is missing, and the replay blocks on it: seq 2 never applies.
    // Before cf739cb a failed decision was skipped and seq 2 applied here. Only "Stop waiting for f.csv" (a waiver) unblocks it.
    expect(r2.blocked).toBeNull();
    expect(r2.outcomes.map((o) => [o.seq, o.status])).toEqual([[2, "applied"]]);
    expect((await repo.getAppSettings(db)).autoAfterImport).toBe(false);
    expect((await setupStatus(db)).waiting).toBe(0);
  });
});
