// Rebuild from statements reproduces every file the database had imported, not only those still in the folder: a report
// downloaded again replaces the older download in the folder, yet decisions made while the older one was in require it, and
// every later decision waits behind them. The older one comes back from the copy the app kept of it. A copy that is
// missing is named, with the decisions that wait for it. Also: a file deleted and imported again stays imported on a replay.
// Synthetic data only.
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { decisions } from "@/core/db/schema";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { setupStatus } from "@/core/decisions/journal";
import { sha256HexBytes } from "@/core/importers/commit";
import { planFolder, runFolderPlan, RunPasswords, type FolderEntry } from "@/core/importers/folder";
import type { StatementFileInput } from "@/core/importers/statementImport";
import { withLedgerLock } from "@/core/ledgerLock";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildSnapshot, diffSnapshots } from "@/core/snapshot";
import { rebuildFromStatements, type RebuildIo, type RunStep } from "./fromStatements";

const HEAD = "Txn Date,Value Date,Cheque No.,Description,Branch Code,Debit,Credit,Balance";
type Line = [date: string, narration: string, debit: string, credit: string, balance: string];
const csv = (lines: Line[]) => new TextEncoder().encode([HEAD, ...lines.map(([d, n, dr, cr, b]) => `${d},${d},,${n},1234,${dr ? `"${dr}"` : ""},${cr ? `"${cr}"` : ""},"${b}"`)].join("\n") + "\n");

// two downloads of one bank's statement, the second a rolling window that no longer reaches January: both were imported
const OLDER = csv([
  ["01-01-2026", "SALARY SAMPLE EMPLOYER", "", "10,000.00", "10,000.00"],
  ["15-01-2026", "POS SAMPLE SHOP", "2,000.00", "", "8,000.00"],
  ["10-02-2026", "CHQ DEP SAMPLE FRIEND", "", "1,000.00", "9,000.00"],
  ["05-03-2026", "POS SAMPLE CAFE", "500.00", "", "8,500.00"],
]);
const NEWER = csv([
  ["10-02-2026", "CHQ DEP SAMPLE FRIEND", "", "1,000.00", "9,000.00"],
  ["05-03-2026", "POS SAMPLE CAFE", "500.00", "", "8,500.00"],
  ["12-04-2026", "SALARY SAMPLE EMPLOYER", "", "3,000.00", "11,500.00"],
  ["20-05-2026", "POS SAMPLE SHOP", "1,500.00", "", "10,000.00"],
]);
const AS_OF = "2026-06-30";

