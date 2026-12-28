// A rebuild cut at each of its writes in turn, the app opened (maintenance), then carried on.
import { describe, expect, it } from "vitest";
import { createDb, type Db } from "@/core/db/drizzle";
import type { Executor } from "@/core/db/executor";
import { testDb } from "@/core/db/testing";
import { perform, setupStatus } from "@/core/decisions";
import { settleCutShort } from "@/core/decisions/journal";
import { planFolder, runFolderPlan, RunPasswords, type FolderEntry } from "@/core/importers/folder";
import type { StatementFileInput } from "@/core/importers/statementImport";
import { runMaintenance } from "@/core/maintenance";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildSnapshot, diffSnapshots } from "@/core/snapshot";
import { listTransferLinks } from "@/core/transfers";
import { carryOnRebuild, rebuildFromStatements, type RebuildIo, type RunStep } from "./fromStatements";
import { unfinishedRebuild } from "./unfinished";

function closingAt(exec: Executor, n: number) {
  let left = n;
  let made = 0;
  let close!: () => void;
  const closed = new Promise<void>((r) => (close = r));
  const never = new Promise<never>(() => undefined);
  const gone = () => (close(), never);
  const write = <T>(run: () => Promise<T>): Promise<T> => {
    if (left <= 0) return gone();
    left -= 1;
    made += 1;
    return run();
  };
  const reads = (sql: string) => /^\s*(select|with|pragma)/i.test(sql);
  const db = createDb({
    query: (sql, params) => (left <= 0 ? gone() : reads(sql) ? exec.query(sql, params) : write(() => exec.query(sql, params))),
    execute: (sql, params) => write(() => exec.execute(sql, params)),
    batch: (st) => write(() => exec.batch(st)),
  });
  return { db, closed, writes: () => made };
}

const enc = (l: string[]) => new TextEncoder().encode(l.join("\n") + "\n");
const HDFC = enc(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", "01/01/26,SALARY SAMPLE EMPLOYER,,50000.00,50000.00", "10/02/26,NEFT TO CANARA BANK SELF ACCOUNT,4000.00,,46000.00"]);
const CANARA = enc(["Txn Date,Value Date,Cheque No.,Description,Branch Code,Debit,Credit,Balance", '02-01-2026,02-01-2026,,INTEREST,1234,,"1,000.00","1,000.00"', '10-02-2026,10-02-2026,,NEFT FROM HDFC BANK SELF ACCOUNT,1234,,"4,000.00","5,000.00"']);
const AS_OF = "2026-06-30";

class Disk {
  folder = new Map<string, Uint8Array>([["/s/hdfc/jan.csv", HDFC], ["/s/canara/jan.csv", CANARA]]);
  kept = new Map<string, Uint8Array>();
  setup = "";
  entries = (): FolderEntry[] => [...this.folder.keys()].map((p) => ({ path: p, relPath: p.slice(3) }));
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
    results: { path: "/s/results.json", asOf: AS_OF },
    saveSetup: async (text) => ((this.setup = text), "/s/setup.json"),
    readSetup: async () => this.setup,
    backup: async () => "/s/backup.zip",
    wipe: (note) => repo.resetAllData(db, { note }),
    archive: this.archive,
  });
}
const whole: RunStep = async (_id, fn) => (await fn(() => undefined)).value;

