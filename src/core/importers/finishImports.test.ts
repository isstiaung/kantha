// An import cut off by the app closing is undone or finished on the next open, whichever write it was cut at. The app closing is
// a database that answers nothing more from a chosen write on: no compensation runs, as after a force quit. Synthetic data.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb, type Db } from "@/core/db/drizzle";
import { importBatches } from "@/core/db/schema";
import { closingAt, testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { mirrorTransfer } from "@/core/transfers";
import { runMaintenance } from "@/core/maintenance";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";
import { finishImports } from "./finishImports";
import { leftOut, unfinishedImports } from "./unfinished";

const NOTHING = { writing: null, removing: [], rebuilding: [], due: [] };
const bank = (rows: string[]) => new TextEncoder().encode(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows].join("\n"));
const FILES: Record<string, Uint8Array> = {
  "hdfc/2024-02.csv": bank(["01/02/24,SALARY,,500.00,1900.00", "05/02/24,SHOP,100.00,,1800.00"]),
  "hdfc/2024-01.csv": bank(["01/01/24,SALARY,,500.00,1500.00", "15/01/24,SHOP,100.00,,1400.00"]),
};
const io = { read: async (p: string) => FILES[p]!, passwords: new RunPasswords(async () => null) };
const plan = (db: Db) => planFolder(db, Object.keys(FILES).map((path) => ({ path, relPath: path })), io);

