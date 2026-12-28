// Audit of the import pipeline: the same files must give the same ledger whatever the order or the number of
// runs they arrive in, and reading a folder a second time must find nothing to do. Synthetic
// data only.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";

const enc = (lines: string[]) => new TextEncoder().encode(lines.join("\n"));

async function importFolder(db: Db, files: Record<string, Uint8Array>) {
  const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null) };
  const entries = Object.keys(files).map((p) => ({ path: p, relPath: p }));
  const plan = await planFolder(db, entries, io);
  const result = await runFolderPlan(db, plan.lines, { read: io.read });
  return { plan, result };
}
const statuses = async (db: Db, files: Record<string, Uint8Array>) => {
  const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null) };
  const plan = await planFolder(db, Object.keys(files).map((p) => ({ path: p, relPath: p })), io);
  return Object.fromEntries(plan.lines.map((l) => [l.file.filename, l.status]));
};
const ledgerOf = async (db: Db, accountId: string) =>
  (await repo.allTransactions(db))
    .filter((t) => t.accountId === accountId)
    .map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)}`)
    .sort();

describe("audit: two downloads of one printed period, both kept in the folder", () => {
  // a funds statement for the year, downloaded in October and again in December: both print the year, the later one has more rows
  const ledger = (rows: string[], closing: string) =>
    enc(["Client ID,XX0000", "Ledger for Equity from 2026-04-01 to 2027-03-31", "Particulars,Posting Date,Cost Center,Voucher Type,Debit,Credit,Net Balance", "Opening Balance,,,,,,0.0000", ...rows, `Closing Balance,,,,,,${closing}`]);
  const may = "Funds added using UPI,2026-05-04,NSE-EQ,Bank Receipts,0,1000,1000";
  const dec = "Funds added using UPI,2026-12-15,NSE-EQ,Bank Receipts,0,500,1500";
  const files = { "zerodha/a-ledger-december.csv": ledger([may, dec], "1500"), "zerodha/b-ledger-october.csv": ledger([may], "1000") };

  it("the longer download's rows are on the ledger after the run, and a second reading has nothing to import", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const first = await importFolder(db, files);
    expect(first.result.failed).toEqual([]);
    // the December deposit is in one of the two files of the folder just imported
    expect(await ledgerOf(db, broker.id)).toEqual(["2026-05-04 DEPOSIT 1000.00", "2026-12-15 DEPOSIT 500.00"]);
    // and the folder read again is at rest: no file "New" (one replacing the other at every reading)
    expect(Object.values(await statuses(db, files))).not.toContain("new");
    close();
  }, 60_000);

  it("importing the folder twice leaves what importing it once left", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    await importFolder(db, files);
    const once = await ledgerOf(db, broker.id);
    await importFolder(db, files);
    expect(await ledgerOf(db, broker.id)).toEqual(once);
    close();
  }, 60_000);
});

describe("audit: two bank statements with a month missing between them", () => {
  const csv = (rows: string[]) => enc(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows]);
  // January closes at 1400; March opens at 1900: 500 arrived in a month no statement shows
  const jan = csv(["01/01/24,SALARY,,500.00,1500.00", "15/01/24,SHOP,100.00,,1400.00"]);
  const mar = csv(["01/03/24,CREDIT ONE,,100.00,2000.00", "20/03/24,CREDIT TWO,,50.00,2050.00"]);

  async function scenario(runs: Record<string, Uint8Array>[]) {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    for (const files of runs) expect((await importFolder(db, files)).result.failed).toEqual([]);
    const rows = await ledgerOf(db, a.id);
    close();
    return rows;
  }

  it("the ledger is the same whether the two arrive in one run, oldest first in two runs, or newest first in two runs", async () => {
    const both = { "hdfc/2024-01.csv": jan, "hdfc/2024-03.csv": mar };
    const together = await scenario([both]);
    const oldestFirst = await scenario([{ "hdfc/2024-01.csv": jan }, both]);
    const newestFirst = await scenario([{ "hdfc/2024-03.csv": mar }, both]);
    expect({ oldestFirst, newestFirst }).toEqual({ oldestFirst: together, newestFirst: together });
  }, 120_000);
});

describe("audit: one transaction printed in two overlapping statements", () => {
  const csv = (rows: string[]) => enc(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows]);

  it("the same date, amount and running balance is one row, though the second download words the narration with a space at a line break", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    const first = { "hdfc/first.csv": csv(["01/01/24,SALARY,,1000.00,1000.00", "05/01/24,UPI-SAMPLE STORES-STORE@BANK-REF000111,100.00,,900.00"]) };
    const second = { ...first, "hdfc/second.csv": csv(["05/01/24,UPI-SAMPLE STORES-STORE@BANK-REF 000111,100.00,,900.00", "09/01/24,ATM CASH,200.00,,700.00"]) };
    await importFolder(db, first);
    await importFolder(db, second);
    const spends = (await ledgerOf(db, a.id)).filter((r) => r.startsWith("2024-01-05"));
    expect(spends).toEqual(["2024-01-05 WITHDRAWAL 100.00"]);
    close();
  }, 60_000);
});
