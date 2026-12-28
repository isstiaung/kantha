// A rebuild deletes all data and builds it again over minutes. Closed in between, or its data replaced under it, it must say so and
// carry on from where it was, never start again from the half-built data. Synthetic data only.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup, setupStatus } from "@/core/decisions";
import { deferReplays, withDecisionsHeld } from "@/core/decisions/journal";
import { planFolder, runFolderPlan, RunPasswords, type FolderEntry } from "@/core/importers/folder";
import type { StatementFileInput } from "@/core/importers/statementImport";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildSnapshot, diffSnapshots } from "@/core/snapshot";
import { carryOnRebuild, rebuildEnded, rebuildFromStatements, type RebuildIo, type RebuildStepId, type RunStep } from "./fromStatements";
import { applyReady } from "./applyReady";
import { spareCopies, unfinishedRebuild } from "./unfinished";

const HEAD = "Txn Date,Value Date,Cheque No.,Description,Branch Code,Debit,Credit,Balance";
const csv = (lines: [date: string, narration: string, debit: string, credit: string, balance: string][]) => new TextEncoder().encode([HEAD, ...lines.map(([d, n, dr, cr, b]) => `${d},${d},,${n},1234,${dr ? `"${dr}"` : ""},${cr ? `"${cr}"` : ""},"${b}"`)].join("\n") + "\n");
const FIRST = csv([["01-01-2026", "SALARY SAMPLE EMPLOYER", "", "10,000.00", "10,000.00"], ["15-01-2026", "POS SAMPLE SHOP", "2,000.00", "", "8,000.00"]]);
const SECOND = csv([["10-02-2026", "CHQ DEP SAMPLE FRIEND", "", "1,000.00", "9,000.00"], ["05-03-2026", "POS SAMPLE CAFE", "500.00", "", "8,500.00"]]);
const AS_OF = "2026-06-30";

