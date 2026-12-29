// A decision applied by a replay (a setup loaded, a rebuild, the end of an import) is applied whole or not at all, as a click
// is: whichever write fails or the app closes at, nothing is there twice and nobody is asked. Invented names and amounts.
import { describe, expect, it } from "vitest";
import { createDb, type Db } from "@/core/db/drizzle";
import type { Executor } from "@/core/db/executor";
import { decisionUndo } from "@/core/db/schema";
import { closingAt, testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, replayWaiting, serialiseSetup, setupStatus, type SetupFile } from "@/core/decisions";
import type { FixedIncomeTerms } from "@/core/fixedincome/terms";
import { withLedgerLock } from "@/core/ledgerLock";
import { runMaintenance } from "@/core/maintenance";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";

const FD: FixedIncomeTerms = { kind: "fd", principal: D(100000), rate: D(7), startDate: "2025-01-01", maturityDate: "2025-04-01", payout: "cumulative", compounding: "quarterly", unit: "deposit" };
const BANK = { institution: "Testbank", name: "Savings", type: "bank", currency: "INR", country: "IN" } as const;

const there = async (db: Db) => ({
  accounts: (await repo.listAccounts(db)).map((a) => a.name),
  held: (await repo.listInstruments(db)).map((i) => i.name),
  rows: (await repo.allTransactions(db)).map((x) => `${x.tradeDate} ${x.type} ${x.amount.toFixed()} ${x.narration ?? ""}`).sort(),
  prices: (await repo.allPrices(db)).length,
});

async function savedSetup(): Promise<{ setup: SetupFile; wanted: Awaited<ReturnType<typeof there>> }> {
  const { db } = await testDb();
  const a = await perform(db, "account.create", BANK);
  await perform(db, "fixedIncome.create", { accountId: a.id, name: "Sample FD", booking: "buy", terms: FD });
  const row = await perform(db, "txn.create", { accountId: a.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2026-06-10", quantity: null, price: null, amount: D(300), fees: D(0), taxes: D(0), currency: "INR", narration: "cash by hand" });
  await perform(db, "txn.update", { id: row.id, patch: { amount: D(450) } });
  return { setup: parseSetup(await serialiseSetup(db)), wanted: await there(db) };
}

/** Every write from the `n`th on fails, `times` of them. */
function failing(exec: Executor, n: number, times: number): { db: Db; failed: () => boolean } {
  let made = 0;
  const write = <T>(run: () => Promise<T>): Promise<T> => {
    made += 1;
    return made >= n && made < n + times ? Promise.reject(new Error("disk full")) : run();
  };
  const db = createDb({
    query: (sql, params) => (/^\s*select/i.test(sql) ? exec.query(sql, params) : write(() => exec.query(sql, params))),
    execute: (sql, params) => write(() => exec.execute(sql, params)),
    batch: (statements) => write(() => exec.batch(statements)),
  });
  return { db, failed: () => made >= n };
}

describe("a setup loaded into an empty app", () => {
  it("one write fails: a decision that could not be applied left nothing, and made again it is there once", async () => {
    const { setup, wanted } = await savedSetup();
    let refused = 0;
    for (let n = 1; ; n++) {
      const { exec, db } = await testDb();
      const f = failing(exec, n, 1);
      await withLedgerLock(f.db, () => loadSetup(f.db, setup)).catch(() => undefined);
      if (!f.failed()) break;
      await withLedgerLock(db, () => replayWaiting(db));
      const fd = (await repo.listDecisions(db)).find((d) => d.kind === "fixedIncome.create");
      if (fd?.status !== "failed") continue;
      refused += 1;
      expect([n, (await there(db)).held, (await there(db)).prices]).toEqual([n, [], 0]);
      await perform(db, "fixedIncome.create", { accountId: (await repo.listAccounts(db))[0]!.id, name: "Sample FD", booking: "buy", terms: FD });
      expect([n, (await there(db)).held, (await there(db)).prices]).toEqual([n, wanted.held, wanted.prices]);
    }
    expect(refused).toBeGreaterThan(0);
  }, 60_000);

  it("the disk is full from some write on: the next open carries on from there, and all of it is there once", async () => {
    const { setup, wanted } = await savedSetup();
    let begun = 0;
    for (let n = 1; ; n++) {
      const { exec } = await testDb();
      const f = failing(exec, n, Infinity);
      await withLedgerLock(f.db, () => loadSetup(f.db, setup)).catch(() => undefined);
      if (!f.failed()) break;
      begun += await finished(exec, wanted, n);
    }
    expect(begun).toBeGreaterThan(5);
  }, 60_000);

  it("the app closed at any write: the same", async () => {
    const { setup, wanted } = await savedSetup();
    let begun = 0;
    for (let n = 1; ; n++) {
      const { exec } = await testDb();
      const dying = closingAt(exec, n);
      const ended = withLedgerLock(dying.db, () => loadSetup(dying.db, setup)).then(() => true);
      if (await Promise.race([dying.closed.then(() => false), ended])) break;
      begun += await finished(exec, wanted, n);
    }
    expect(begun).toBeGreaterThan(5);
  }, 60_000);
});

/** The app opened again, and what waits applied: 1 when the setup had gone in. */
async function finished(exec: Executor, wanted: Awaited<ReturnType<typeof there>>, n: number): Promise<number> {
  const db = createDb(exec);
  await runMaintenance(db);
  await withLedgerLock(db, () => replayWaiting(db));
  if ((await repo.countDecisions(db)) === 0) return 0;
  expect([n, await there(db)]).toEqual([n, wanted]);
  expect([n, await setupStatus(db), await db.select().from(decisionUndo)]).toMatchObject([n, { failed: [], waiting: 0, ready: 0, cutShort: [], applied: 4 }, []]);
  return 1;
}
