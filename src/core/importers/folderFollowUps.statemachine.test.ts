// A folder line whose file went in but whose follow-ups then failed is reported, and its
// follow-ups run again once every file is in (the next plan lists the file as imported and would never run them). Synthetic data.
import { describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { unfinishedImports } from "./unfinished";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";

const calls: { accountId: string; committed: boolean; failed: boolean }[] = [];
let failNext = false;
let failAlways = false;
let failClosing = false;
vi.mock("./statementImport", async (orig) => {
  const real = await orig<typeof import("./statementImport")>();
  return {
    ...real,
    afterStatements: async (...args: Parameters<typeof real.afterStatements>) => {
      const failed = failNext || failAlways;
      failNext = false;
      calls.push({ accountId: args[1].id, committed: args[2].committed, failed });
      if (failed) throw new Error("bridge lost");
      return real.afterStatements(...args);
    },
  };
});

vi.mock("./afterImport", async (orig) => {
  const real = await orig<typeof import("./afterImport")>();
  return {
    ...real,
    afterImport: async (...args: Parameters<typeof real.afterImport>) => {
      if (failClosing) throw new Error("bridge lost");
      return real.afterImport(...args);
    },
  };
});

/** An HDFC NetBanking-style CSV for the built-in `hdfc_savings` preset. */
const csv = (rows: [date: string, narration: string, withdrawal: string, deposit: string, balance: string][]) =>
  new TextEncoder().encode(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows.map((r) => r.join(","))].join("\n"));

describe("a folder line that fails after its commit", () => {
  it("is reported, and its follow-ups run again at the end of the run", async () => {
    const { db, close } = await testDb();
    const files = new Map<string, Uint8Array>([["a1.csv", csv([["01/01/24", "OPENING CREDIT", "", "500.00", "1500.00"], ["15/01/24", "SHOP", "100.00", "", "1400.00"]])]]);
    const mem = { read: async (p: string) => files.get(p)!, passwords: new RunPasswords(async () => null) };
    const plan = await planFolder(db, [...files.keys()].map((k) => ({ path: k, relPath: `hdfc/${k}` })), mem);
    expect(plan.lines.map((l) => l.status)).toEqual(["new"]);
    failNext = true;
    const r = await runFolderPlan(db, plan.lines, { read: mem.read });
    // the file is in: the next plan lists it as imported
    expect(await repo.listImportBatches(db)).toHaveLength(1);
    // the file is in and its steps ran again successfully: not a failure, so a rebuild goes on
    expect(r.failed).toEqual([]);
    expect(r.done).toBe(1);
    const [account] = await repo.listAccounts(db);
    expect(calls).toEqual([
      { accountId: account!.id, committed: true, failed: true },
      { accountId: account!.id, committed: true, failed: false },
    ]);
    expect(r.after).toContain("The steps after a1.csv ran.");
    close();
  }, 30_000);
});

describe("what a folder run did not finish is said apart from what it did", () => {
  const run = async () => {
    const { db, close } = await testDb();
    const files = new Map<string, Uint8Array>([["a1.csv", csv([["01/01/24", "OPENING CREDIT", "", "500.00", "1500.00"]])]]);
    const mem = { read: async (p: string) => files.get(p)!, passwords: new RunPasswords(async () => null) };
    const start = async () => runFolderPlan(db, (await planFolder(db, [{ path: "a1.csv", relPath: "hdfc/a1.csv" }], mem)).lines, { read: mem.read });
    return { db, close, start };
  };

  it("nothing, when all of it ran", async () => {
    const { close, start } = await run();
    expect((await start()).problems).toEqual([]);
    close();
  }, 30_000);

  it("closing steps that stopped, and a file's steps that failed twice: named, and still due on the next open", async () => {
    for (const which of ["closing", "file"] as const) {
      const { db, close, start } = await run();
      failClosing = which === "closing";
      failAlways = which === "file";
      const r = await start().finally(() => ((failClosing = false), (failAlways = false)));
      expect(r.done).toBe(1);
      expect(r.problems).toEqual([expect.stringContaining("bridge lost")]);
      expect(r.after).toEqual(expect.arrayContaining(r.problems));
      expect((await unfinishedImports(db)).due).toEqual([(await repo.listAccounts(db))[0]!.id]);
      close();
    }
  }, 30_000);

  it("a saved decision that could not be applied", async () => {
    const { db, close, start } = await run();
    await repo.appendDecision(db, { kind: "transaction.delete", payload: { row: { account: { institution: "Sample", name: "Gone", currency: "INR" }, tradeDate: "2024-01-01", type: "FEE", amount: "1", narration: null, instrument: null, n: 0 } }, requires: [], recordedAt: "2024-02-01T00:00:00.000Z", status: "waiting" });
    const r = await start();
    expect(r.done).toBe(1);
    expect(r.problems).toHaveLength(1);
    close();
  }, 30_000);
});