/** The ledger by what it says, whatever ids and times its rows have. */
async function ledger(db: Db) {
  const rows = (await repo.allTransactions(db)).map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)} ${t.narration ?? ""} ${(t.raw as Record<string, unknown> | null)?.mirrorOf ? "other side" : ""} ${t.flowClass ?? ""}`).sort();
  const links = (await repo.listTransferLinksForTransactions(db, (await repo.allTransactions(db)).map((t) => t.id))).length;
  const balances = (await repo.allCheckpoints(db)).map((c) => `${c.date} ${c.kind} ${c.value?.toFixed(2)}`).sort();
  return { rows, links, balances, files: (await repo.listImportBatches(db)).map((b) => b.filename).sort() };
}

/** Before the import: a savings account with an other side the app created in it, for money sent from another bank. */
async function start() {
  const { db, exec, close } = await testDb();
  const savings = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
  const other = await repo.createAccount(db, { institution: "Sample Bank", name: "Second", type: "bank", currency: "INR", country: "IN" });
  const leg = await repo.createTransaction(db, { accountId: other.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-01-01", quantity: null, price: null, amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR", narration: "TO OWN ACCOUNT" });
  await mirrorTransfer(db, leg.id, savings.id, { madeBy: "app" });
  return { db, exec, close };
}

describe("an import cut off by the app closing", () => {
  it("is undone or finished on the next open, at whichever write it was cut, and importing the rest gives what an uncut import gives", async () => {
    const whole = await start();
    const counted = closingAt(whole.exec, Number.MAX_SAFE_INTEGER);
    const empty = await ledger(whole.db);
    await runFolderPlan(counted.db, (await plan(counted.db)).lines, io);
    expect((await unfinishedImports(whole.db)).due).toEqual([]);
    const expected = await ledger(whole.db);
    expect(expected.files).toEqual(["2024-01.csv", "2024-02.csv"]);
    const total = counted.writes();
    whole.close();
    let undone = 0;
    let finished = 0;
    for (let n = 0; n < total; n++) {
      const { exec, close } = await start();
      const dying = closingAt(exec, n);
      await Promise.race([dying.closed, plan(dying.db).then((p) => runFolderPlan(dying.db, p.lines, io))]);
      // the app opens again
      const db = createDb(exec);
      await finishImports(db);
      expect(await unfinishedImports(db), `cut at write ${n}`).toEqual(NOTHING);
      const now = await ledger(db);
      if (now.files.length === 0) {
        undone += 1;
        expect(now, `cut at write ${n}`).toEqual(empty);
      }
      if (now.files.length === 2) finished += 1;
      // a file is offered again exactly when it is not in, and never read as imported while half in
      const again = await plan(db);
      expect(again.lines.filter((l) => l.status === "imported").map((l) => l.file.filename).sort(), `cut at write ${n}`).toEqual(now.files);
      expect(again.lines.filter((l) => l.status === "new")).toHaveLength(2 - now.files.length);
      await runFolderPlan(db, again.lines, io);
      expect(await ledger(db), `cut at write ${n}`).toEqual(expected);
      close();
    }
    expect(undone).toBeGreaterThan(0);
    expect(finished).toBeGreaterThan(0);
  }, 120_000);

  it("is put right when the app opens, before any other task, and an open with nothing cut off changes nothing", async () => {
    const { db, exec, close } = await start();
    const empty = await ledger(db);
    const dying = closingAt(exec, 3);
    await Promise.race([dying.closed, plan(dying.db).then((p) => runFolderPlan(dying.db, p.lines, io))]);
    expect((await repo.listImportBatches(createDb(exec))).length).toBe(1);
    const opened = createDb(exec);
    await runMaintenance(opened);
    expect(await ledger(opened)).toEqual(empty);
    await runMaintenance(opened);
    expect(await ledger(opened)).toEqual(empty);
    close();
  }, 60_000);

  it("a broker's report replacing an earlier import of it is never left half taken out, nor its holdings half rebuilt", async () => {
    const path = "zerodha/taxpnl_like.xlsx";
    const bytes = new Uint8Array(readFileSync(join(process.cwd(), "fixtures", path)));
    const reads = { read: async () => bytes, passwords: new RunPasswords(async () => null) };
    const importIt = async (db: Db) => runFolderPlan(db, (await planFolder(db, [{ path, relPath: path }], reads)).lines, reads);
    // imported once by a version of the app that kept less of it: the plan offers it again, replacing that import
    const imported = async () => {
      const { db, exec, close } = await testDb();
      await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
      await importIt(db);
      const old = (await repo.listImportBatches(db)).find((b) => b.filename === "taxpnl_like.xlsx")!;
      await db.update(importBatches).set({ params: { ...old.params, features: [] } }).where(eq(importBatches.id, old.id));
      return { db, exec, close, old: old.id };
    };
    const whole = await imported();
    const counted = closingAt(whole.exec, Number.MAX_SAFE_INTEGER);
    expect((await importIt(counted.db)).done).toBe(1);
    const expected = await ledger(whole.db);
    expect(expected.files.length).toBe(2); // the report, and the holdings worked out from it
    const total = counted.writes();
    whole.close();
    let named = 0;
    // every seventh write: each kind of write the import makes is met several times over
    for (let n = 0; n < total; n += 7) {
      const { exec, close } = await imported();
      const dying = closingAt(exec, n);
      await Promise.race([dying.closed, importIt(dying.db)]);
      const db = createDb(exec);
      await finishImports(db);
      const { removing, ...rest } = await unfinishedImports(db);
      expect({ ...rest, removing: [] }, `cut at write ${n}`).toEqual(NOTHING);
      // the import that was there is there, or the one replacing it is, or the app says which file to import again
      const isIn = (await repo.listImportBatches(db)).some((b) => b.filename === "taxpnl_like.xlsx");
      expect(removing.map((r) => [r.out, r.filename, r.replacedBy?.filename]), `cut at write ${n}`).toEqual(isIn ? [] : [[true, "taxpnl_like.xlsx", "taxpnl_like.xlsx"]]);
      expect((await leftOut(db)).length).toBe(isIn ? 0 : 1);
      if (!isIn) named += 1;
      await importIt(db);
      expect(await ledger(db), `cut at write ${n}`).toEqual(expected);
      expect(await unfinishedImports(db), `cut at write ${n}`).toEqual(NOTHING);
      close();
    }
    expect(named).toBeGreaterThan(0);
  }, 120_000);

  it("steps that failed twice in a run are run on the next open", async () => {
    const { db, close } = await start();
    await runFolderPlan(db, (await plan(db)).lines, io);
    const account = (await repo.listAccounts(db)).find((a) => a.name === "Savings")!;
    await repo.setSetting(db, "imports.unfinished", { writing: null, removing: [], due: [account.id, "an account deleted since"] });
    const before = await ledger(db);
    await finishImports(db);
    expect(await ledger(db)).toEqual(before);
    expect((await unfinishedImports(db)).due).toEqual([]);
    close();
  });
});