async function original(disk: Disk) {
  const { db, exec, close } = await testDb();
  const io = { read: disk.from(disk.folder), passwords: new RunPasswords(async () => null) };
  await runFolderPlan(db, (await planFolder(db, disk.entries(), io)).lines, { ...io, archive: disk.archive });
  const accounts = await repo.listAccounts(db);
  const links = await listTransferLinks(db);
  expect(accounts).toHaveLength(2);
  expect(links).toHaveLength(1); // the app's own steps link the pair
  await perform(db, "transfer.unlink", { linkId: links[0]!.link.id });
  const hand = { accountId: accounts[0]!.id, instrumentId: null, type: "WITHDRAWAL" as const, tradeDate: "2026-03-10", quantity: null, price: null, amount: D(300), fees: ZERO, taxes: ZERO, currency: "INR", narration: "cash by hand" };
  const row = await perform(db, "txn.create", hand);
  await perform(db, "txn.update", { id: row.id, patch: { ...hand, amount: D(450) } });
  const goal = await perform(db, "goal.create", { name: "House", targetAmount: D(500000), targetDate: "2030-03-31", expectedReturnPct: D(8) });
  await perform(db, "goal.update", { id: goal.id, patch: { name: "Home", targetAmount: D(600000), targetDate: "2030-03-31", expectedReturnPct: D(8) } });
  return { db, exec, close };
}

/** What the user sees of the ledger. */
const says = async (db: Db) => ({
  rows: (await repo.allTransactions(db)).map((x) => `${x.tradeDate} ${x.type} ${x.amount.toFixed(2)} ${x.narration ?? ""}`).sort(),
  links: (await listTransferLinks(db)).length,
  goals: (await repo.listGoals(db)).map((g) => `${g.name} ${g.targetAmount.toFixed(0)}`),
  accounts: (await repo.listAccounts(db)).length,
});

describe("a rebuild cut at a write, the app opened, then carried on", () => {
  it("gives what was there before, wherever it was cut", async () => {
    const first = new Disk();
    const o = await original(first);
    const expected = await says(o.db);
    const counted = closingAt(o.exec, Number.MAX_SAFE_INTEGER);
    await rebuildFromStatements(counted.db, first.io(counted.db), whole);
    expect(await says(o.db)).toEqual(expected);
    const total = counted.writes();
    o.close();
    const wrong: string[] = [];
    let carried = 0;
    for (let n = 1; n < total; n++) {
      const disk = new Disk();
      const { db: before, exec, close } = await original(disk);
      const snap = await buildSnapshot(before, AS_OF);
      const dying = closingAt(exec, n);
      await Promise.race([dying.closed, rebuildFromStatements(dying.db, disk.io(dying.db), whole)]);
      const db = createDb(exec);
      await runMaintenance(db);
      // the user answers truthfully what the app asks
      const asked: string[] = [];
      const ask = async () => {
        for (const c of (await setupStatus(db)).cutShort) {
          const kind = (await repo.listDecisions(db)).find((d) => d.seq === c.seq)!.kind;
          const goals = await repo.listGoals(db);
          const row = (await repo.allTransactions(db)).find((x) => x.narration === "cash by hand");
          const there = { "txn.create": row !== undefined, "txn.update": row?.amount.eq(450) === true, "transfer.unlink": (await listTransferLinks(db)).length === 0, "goal.create": goals.length > 0, "goal.update": goals[0]?.name === "Home" }[kind as "txn.create"];
          expect(there, kind).toBeDefined();
          asked.push(`${kind}:${there}`);
          await settleCutShort(db, c.seq, there);
        }
      };
      await ask();
      const note = await unfinishedRebuild(db);
      if (note) {
        carried += 1;
        const r = await carryOnRebuild(db, note, disk.io(db), whole).catch((e: Error) => e);
        await ask();
        if (r instanceof Error) wrong.push(`${n} (${note.stage}): ${r.message}`);
      }
      const st = await setupStatus(db);
      const now = await says(db);
      const diff = diffSnapshots(snap, await buildSnapshot(db, AS_OF));
      if (JSON.stringify(now) !== JSON.stringify(expected) || diff.length || st.failed.length || st.waiting) wrong.push(`${n}/${total} (${note?.stage}): ${JSON.stringify({ rows: now.rows.length === expected.rows.length ? now.rows.filter((r) => !expected.rows.includes(r)) : now.rows, links: now.links, goals: now.goals, failed: st.failed, waiting: st.waiting, diff: diff.length, asked })}`);
      close();
    }
    expect(carried).toBeGreaterThan(0);
    expect(wrong).toEqual([]);
  }, 600_000);
});
