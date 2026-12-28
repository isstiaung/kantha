// A rebuild gives the same ledger when the journal edits and deletes rows of linked transfers: the other side the app created
// follows its row at once, so the ledger a decision leaves is the one its replay leaves. Synthetic data only.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { setupStatus } from "@/core/decisions/journal";
import { planFolder, runFolderPlan, RunPasswords } from "@/core/importers/folder";
import { withLedgerLock } from "@/core/ledgerLock";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildSnapshot, diffSnapshots } from "@/core/snapshot";
import { listTransferLinks } from "@/core/transfers";

const AS_OF = "2026-06-30";
const LINES: [date: string, narration: string, debit: number, credit: number][] = [
  ["01-01-2026", "SALARY SAMPLE EMPLOYER", 0, 200000],
  ["05-01-2026", "NEFT TO ZERODHA BROKING ONE", 25000, 0],
  ["15-01-2026", "NEFT TO ZERODHA BROKING TWO", 10000, 0],
  ["25-01-2026", "NEFT TO ZERODHA BROKING THREE", 5000, 0],
  ["05-02-2026", "NEFT TO ZERODHA BROKING FOUR", 7000, 0],
  ["15-02-2026", "NEFT TO ZERODHA BROKING FIVE", 3000, 0],
  ["25-02-2026", "CHQ PAID SAMPLE SIX", 4000, 0],
  ["05-03-2026", "NEFT TO ZERODHA BROKING SEVEN", 6000, 0],
];
function statement(): Uint8Array {
  let balance = 0;
  const lines = LINES.map(([d, n, dr, cr]) => {
    balance += cr - dr;
    return `${d},${d},,${n},1234,${dr ? dr.toFixed(2) : ""},${cr ? cr.toFixed(2) : ""},${balance.toFixed(2)}`;
  });
  return new TextEncoder().encode(["Txn Date,Value Date,Cheque No.,Description,Branch Code,Debit,Credit,Balance", ...lines].join("\n") + "\n");
}

async function importFolder(db: Db) {
  const read = async () => statement();
  const plan = await planFolder(db, [{ path: "/statements/banks/canara-savings.csv", relPath: "banks/canara-savings.csv" }], { read, passwords: new RunPasswords(async () => null) });
  const run = await runFolderPlan(db, plan.lines, { read, archive: async (f) => `/app/imports/${f.filename}` });
  expect(run.failed).toEqual([]);
}

async function ledger(db: Db) {
  const accounts = new Map((await repo.listAccounts(db)).map((a) => [a.id, a.institution]));
  return (await repo.allTransactions(db)).map((t) => `${accounts.get(t.accountId)} ${t.tradeDate} ${t.type} ${t.amount.toFixed()} ${t.narration ?? ""} [${t.flowClass ?? ""}]`).sort();
}
const linkLines = async (db: Db) => (await listTransferLinks(db)).map((l) => `${l.out.tradeDate} ${l.out.amount.toFixed()} -> ${l.in.tradeDate} ${l.in.amount.toFixed()} ${l.link.confidence}`).sort();