/** A statements folder and the app's kept copies, in memory. */
class Files {
  folder = new Map<string, Uint8Array>();
  kept = new Map<string, Uint8Array>();
  entries = (): FolderEntry[] => [...this.folder.keys()].map((p) => ({ path: p, relPath: p.replace(/^\/statements\//, "") }));
  read = async (p: string) => {
    const b = this.folder.get(p);
    if (!b) throw new Error(`no file ${p}`);
    return b;
  };
  readKept = async (p: string) => {
    const b = this.kept.get(p);
    if (!b) throw new Error("not found");
    return b;
  };
  archive = async (f: StatementFileInput) => {
    const path = `/app/imports/${f.sha256.slice(0, 12)}-${f.filename}`;
    this.kept.set(path, f.bytes);
    return path;
  };
}

async function importFolder(db: Db, files: Files) {
  const plan = await planFolder(db, files.entries(), { read: files.read, passwords: new RunPasswords(async () => null) });
  const run = await runFolderPlan(db, plan.lines, { read: files.read, archive: files.archive });
  expect(run.failed).toEqual([]);
  return run;
}

const runStep: RunStep = async (_id, fn) => (await fn(() => undefined)).value;

function rebuildIo(db: Db, files: Files): RebuildIo {
  return {
    folderEntries: async () => files.entries(),
    read: files.read,
    readKept: files.readKept,
    passwords: new RunPasswords(async () => null),
    saveSetup: async () => "/statements/setup.json",
    backup: async () => "/statements/backup.zip",
    results: { path: "/statements/results.json", asOf: AS_OF },
    wipe: (note) => repo.resetAllData(db, { note }),
    archive: files.archive,
  };
}

/** The ledger as a list, by what each row is (no ids). */
async function ledger(db: Db) {
  const accounts = new Map((await repo.listAccounts(db)).map((a) => [a.id, `${a.institution} · ${a.name}`]));
  return (await repo.allTransactions(db)).map((t) => `${accounts.get(t.accountId)} ${t.tradeDate} ${t.type} ${t.amount.toFixed()} ${t.narration ?? ""}`).sort();
}

/** The database before the rebuild: both downloads imported, a decision on the older, a hand fixed deposit after it. */
async function original(files: Files) {
  const { db } = await testDb();
  files.folder.set("/statements/banks/canara-savings.csv", OLDER);
  await importFolder(db, files);
  const canara = (await repo.listAccounts(db)).find((a) => a.institution === "Canara")!;
  // made while only the older download was in: it requires that file
  await perform(db, "txn.create", { accountId: canara.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2026-06-10", quantity: null, price: null, amount: D(300), fees: D(0), taxes: D(0), currency: "INR", narration: "cash by hand" });
  // the newer download replaces the older one in the folder, under the same name
  files.folder.set("/statements/banks/canara-savings.csv", NEWER);
  await importFolder(db, files);
  expect((await repo.listImportBatches(db)).filter((b) => b.source !== "reconstruction").map((b) => b.storedPath !== null)).toEqual([true, true]);
  // a deposit added by hand in an account of its own: it requires no file at all
  const fds = await perform(db, "account.create", { institution: "Testfin", name: "Deposits", type: "fd_platform", currency: "INR", country: "IN" });
  await perform(db, "fixedIncome.create", {
    accountId: fds.id,
    name: "Sample FD",
    terms: { kind: "fd", principal: D(50000), rate: D("7.5"), startDate: "2026-01-10", maturityDate: "2027-01-10", compounding: "quarterly", payout: "cumulative" },
    booking: "opening_balance",
    units: D(1),
  });
  return db;
}

describe("Rebuild from statements imports every file the database had imported", () => {
  it("an older download no longer in the folder comes back from its kept copy: every decision applies, the ledger is the same", async () => {
    const files = new Files();
    const db = await original(files);
    const before = { snapshot: await buildSnapshot(db, AS_OF), ledger: await ledger(db) };
    expect(before.ledger.some((l) => l.includes("cash by hand"))).toBe(true);

    const r = await rebuildFromStatements(db, rebuildIo(db, files), runStep);
    expect(r.held.map((k) => k.filename)).toEqual(["canara-savings.csv"]);
    expect(r.missing).toEqual([]);
    expect(r.run.failed).toEqual([]);
    expect(r.waiting).toMatchObject({ waiting: 0, failed: 0, files: [], heldBehind: [], lines: [] });
    const status = await setupStatus(db);
    expect({ waiting: status.waiting, failed: status.failed, applied: status.applied }).toEqual({ waiting: 0, failed: [], applied: status.total });
    expect(await ledger(db)).toEqual(before.ledger);
    expect(diffSnapshots(before.snapshot, await buildSnapshot(db, AS_OF))).toEqual([]);
    // the hand deposit is back
    expect((await repo.listInstruments(db)).filter((i) => i.kind === "fd").map((i) => i.name)).toEqual(["Sample FD"]);
    // and both files are kept again
    expect(files.kept.size).toBe(2);
  }, 60_000);

  it("a kept copy that is missing is named, with the decisions that wait for it and those held behind them", async () => {
    const files = new Files();
    const db = await original(files);
    const olderSha = await sha256HexBytes(OLDER);
    // the app's copy of the older download is gone
    for (const [p, b] of files.kept) if ((await sha256HexBytes(b)) === olderSha) files.kept.delete(p);

    const r = await rebuildFromStatements(db, rebuildIo(db, files), runStep);
    expect(r.held).toEqual([]);
    expect(r.missing).toEqual([{ sha256: olderSha, filename: "canara-savings.csv", why: expect.stringContaining("could not be read") }]);
    expect(r.waiting.waiting).toBeGreaterThanOrEqual(2);
    expect(r.waiting.files).toEqual([{ sha256: olderSha, filename: "canara-savings.csv", keptCopy: expect.stringContaining("could not be read"), decisions: [expect.objectContaining({ what: expect.stringContaining("cash by hand") })] }]);
    expect(r.waiting.heldBehind.map((d) => d.what)).toContainEqual(expect.stringContaining("Sample FD"));
    const text = r.waiting.lines.join(" ");
    expect(text).toContain("canara-savings.csv (not in the folder, and the copy the app kept");
    expect(text).toContain("waits behind those");
    expect(text).toContain("Sample FD");
  }, 60_000);
});

describe("a file deleted and imported again stays imported on a replay", () => {
  async function startOver(db: Db, files: Files) {
    const setup = await serialiseSetup(db);
    await repo.resetAllData(db);
    await withLedgerLock(db, () => loadSetup(db, parseSetup(setup)));
    await importFolder(db, files);
  }
  const batchOf = async (db: Db) => (await repo.listImportBatches(db)).find((b) => b.source !== "reconstruction");

  it("import, delete, import again, delete, import again: after Start over the file is in and the ledger is the same", async () => {
    const files = new Files();
    files.folder.set("/statements/banks/canara-savings.csv", OLDER);
    const { db } = await testDb();
    await importFolder(db, files);
    await perform(db, "import.delete", { batchId: (await batchOf(db))!.id });
    await importFolder(db, files);
    await perform(db, "import.delete", { batchId: (await batchOf(db))!.id });
    await importFolder(db, files);
    expect(await batchOf(db)).toBeDefined();
    const before = await ledger(db);
    expect(before.length).toBe(4);

    await startOver(db, files);
    expect(await batchOf(db)).toBeDefined();
    expect(await ledger(db)).toEqual(before);
    const status = await setupStatus(db);
    expect({ waiting: status.waiting, failed: status.failed }).toEqual({ waiting: 0, failed: [] });
    // each delete says why it did nothing
    expect(status.notNeeded.filter((n) => n.message.startsWith("Not deleted: the file was imported again")).length).toBe(2);
    // and a second Start over gives the same again (the notes are not doubled)
    const decisions = (await repo.listDecisions(db)).length;
    await startOver(db, files);
    expect(await ledger(db)).toEqual(before);
    expect((await repo.listDecisions(db)).length).toBe(decisions);
  }, 60_000);

  it("a journal from before the notes (two deletes, the file imported now): saving the setup notes it back, and Start over keeps it", async () => {
    const files = new Files();
    files.folder.set("/statements/banks/canara-savings.csv", OLDER);
    const { db } = await testDb();
    await importFolder(db, files);
    await perform(db, "import.delete", { batchId: (await batchOf(db))!.id });
    await importFolder(db, files);
    await perform(db, "import.delete", { batchId: (await batchOf(db))!.id });
    await importFolder(db, files);
    await perform(db, "goal.create", { name: "Sample goal", targetAmount: D(100000), targetDate: "2030-03-31", expectedReturnPct: D(8) });
    // as the journal stood before this change: no note of either import back
    await db.delete(decisions).where(eq(decisions.kind, "import.again"));
    expect((await repo.listDecisions(db)).map((d) => d.kind)).toEqual(["import.delete", "import.delete", "goal.create"]);
    const before = await ledger(db);
    await startOver(db, files);
    expect((await repo.listDecisions(db)).map((d) => d.kind)).toEqual(["import.delete", "import.delete", "goal.create", "import.again"]);
    expect(await batchOf(db)).toBeDefined();
    expect(await ledger(db)).toEqual(before);
    expect((await setupStatus(db)).waiting).toBe(0);
  }, 60_000);

  it("import, delete, import again, delete: after Start over the file is deleted", async () => {
    const files = new Files();
    files.folder.set("/statements/banks/canara-savings.csv", OLDER);
    const { db } = await testDb();
    await importFolder(db, files);
    await perform(db, "import.delete", { batchId: (await batchOf(db))!.id });
    await importFolder(db, files);
    await perform(db, "import.delete", { batchId: (await batchOf(db))!.id });
    expect(await batchOf(db)).toBeUndefined();
    await startOver(db, files);
    expect(await batchOf(db)).toBeUndefined();
    expect(await ledger(db)).toEqual([]);
  }, 60_000);

  it("import, delete (never imported again): after Start over the file is deleted", async () => {
    const files = new Files();
    files.folder.set("/statements/banks/canara-savings.csv", OLDER);
    const { db } = await testDb();
    await importFolder(db, files);
    await perform(db, "import.delete", { batchId: (await batchOf(db))!.id });
    expect((await repo.listDecisions(db)).map((d) => d.kind)).toEqual(["import.delete"]);
    await startOver(db, files);
    expect(await batchOf(db)).toBeUndefined();
    expect(await ledger(db)).toEqual([]);
    expect((await setupStatus(db)).waiting).toBe(0);
  }, 60_000);
});
