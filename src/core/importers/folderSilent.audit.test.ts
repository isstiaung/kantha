// Audit: the Import page shows the rows a reader could not read (the mapping's errors, a parser's warnings) and
// checks a statement against its own running balance before anything is committed ("Nothing is committed
// silently"). The folder import, the path a rebuild takes, shows neither: the plan says "N new rows", the run says "Imported",
// and the rows left out surface only as a balance that does not reconcile. Synthetic data.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";

const enc = (lines: string[]) => new TextEncoder().encode(lines.join("\n"));

/** Everything the folder import tells the user about its files: each line's status detail and warnings, and what the run says. */
async function said(db: Db, files: Record<string, Uint8Array>): Promise<string> {
  const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null) };
  const plan = await planFolder(db, Object.keys(files).map((p) => ({ path: p, relPath: p })), io);
  const texts = plan.lines.flatMap((l) => [l.detail, ...(l.warnings ?? [])]);
  const result = await runFolderPlan(db, plan.lines, { read: io.read, onLine: (_id, _state, text) => void texts.push(text) });
  texts.push(...result.after, ...result.failed.map((f) => f.message));
  return texts.join("\n");
}
const NOT_READ = /could not|cannot|can't|not read|unread|unparsable|unrecognised|skipped|left out|does not add up|error/i;

describe("audit: the folder import and rows a reader leaves out", () => {
  it("a bank statement row whose amount cannot be read is named, in the plan or by the run", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    // the second row's amount is not a figure (a cell the table reader split badly, a letter O for a zero)
    const text = await said(db, {
      "hdfc/2024-01.csv": enc(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", "01/01/24,SALARY,,5000.00,5000.00", "05/01/24,RENT PAID,2O00.00,,3000.00", "09/01/24,SHOP,100.00,,2900.00"]),
    });
    // a file with a line its reader could not read is not imported by the folder at all; it waits
    // for import by hand, with the line named (it was: imported with the line dropped, 5000 − 100 = 4900 against a close of 2900)
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === a.id && t.type !== "OPENING_BALANCE").length).toBe(0);
    expect(text).toMatch(NOT_READ);
    close();
  }, 60_000);

  it("a funds-statement line the reader does not recognise and leaves out is named, in the plan or by the run", async () => {
    const { db, close } = await testDb();
    await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const text = await said(db, {
      "zerodha/ledger.csv": enc([
        "Client ID,XX0000",
        "Ledger for Equity from 2026-04-01 to 2026-11-30",
        "Particulars,Posting Date,Cost Center,Voucher Type,Debit,Credit,Net Balance",
        "Opening Balance,,,,,,0.0000",
        "Funds added using UPI,2026-05-04,NSE-EQ,Bank Receipts,0,1000,1000",
        "Journal entry JV0001 adjusted,2026-06-01,NSE-EQ,Journal Entry,250,0,750",
        "Closing Balance,,,,,,750",
      ]),
    });
    expect(text).toMatch(NOT_READ);
    close();
  }, 60_000);
});
