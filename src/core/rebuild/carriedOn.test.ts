// A rebuild carried on after the app was used, or a file left the folder, in between.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { planFolder, runFolderPlan, RunPasswords, type FolderEntry } from "@/core/importers/folder";
import type { StatementFileInput } from "@/core/importers/statementImport";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildSnapshot, diffSnapshots } from "@/core/snapshot";
import { carryOnRebuild, rebuildFromStatements, type RebuildIo, type RebuildStepId, type RunStep } from "./fromStatements";
import { unfinishedRebuild } from "./unfinished";

const HEAD = "Txn Date,Value Date,Cheque No.,Description,Branch Code,Debit,Credit,Balance";
const csv = (lines: [string, string, string, string, string][]) => new TextEncoder().encode([HEAD, ...lines.map(([d, n, dr, cr, b]) => `${d},${d},,${n},1234,${dr ? `"${dr}"` : ""},${cr ? `"${cr}"` : ""},"${b}"`)].join("\n") + "\n");
const FIRST = csv([["01-01-2026", "SALARY SAMPLE EMPLOYER", "", "10,000.00", "10,000.00"], ["15-01-2026", "POS SAMPLE SHOP", "2,000.00", "", "8,000.00"]]);
const SECOND = csv([["10-02-2026", "CHQ DEP SAMPLE FRIEND", "", "1,000.00", "9,000.00"], ["05-03-2026", "POS SAMPLE CAFE", "500.00", "", "8,500.00"]]);
const AS_OF = "2026-06-30";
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
const whole: RunStep = async (_id, fn) => (await fn(() => undefined)).value;
const closedBefore = (at: RebuildStepId): RunStep => async (id, fn) => {
  if (id === at) throw new Error("closed");
  return (await fn(() => undefined)).value;
};
const GOAL = { name: "House", targetAmount: D(500000), targetDate: "2030-03-31", expectedReturnPct: D(8) };

async function original(disk: Disk) {
  const t = await testDb();
  const plan = await planFolder(t.db, disk.entries(), { read: disk.from(disk.folder), passwords: new RunPasswords(async () => null) });
  await runFolderPlan(t.db, plan.lines, { read: disk.from(disk.folder), archive: disk.archive });
  const account = (await repo.listAccounts(t.db)).find((a) => a.institution === "Canara")!;
  await perform(t.db, "txn.create", { accountId: account.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2026-06-10", quantity: null, price: null, amount: D(300), fees: D(0), taxes: D(0), currency: "INR", narration: "cash by hand" });
  await perform(t.db, "goal.create", GOAL);
  return t;
}

describe("a rebuild carried on", () => {
  it("control: run whole, it gives what was there", async () => {
    const disk = new Disk();
    const { db } = await original(disk);
    const before = await buildSnapshot(db, AS_OF);
    await rebuildFromStatements(db, disk.io(db), whole);
    expect(diffSnapshots(before, await buildSnapshot(db, AS_OF))).toEqual([]);
  }, 60_000);

  it("one decision made in between does not lose the whole saved decisions file", async () => {
    const disk = new Disk();
    const { db } = await original(disk);
    await expect(rebuildFromStatements(db, disk.io(db), closedBefore("load"))).rejects.toThrow("closed");
    // the app is opened again and one setting is changed before "Carry on"
    await perform(db, "settings.save", { staleDays: 9 });
    const r = await carryOnRebuild(db, (await unfinishedRebuild(db))!, disk.io(db), whole).catch((e: Error) => e);
    // either loaded, or refused loudly; never "done" with every saved decision gone
    if (!(r instanceof Error)) expect((await repo.listGoals(db)).map((g) => g.name)).toEqual(["House"]);
  }, 60_000);

  it("a statement taken out of the folder since the start is read from its kept copy, or named", async () => {
    const disk = new Disk();
    const { db } = await original(disk);
    await expect(rebuildFromStatements(db, disk.io(db), closedBefore("import"))).rejects.toThrow("closed");
    disk.folder.delete("/statements/banks/canara-1.csv"); // its kept copy is still on the disk
    expect(disk.kept.size).toBe(2);
    const r = await carryOnRebuild(db, (await unfinishedRebuild(db))!, disk.io(db), whole);
    const back = (await repo.allTransactions(db)).some((x) => x.narration?.includes("POS SAMPLE SHOP"));
    expect(back || r.missing.some((m) => m.filename === "canara-1.csv")).toBe(true);
  }, 60_000);
});
