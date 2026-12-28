// State-machine audit: a folder run against the data being replaced under it. Start over and
// Rebuild take the ledger lock per step; a folder run takes it per line, so a wipe can land between two lines.

import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { withDecisionsHeld } from "@/core/decisions/journal";
import * as repo from "@/core/repo";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";

/** An HDFC NetBanking-style CSV for the built-in `hdfc_savings` preset. */
const csv = (rows: [date: string, narration: string, withdrawal: string, deposit: string, balance: string][]) =>
  new TextEncoder().encode(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows.map((r) => r.join(","))].join("\n"));

describe("a folder run and Start over", () => {
  it("Start over asked while a folder is importing leaves the database empty: the run does not go on writing into it", async () => {
    const { db } = await testDb();
    const files = new Map<string, Uint8Array>([
      ["a1.csv", csv([["01/01/24", "OPENING CREDIT", "", "500.00", "1500.00"], ["15/01/24", "SHOP", "100.00", "", "1400.00"]])],
      ["a2.csv", csv([["01/02/24", "SALARY", "", "1000.00", "2400.00"], ["20/02/24", "SHOP", "50.00", "", "2350.00"]])],
    ]);
    const mem = { read: async (p: string) => files.get(p)!, passwords: new RunPasswords(async () => null) };
    const plan = await planFolder(db, [...files.keys()].map((k) => ({ path: k, relPath: `hdfc/${k}` })), mem);
    expect(plan.lines.map((l) => l.status)).toEqual(["new", "new"]);
    let wipe: Promise<void> | null = null;
    const r = await runFolderPlan(db, plan.lines, {
      read: mem.read,
      onLine: (id, state) => {
        // the user goes to Settings → Start over while the first file is importing: the wipe waits for the ledger lock and runs
        // between the two lines (replacingData takes the same locks, after the market runner)
        if (id === plan.lines[0]!.id && state === "done" && !wipe) wipe = withDecisionsHeld(db, () => repo.resetAllData(db));
      },
    });
    await wipe!;
    // FINDING: the second line creates the account again and imports into the wiped database; nothing stops a run whose plan
    // was made against data that is gone (no "import in progress" guard on Start over / Rebuild, no generation check per line)
    expect(r.failed.map((f) => f.message)).toEqual([]);
    expect(await repo.listAccounts(db)).toEqual([]);
    expect(await repo.allTransactions(db)).toEqual([]);
  }, 30_000);
});