/** The computer's disk: it outlives the app being closed. */
class Disk {
  folder = new Map<string, Uint8Array>([["/statements/banks/canara-1.csv", FIRST], ["/statements/banks/canara-2.csv", SECOND]]);
  kept = new Map<string, Uint8Array>();
  setup = "";
  entries = (): FolderEntry[] => [...this.folder.keys()].map((p) => ({ path: p, relPath: p.replace(/^\/statements\//, "") }));
  from = (m: Map<string, Uint8Array>) => async (p: string) => {
    const b = m.get(p);
    if (!b) throw new Error("not found");
    return b;
  };
  archive = async (f: StatementFileInput) => {
    const path = `/app/imports/${f.sha256.slice(0, 12)}-${f.filename}`;
    this.kept.set(path, f.bytes);
    return path;
  };
  io = (db: Db): RebuildIo => ({
    folderEntries: async () => this.entries(),
    read: this.from(this.folder),
    readKept: this.from(this.kept),
    passwords: new RunPasswords(async () => null),
    results: { path: "/statements/results.json", asOf: AS_OF },
    saveSetup: async (text) => {
      this.setup = text;
      return "/statements/setup.json";
    },
    readSetup: async () => this.setup,
    backup: async () => "/statements/backup.zip",
    wipe: (note) => repo.resetAllData(db, { note }),
    archive: this.archive,
  });
}

class Closed extends Error {}
const whole: RunStep = async (_id, fn) => (await fn(() => undefined)).value;
/** The app closed just before `at`. */
const closedBefore = (at: RebuildStepId): RunStep => async (id, fn) => {
  if (id === at) throw new Closed();
  return (await fn(() => undefined)).value;
};

async function original(disk: Disk) {
  const { db } = await testDb();
  const plan = await planFolder(db, disk.entries(), { read: disk.from(disk.folder), passwords: new RunPasswords(async () => null) });
  await runFolderPlan(db, plan.lines, { read: disk.from(disk.folder), archive: disk.archive });
  const account = (await repo.listAccounts(db)).find((a) => a.institution === "Canara")!;
  await perform(db, "txn.create", { accountId: account.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2026-06-10", quantity: null, price: null, amount: D(300), fees: D(0), taxes: D(0), currency: "INR", narration: "cash by hand" });
  await perform(db, "goal.create", { name: "House", targetAmount: D(500000), targetDate: "2030-03-31", expectedReturnPct: D(8) });
  // one of the two is in the app's kept copies only
  disk.folder.delete("/statements/banks/canara-1.csv");
  return db;
}

describe("a rebuild the app was closed in the middle of", () => {
  for (const at of ["load", "import"] as const) {
    it(`before "${at}": says so, and carried on it gives what was there before`, async () => {
      const disk = new Disk();
      const db = await original(disk);
      const before = await buildSnapshot(db, AS_OF);
      await expect(rebuildFromStatements(db, disk.io(db), closedBefore(at))).rejects.toBeInstanceOf(Closed);
      expect(await repo.allTransactions(db)).toEqual([]);

      const note = (await unfinishedRebuild(db))!;
      expect(note).toMatchObject({ stage: at, results: { path: "/statements/results.json", asOf: AS_OF }, setupPath: "/statements/setup.json", backupPath: "/statements/backup.zip" });
      expect(note.imported.map((f) => f.filename).sort()).toEqual(["canara-1.csv", "canara-2.csv"]);

      const r = await carryOnRebuild(db, note, disk.io(db), whole);
      expect(r).toMatchObject({ missing: [], waiting: { waiting: 0, failed: 0 } });
      expect(diffSnapshots(before, await buildSnapshot(db, AS_OF))).toEqual([]);
      expect(await repo.listGoals(db)).toHaveLength(1);
      expect((await unfinishedRebuild(db))!.stage).toBe("prices");
      await rebuildEnded(db);
      expect(await unfinishedRebuild(db)).toBeNull();
    }, 60_000);
  }

  it("half-way through the files: only the rest is imported, and each decision applies once", async () => {
    const disk = new Disk();
    const db = await original(disk);
    const before = await buildSnapshot(db, AS_OF);
    const io = disk.io(db);
    let reads = 0;
    // the disk goes away after the first file is in: the second fails, as when the app closes under it
    const run = await rebuildFromStatements(db, { ...io, archive: async (f) => (++reads > 1 ? Promise.reject(new Error("no disk")) : disk.archive(f)) }, whole).catch(() => null);
    expect(run?.run.failed.length ?? 1).toBeGreaterThan(0);
    const note = (await unfinishedRebuild(db))!;
    await carryOnRebuild(db, note, io, whole);
    expect(diffSnapshots(before, await buildSnapshot(db, AS_OF))).toEqual([]);
    expect((await repo.allTransactions(db)).filter((x) => x.narration === "cash by hand")).toHaveLength(1);
  }, 60_000);

  it("a kept copy gone meanwhile is named, not passed over", async () => {
    const disk = new Disk();
    const db = await original(disk);
    await expect(rebuildFromStatements(db, disk.io(db), closedBefore("import"))).rejects.toBeInstanceOf(Closed);
    disk.kept.clear();
    const r = await carryOnRebuild(db, (await unfinishedRebuild(db))!, disk.io(db), whole);
    expect(r.missing.map((m) => m.filename)).toEqual(["canara-1.csv"]);
    expect(r.waiting.lines.join(" ")).toContain("canara-1.csv");
  }, 60_000);
});

describe("a rebuild whose data is replaced while it imports", () => {
  it("stops and says so: the import step is never done", async () => {
    const disk = new Disk();
    const db = await original(disk);
    let done = false;
    const io = disk.io(db);
    const replacedAfterFirst: RebuildIo = {
      ...io,
      onLine: (_id, state) => {
        if (state !== "done" || done) return;
        done = true;
        void withDecisionsHeld(db, () => repo.resetAllData(db));
      },
    };
    await expect(rebuildFromStatements(db, replacedAfterFirst, whole)).rejects.toThrow(/replaced|stopped/i);
  }, 60_000);

  it("deleting all data takes the note with it: there is nothing left to carry on", async () => {
    const disk = new Disk();
    const db = await original(disk);
    await expect(rebuildFromStatements(db, disk.io(db), closedBefore("import"))).rejects.toBeInstanceOf(Closed);
    await repo.resetAllData(db);
    expect(await unfinishedRebuild(db)).toBeNull();
    expect((await setupStatus(db)).total).toBe(0);
    expect(JSON.parse(await serialiseSetup(db)).decisions).toEqual([]);
  }, 60_000);
});

describe("decisions the app was closed before", () => {
  it("are said to be ready, and applied when asked", async () => {
    const disk = new Disk();
    const text = await serialiseSetup(await original(disk));
    disk.folder.set("/statements/banks/canara-1.csv", FIRST);
    const { db } = await testDb();
    await loadSetup(db, parseSetup(text));
    // the files go in, and the app is closed before it comes to the decisions they let through
    const release = deferReplays(db);
    const plan = await planFolder(db, disk.entries(), { read: disk.from(disk.folder), passwords: new RunPasswords(async () => null) });
    expect(await runFolderPlan(db, plan.lines, { read: disk.from(disk.folder) })).toMatchObject({ done: 2, failed: [] });
    release();
    expect(await setupStatus(db)).toMatchObject({ ready: 1, waiting: 1, waitingFor: [] });
    await applyReady(db);
    expect(await setupStatus(db)).toMatchObject({ ready: 0, waiting: 0, failed: [] });
    expect((await repo.allTransactions(db)).filter((x) => x.narration === "cash by hand")).toHaveLength(1);
  }, 60_000);
});

describe("the copies kept twice after a rebuild", () => {
  it("are the older ones of a file kept again; one no import has is never spare", () => {
    const files = ["2026-11-01/aaaaaaaaaaaa-one.csv", "2026-12-29/aaaaaaaaaaaa-one.csv", "2026-11-01/bbbbbbbbbbbb-two.csv", "2026-12-29/cccccccccccc-one.csv"];
    const stored = ["/app/imports/2026-12-29/aaaaaaaaaaaa-one.csv", "/app/imports/2026-12-29/cccccccccccc-one.csv"];
    expect(spareCopies(files, stored)).toEqual(["2026-11-01/aaaaaaaaaaaa-one.csv"]);
    // rebuilt on the day it was imported: the one copy is the import's own
    expect(spareCopies(["2026-12-29/aaaaaaaaaaaa-one.csv"], stored)).toEqual([]);
  });
});