describe("a journal that edits and deletes rows of linked transfers", () => {
  it("the created other side follows its row, and Start over gives the same ledger, links and net worth", async () => {
    const { db } = await testDb();
    const zerodha = await perform(db, "account.create", { institution: "Zerodha", name: "Equity", type: "broker", currency: "INR", country: "IN" });
    await importFolder(db);
    const row = async (word: string) => (await repo.allTransactions(db)).find((t) => t.accountId !== zerodha.id && t.narration?.endsWith(word))!;
    const there = async (word: string) => (await repo.allTransactions(db)).filter((t) => t.accountId === zerodha.id && t.narration?.endsWith(word)).map((t) => [t.tradeDate, t.amount.toFixed()]);
    expect(await there("ONE")).toEqual([["2026-01-05", "25000"]]);

    await perform(db, "txn.update", { id: (await row("ONE")).id, patch: { amount: D(24000) } });
    expect(await there("ONE")).toEqual([["2026-01-05", "24000"]]);
    await perform(db, "txn.update", { id: (await row("TWO")).id, patch: { tradeDate: "2026-01-16" } });
    expect(await there("TWO")).toEqual([["2026-01-16", "10000"]]);
    // no longer names the broker: nothing says the money went there
    await perform(db, "txn.update", { id: (await row("THREE")).id, patch: { narration: "POS SAMPLE SHOP" } });
    expect(await there("THREE")).toEqual([]);
    await perform(db, "txn.delete", { id: (await row("FOUR")).id });
    expect(await there("FOUR")).toEqual([]);
    // placed by hand, then corrected: it stays where it was placed
    await perform(db, "transfer.mirror", { legId: (await row("SIX")).id, toAccountId: zerodha.id });
    await perform(db, "txn.update", { id: (await row("SIX")).id, patch: { amount: D(4100) } });
    expect(await there("SIX")).toEqual([["2026-02-25", "4100"]]);
    // said to be spending: its other side goes
    await perform(db, "txn.update", { id: (await row("SEVEN")).id, patch: { flowClass: "outflow" } });
    expect(await there("SEVEN")).toEqual([]);
    expect((await row("SEVEN")).flowClass).toBe("outflow");

    const before = { ledger: await ledger(db), links: await linkLines(db), snapshot: await buildSnapshot(db, AS_OF) };
    expect(before.links).toHaveLength(4);
    const setup = await serialiseSetup(db);
    await repo.resetAllData(db);
    await withLedgerLock(db, () => loadSetup(db, parseSetup(setup)));
    await importFolder(db);
    const status = await setupStatus(db);
    expect({ waiting: status.waiting, failed: status.failed }).toEqual({ waiting: 0, failed: [] });
    expect(await ledger(db)).toEqual(before.ledger);
    expect(await linkLines(db)).toEqual(before.links);
    expect(diffSnapshots(before.snapshot, await buildSnapshot(db, AS_OF))).toEqual([]);
  }, 60_000);

  it("a deposit closed with \"It was paid out\" is closed again by the replay, with the same figures", async () => {
    const { db } = await testDb();
    const platform = await perform(db, "account.create", { institution: "Testfin", name: "Deposits", type: "fd_platform", currency: "INR", country: "IN" });
    await importFolder(db);
    const { instrument } = await perform(db, "fixedIncome.create", {
      accountId: platform.id,
      name: "Sample FD",
      terms: { kind: "fd", principal: D(190000), rate: D("7"), startDate: "2025-01-01", maturityDate: "2026-01-01", compounding: "quarterly", payout: "cumulative" },
      booking: "opening_balance",
      units: D(1),
    });
    const credit = (await repo.allTransactions(db)).find((t) => t.type === "DEPOSIT" && t.narration === "SALARY SAMPLE EMPLOYER")!;
    await perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: credit.id });
    const before = { ledger: await ledger(db), links: await linkLines(db), snapshot: await buildSnapshot(db, AS_OF) };
    expect(before.ledger.filter((l) => l.includes(" MATURITY "))).toHaveLength(1);
    const setup = await serialiseSetup(db);
    await repo.resetAllData(db);
    await withLedgerLock(db, () => loadSetup(db, parseSetup(setup)));
    await importFolder(db);
    const status = await setupStatus(db);
    expect({ waiting: status.waiting, failed: status.failed }).toEqual({ waiting: 0, failed: [] });
    expect(await ledger(db)).toEqual(before.ledger);
    expect(await linkLines(db)).toEqual(before.links);
    expect(diffSnapshots(before.snapshot, await buildSnapshot(db, AS_OF))).toEqual([]);
  }, 60_000);

  /** The ledger, links and net worth now, and again after Start over, the setup file and the same statement. */
  async function rebuilt(db: Db) {
    const says = async () => ({ ledger: await ledger(db), links: await linkLines(db) });
    const before = await says();
    const snapshot = await buildSnapshot(db, AS_OF);
    const setup = await serialiseSetup(db);
    await repo.resetAllData(db);
    await withLedgerLock(db, () => loadSetup(db, parseSetup(setup)));
    await importFolder(db);
    const status = await setupStatus(db);
    expect({ waiting: status.waiting, failed: status.failed }).toEqual({ waiting: 0, failed: [] });
    return { before, after: await says(), diff: diffSnapshots(snapshot, await buildSnapshot(db, AS_OF)) };
  }
  const broker = (db: Db) => perform(db, "account.create", { institution: "Zerodha", name: "Equity", type: "broker", currency: "INR", country: "IN" });

  it.each([["no row edited", false], ["an amount corrected after it closed", true]])("the account the app placed the money in has closed since, %s", async (_, edit) => {
    const { db } = await testDb();
    const zerodha = await broker(db);
    await importFolder(db);
    await perform(db, "account.update", { id: zerodha.id, patch: { status: "closed", closedAt: "2026-04-30" } });
    const one = (await repo.allTransactions(db)).find((t) => t.accountId !== zerodha.id && t.narration?.endsWith("ONE"))!;
    if (edit) await perform(db, "txn.update", { id: one.id, patch: { amount: D(24000) } });
    const r = await rebuilt(db);
    expect(r.before.links.filter((l) => l.startsWith("2026-01-05"))).toEqual([`2026-01-05 ${edit ? 24000 : 25000} -> 2026-01-05 ${edit ? 24000 : 25000} high`]);
    expect(r.after).toEqual(r.before);
    expect(r.diff).toEqual([]);
  }, 60_000);

  it("the type and the rate the user gave the created side stay when its row is corrected, and in the replay", async () => {
    const { db } = await testDb();
    await broker(db);
    await importFolder(db);
    // by name: Start over makes the account again
    const find = async (there: boolean) => {
      const at = (await repo.listAccounts(db)).find((x) => x.institution === "Zerodha")!.id;
      return (await repo.allTransactions(db)).find((t) => (t.accountId === at) === there && t.narration?.endsWith("ONE"))!;
    };
    await perform(db, "txn.update", { id: (await find(true)).id, patch: { type: "INTEREST", fxRateToInr: D("1.5") } });
    await perform(db, "txn.update", { id: (await find(false)).id, patch: { amount: D(24000) } });
    const shown = async () => { const t = await find(true); return [t.type, t.amount.toFixed(), t.fxRateToInr?.toFixed()]; };
    expect(await shown()).toEqual(["INTEREST", "24000", "1.5"]);
    const r = await rebuilt(db);
    expect(r.after).toEqual(r.before);
    expect(r.diff).toEqual([]);
    // and one deleted by hand is not made again
    await perform(db, "txn.delete", { id: (await find(true)).id });
    const gone = await rebuilt(db);
    expect(gone.before.links.some((l) => l.startsWith("2026-01-05"))).toBe(false);
    expect(gone.after).toEqual(gone.before);
  }, 60_000);

  it("the credit that paid out a deposit deleted by hand: the deposit is open again, and in the replay", async () => {
    const { db } = await testDb();
    const platform = await perform(db, "account.create", { institution: "Testfin", name: "Deposits", type: "fd_platform", currency: "INR", country: "IN" });
    await importFolder(db);
    const terms = { kind: "fd" as const, principal: D(190000), rate: D("7"), startDate: "2025-01-01", maturityDate: "2026-01-01", compounding: "quarterly" as const, payout: "cumulative" as const };
    const { instrument } = await perform(db, "fixedIncome.create", { accountId: platform.id, name: "Sample FD", terms, booking: "opening_balance", units: D(1) });
    const credit = (await repo.allTransactions(db)).find((t) => t.narration === "SALARY SAMPLE EMPLOYER")!;
    await perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: credit.id });
    await perform(db, "txn.delete", { id: credit.id });
    const r = await rebuilt(db);
    expect(r.before.ledger.filter((l) => l.startsWith("Testfin"))).toHaveLength(1);
    expect(r.after).toEqual(r.before);
    expect(r.diff).toEqual([]);
  }, 60_000);
});
