// An import deleted by hand, and holdings worked out again, cut off by the app closing at any write: the next open ends at the
// ledger the uncut work gives, with nothing to ask. Synthetic data only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDb, type Db } from "@/core/db/drizzle";
import type { Executor } from "@/core/db/executor";
import { closingAt, testDb } from "@/core/db/testing";
import { perform, setupStatus } from "@/core/decisions";
import { settleCutShort } from "@/core/decisions/journal";
import { reconstructHoldings, RECONSTRUCTION_SOURCE } from "@/core/holdings/reconstruct";
import { runMaintenance } from "@/core/maintenance";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { mirrorTransfer } from "@/core/transfers";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";
import { unfinishedImports } from "./unfinished";

const bank = (rows: string[]) => new TextEncoder().encode(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows].join("\n"));
const FILES: Record<string, Uint8Array> = {
  "hdfc/2024-02.csv": bank(["01/02/24,SALARY,,500.00,1900.00", "05/02/24,SHOP,100.00,,1800.00"]),
  "hdfc/2024-01.csv": bank(["01/01/24,SALARY,,500.00,1500.00", "15/01/24,SHOP,100.00,,1400.00"]),
};
const REPORT = "zerodha/taxpnl_like.xlsx";
const report = new Uint8Array(readFileSync(join(process.cwd(), "fixtures", REPORT)));

async function importFiles(db: Db, files: Record<string, Uint8Array>): Promise<void> {
  const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null) };
  await runFolderPlan(db, (await planFolder(db, Object.keys(files).map((path) => ({ path, relPath: path })), io)).lines, io);
}

