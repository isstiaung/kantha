// An account deleted by hand, and an import whose rows hold up rows in other accounts, cut off by the app closing at any write:
// the next open ends where the uncut delete does, with nothing to ask. Synthetic data only.
import { describe, expect, it } from "vitest";
import { createDb, type Db } from "@/core/db/drizzle";
import type { Executor } from "@/core/db/executor";
import { closingAt, testDb } from "@/core/db/testing";
import { perform, setupStatus } from "@/core/decisions";
import { createFixedIncomeHolding } from "@/core/fixedincome/book";
import { runMaintenance } from "@/core/maintenance";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { mirrorTransfer } from "@/core/transfers";
import { DELETING_ACCOUNT_KEY } from "./deleteAccount";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";
import { unfinishedImports } from "./unfinished";

const bank = (rows: string[]) => new TextEncoder().encode(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows].join("\n"));
const FILES: Record<string, Uint8Array> = {
  "hdfc/2024-01.csv": bank(["01/01/24,SALARY,,500.00,1500.00", "15/01/24,SENT ACROSS,100.00,,1400.00"]),
  "hdfc/2024-02.csv": bank(["01/02/24,FD MATURITY PROCEEDS,,1070.00,2470.00", "05/02/24,SHOP,100.00,,2370.00"]),
};

/** Savings, read from two statements; its rows hold up a transfer into a closed account and the payout of a deposit. */
async function start(): Promise<{ db: Db; exec: Executor; close: () => void; savings: string }> {
  const { db, exec, close } = await testDb();
  const account = (name: string, more: Partial<Parameters<typeof repo.createAccount>[1]> = {}) => repo.createAccount(db, { institution: "HDFC Bank", name, type: "bank", currency: "INR", country: "IN", ...more });
  const savings = await account("Savings", { identifiers: { last4: "1111" } });
  // goes by the same name: never deleted in its place
  const twin = await account("Savings", { identifiers: { last4: "2222" } });
  const second = await account("Second");
  const deposits = await account("Deposits", { type: "fd_platform" });
  const io = { read: async (p: string) => FILES[p]!, passwords: new RunPasswords(async () => null) };
  await runFolderPlan(db, (await planFolder(db, Object.keys(FILES).map((path) => ({ path, relPath: path })), io)).lines, io);
  const own = (await repo.listTransactions(db, { accountId: savings.id }, { limit: 100, offset: 0 })).rows;
  const row = (narration: string) => own.find((t) => t.narration?.includes(narration))!;
  for (const id of [twin.id, second.id]) await perform(db, "txn.create", { accountId: id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-02", quantity: null, price: null, amount: D(40), fees: D(0), taxes: D(0), currency: "INR", narration: "CASH" });
  await mirrorTransfer(db, row("SENT ACROSS").id, second.id, { madeBy: "you" });
  await perform(db, "account.update", { id: second.id, patch: { status: "closed", closedAt: "2024-03-31" } });
  const fd = await createFixedIncomeHolding(db, { accountId: deposits.id, name: "FD 1", booking: "opening_balance", terms: { kind: "fd", principal: D(1000), rate: D(7), startDate: "2023-02-01", maturityDate: "2024-02-01", compounding: "yearly", payout: "cumulative", issuer: "HDFC Bank", unit: "deposit" } });
  await perform(db, "fixedIncome.paidOut", { instrumentId: fd.instrument.id, accountId: deposits.id, creditId: row("FD MATURITY").id });
  return { db, exec, close, savings: savings.id };
}

async function ledger(db: Db) {
  const accounts = await repo.listAccounts(db);
  const name = (id: string) => { const a = accounts.find((x) => x.id === id)!; return `${a.name} ${(a.identifiers as Record<string, string> | null)?.last4 ?? ""}`; };
  const all = await repo.allTransactions(db);
  return {
    accounts: accounts.map((a) => `${name(a.id)} ${a.status}`).sort(),
    rows: all.map((t) => `${name(t.accountId)} ${t.tradeDate} ${t.type} ${t.amount.toFixed(2)} ${t.narration ?? ""}`).sort(),
    links: (await repo.listTransferLinksForTransactions(db, all.map((t) => t.id))).length,
    balances: (await repo.allCheckpoints(db)).map((c) => `${c.date} ${c.kind} ${c.value?.toFixed(2)}`).sort(),
    prices: (await repo.allPrices(db)).map((p) => `${p.date} ${p.price.toFixed()}`).sort(),
    files: (await repo.listImportBatches(db)).map((b) => b.filename).sort(),
  };
}

/** Cuts `work` at each write, and holds what the next open leaves against the uncut work. */
async function everyCut(work: (db: Db, savings: string) => Promise<unknown>) {
  const untouched = await start();
  await runMaintenance(untouched.db);
  const before = await ledger(untouched.db);
  const decisions = (await setupStatus(untouched.db)).total;
  const counted = closingAt(untouched.exec, Number.MAX_SAFE_INTEGER);
  await work(counted.db, untouched.savings);
  await runMaintenance(untouched.db);
  const whole = await ledger(untouched.db);
  const total = counted.writes();
  untouched.close();
  for (let n = 1; n < total; n++) {
    const s = await start();
    await runMaintenance(s.db);
    const dying = closingAt(s.exec, n);
    await Promise.race([dying.closed, work(dying.db, s.savings)]);
    const db = createDb(s.exec);
    await runMaintenance(db);
    const at = `cut at write ${n} of ${total}`;
    const status = await setupStatus(db);
    expect((await repo.getSetting<Record<string, string>>(db, "maintenance.failed")) ?? {}, at).toEqual({});
    expect({ cutShort: status.cutShort, failed: status.failed, ready: status.ready }, at).toEqual({ cutShort: [], failed: [], ready: 0 });
    // cut before the decision itself was written down, nothing was begun
    expect(await ledger(db), at).toEqual(status.total === decisions ? before : whole);
    expect(await repo.getSetting(db, DELETING_ACCOUNT_KEY), at).toBeUndefined();
    expect((await unfinishedImports(db)).removing, at).toEqual([]);
    s.close();
  }
  return { before, whole, total };
}

describe("an account deleted by hand, cut off by the app closing", () => {
  it("ends on the next open as the uncut delete does, with nothing to ask", async () => {
    const { before, whole } = await everyCut((db, id) => perform(db, "account.delete", { id }));
    expect(before.accounts).toHaveLength(4);
    // what stood on its rows elsewhere was there to go
    expect(before.rows.filter((r) => /^Second .*(DEPOSIT 100|TRANSFER|SENT)/.test(r) || r.includes("MATURITY")).length).toBeGreaterThan(1);
    expect(whole.accounts).toEqual(["Deposits  active", "Savings 2222 active", "Second  closed"]);
    expect(whole.rows.some((r) => r.includes("MATURITY"))).toBe(false);
  }, 120_000);
});

describe("an import whose rows hold up rows in other accounts, deleted by hand and cut off", () => {
  it("leaves those accounts as the uncut delete does", async () => {
    const { whole } = await everyCut(async (db) => perform(db, "import.delete", { batchId: (await repo.listImportBatches(db)).find((b) => b.filename === "2024-01.csv")!.id }));
    expect(whole.files).toEqual(["2024-02.csv"]);
  }, 120_000);
});
