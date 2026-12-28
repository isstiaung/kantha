// Rebuild from statements, as Settings runs it, without the network: a folder import and the decisions made after it give the
// same results snapshot after the setup is saved, everything deleted, the setup loaded and the folder imported again.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { withLedgerLock } from "@/core/ledgerLock";
import * as repo from "@/core/repo";
import { buildSnapshot, diffSnapshots } from "@/core/snapshot";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";

const FIXTURES = join(process.cwd(), "fixtures");
const FILES = ["presets/canara_savings.csv", "axis/axis_relationship_like.pdf", "zerodha/tradebook_like.csv", "zerodha/taxpnl_like.xlsx", "cas/cdsl_cas_like.pdf", "fixedincome/stable_bonds_like.xlsx", "fixedincome/wint_like.xlsx"];
const read = async (p: string) => new Uint8Array(readFileSync(p));
const AS_OF = "2026-10-31";

async function importFolder(db: Awaited<ReturnType<typeof testDb>>["db"]) {
  const plan = await planFolder(db, FILES.map((f) => ({ path: join(FIXTURES, f), relPath: f })), { read, passwords: new RunPasswords(async () => null) });
  return runFolderPlan(db, plan.lines, { read });
}

describe("rebuild from statements", () => {
  it("snapshot, setup, start over, load, import the folder: no differences", async () => {
    const { db } = await testDb();
    // the CAS fixture's synthetic participants have no catalogue account: the user made them, by hand (decisions)
    await perform(db, "account.create", { institution: "Alpha", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    await perform(db, "account.create", { institution: "Betawater Services", name: "Bonds", type: "bond_platform", currency: "INR", country: "IN" });
    await perform(db, "account.create", { institution: "Stable Money", name: "Bonds", type: "bond_platform", currency: "INR", country: "IN" });
    const first = await importFolder(db);
    expect(first.failed).toEqual([]);
    // a decision on an account the import created
    const canara = (await repo.listAccounts(db)).find((a) => a.institution === "Canara")!;
    await perform(db, "account.update", { id: canara.id, patch: { notes: "salary account" } });
    const before = await buildSnapshot(db, AS_OF);
    const setup = await serialiseSetup(db);

    await repo.resetAllData(db);
    expect(await repo.listAccounts(db)).toEqual([]);
    await withLedgerLock(db, () => loadSetup(db, parseSetup(setup)));
    const again = await importFolder(db);
    expect(again.failed).toEqual([]);

    expect(diffSnapshots(before, await buildSnapshot(db, AS_OF))).toEqual([]);
    // each account once: the replayed creations and the import's own did not double up
    const names = (await repo.listAccounts(db)).map((a) => `${a.institution} · ${a.name}`);
    expect(new Set(names).size).toBe(names.length);
  }, 60_000);
});