async function ledger(db: Db) {
  const all = await repo.allTransactions(db);
  return {
    rows: all.map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)} ${t.quantity?.toFixed() ?? ""} ${t.narration ?? ""} ${t.notes ?? ""}`).sort(),
    links: (await repo.listTransferLinksForTransactions(db, all.map((t) => t.id))).length,
    balances: (await repo.allCheckpoints(db)).map((c) => `${c.date} ${c.kind} ${c.value?.toFixed(2)}`).sort(),
    files: (await repo.listImportBatches(db)).map((b) => b.filename).sort(),
  };
}

interface Start {
  db: Db;
  exec: Executor;
  close: () => void;
}
const batchOf = async (db: Db, filename: string) => (await repo.listImportBatches(db)).find((b) => b.filename === filename)!.id;

async function bankImported(): Promise<Start> {
  const { db, exec, close } = await testDb();
  const savings = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
  const other = await repo.createAccount(db, { institution: "Sample Bank", name: "Second", type: "bank", currency: "INR", country: "IN" });
  const leg = await repo.createTransaction(db, { accountId: other.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-01-01", quantity: null, price: null, amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR", narration: "TO OWN ACCOUNT" });
  await mirrorTransfer(db, leg.id, savings.id, { madeBy: "app" });
  await importFiles(db, FILES);
  return { db, exec, close };
}

async function reportImported(): Promise<Start> {
  const { db, exec, close } = await testDb();
  await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  await importFiles(db, { [REPORT]: report });
  return { db, exec, close };
}

/** Does `work` uncut, then cut at each write; gives what the uncut work left, and calls `then` on what each cut left once opened. */
async function cutAt(start: () => Promise<Start>, work: (db: Db) => Promise<unknown>, then: (db: Db, expected: Awaited<ReturnType<typeof ledger>>, at: string) => Promise<void>) {
  const whole = await start();
  const counted = closingAt(whole.exec, Number.MAX_SAFE_INTEGER);
  await work(counted.db);
  const expected = await ledger(whole.db);
  const total = counted.writes();
  whole.close();
  for (let n = 1; n < total; n++) {
    const { exec, close } = await start();
    const dying = closingAt(exec, n);
    await Promise.race([dying.closed, work(dying.db)]);
    const db = createDb(exec);
    await runMaintenance(db);
    expect((await repo.getSetting<Record<string, string>>(db, "maintenance.failed")) ?? {}, `write ${n}`).toEqual({});
    await then(db, expected, `cut at write ${n} of ${total}`);
    close();
  }
  return { expected, total };
}

describe("an import deleted by hand, cut off by the app closing", () => {
  for (const [label, start, file] of [
    ["a bank statement a later one leans on", bankImported, "2024-01.csv"],
    ["a broker's report its holdings are worked out from", reportImported, "taxpnl_like.xlsx"],
  ] as const) {
    it(`${label}: is deleted on the next open, as an uncut delete leaves it, and nothing is asked`, async () => {
      const untouched = await start();
      const before = await ledger(untouched.db);
      untouched.close();
      let notBegun = 0;
      const { expected } = await cutAt(start, async (db) => perform(db, "import.delete", { batchId: await batchOf(db, file) }), async (db, whole, at) => {
        const s = await setupStatus(db);
        // cut before the decision itself was written down, nothing was begun
        if (s.total === 0) notBegun += 1;
        expect(await ledger(db), at).toEqual(s.total === 0 ? before : whole);
        expect({ cutShort: s.cutShort, failed: s.failed, ready: s.ready, applied: s.applied, total: s.total }, at).toEqual({ cutShort: [], failed: [], ready: 0, applied: s.total, total: s.total });
        expect(await unfinishedImports(db), at).toEqual({ writing: null, removing: [], rebuilding: [], due: [] });
      });
      expect(expected.files).not.toContain(file);
      expect(notBegun).toBeLessThan(3);
    }, 120_000);
  }

  it("asked about all the same (the open could not finish it), either answer is an end", async () => {
    for (const isThere of [true, false]) {
      const { db, close } = await bankImported();
      await perform(db, "import.delete", { batchId: await batchOf(db, "2024-01.csv") });
      const d = (await repo.listDecisions(db)).find((x) => x.kind === "import.delete")!;
      await repo.markDecision(db, d.id, { status: "applying", message: null, appliedAt: null });
      const { cutShort } = await setupStatus(db);
      expect(cutShort.map((c) => c.seq)).toEqual([d.seq]);
      expect((await settleCutShort(db, d.seq, isThere)).status).toBe("applied");
      expect((await setupStatus(db)).failed).toEqual([]);
      close();
    }
  }, 60_000);

  it("a file deleted, imported again, and a later delete cut before it began: the later one is carried out", async () => {
    const { db, exec, close } = await bankImported();
    await perform(db, "import.delete", { batchId: await batchOf(db, "2024-01.csv") });
    const expected = await ledger(db);
    await importFiles(db, FILES);
    const dying = closingAt(exec, 3);
    await Promise.race([dying.closed, perform(dying.db, "import.delete", { batchId: await batchOf(db, "2024-01.csv") })]);
    const opened = createDb(exec);
    await runMaintenance(opened);
    expect((await ledger(opened)).files).toEqual(expected.files);
    close();
  }, 60_000);
});

describe("holdings worked out again outside an import, cut off by the app closing", () => {
  it("are there on the next open, with what the user changed of them", async () => {
    const start = async () => {
      const s = await reportImported();
      const derived = (await repo.listImportBatches(s.db)).find((b) => b.source === RECONSTRUCTION_SOURCE)!;
      const row = (await repo.listTransactions(s.db, { importBatchId: derived.id }, { limit: 1, offset: 0 })).rows[0]!;
      await repo.updateTransaction(s.db, row.id, { notes: "looked up", amount: row.amount.plus(7) });
      return s;
    };
    const { expected, total } = await cutAt(start, async (db) => reconstructHoldings(db, (await repo.listAccounts(db)).find((a) => a.name === "Demat")!.id), async (db, whole, at) => {
      expect(await ledger(db), at).toEqual(whole);
      expect((await unfinishedImports(db)).rebuilding, at).toEqual([]);
    });
    expect(total).toBeGreaterThan(5);
    expect(expected.rows.some((r) => r.endsWith("looked up"))).toBe(true);
  }, 120_000);
});
