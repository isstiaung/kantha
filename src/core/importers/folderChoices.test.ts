// The folder import's questions to the user: a file with lines its reader could
// not read is imported by hand; a file read by a layout guessed from its columns waits for the user's account, and its
// reader can be changed; two accounts of one bank and a file naming neither: the user chooses once; each file's
// own day is recorded with its import. Synthetic data only.
import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { accountRefOf, perform } from "@/core/decisions";
import * as repo from "@/core/repo";
import { sha256HexBytes } from "./commit";
import { isUnreadNote, planFolder, runFolderPlan, RunPasswords } from "./folder";
import { readStatement, commitStatement } from "./statementImport";
import { findBuiltinPreset } from "./presets";

const enc = (lines: string[]) => new TextEncoder().encode(lines.join("\n"));
const hdfc = (rows: string[], number = "1111") => enc(["HDFC Bank Ltd.", `Account No: XXXXXXXX${number}`, "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows]);

async function plan(db: Db, files: Record<string, Uint8Array>, days: Record<string, string> = {}) {
  const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null), fileDay: async (p: string) => days[p] ?? null };
  return planFolder(db, Object.keys(files).map((p) => ({ path: p, relPath: p })), io);
}
async function importFolder(db: Db, files: Record<string, Uint8Array>, days: Record<string, string> = {}) {
  const p = await plan(db, files, days);
  const result = await runFolderPlan(db, p.lines, { read: async (x) => files[x]! });
  return { plan: p, result };
}
const ledgerOf = async (db: Db, accountId: string) =>
  (await repo.allTransactions(db))
    .filter((t) => t.accountId === accountId && t.type !== "OPENING_BALANCE")
    .map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)}`)
    .sort();

describe("a file with a line its reader could not read is imported by hand, not from the folder", () => {
  it("a bank statement row whose amount is not a figure: the line says import by hand and names the row; nothing goes in", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    const files = { "hdfc/2024-01.csv": hdfc(["01/01/24,SALARY,,5000.00,5000.00", "05/01/24,RENT PAID,2O00.00,,3000.00", "09/01/24,SHOP,100.00,,2900.00"]) };
    const { plan: p, result } = await importFolder(db, files);
    const [line] = p.lines;
    expect(line!.status).toBe("by_hand");
    expect(line!.detail).toMatch(/^import it by hand: \d+ rows? of it could not be read: Row \d+: /);
    expect(result.done).toBe(0);
    expect(await ledgerOf(db, a.id)).toEqual([]);
    close();
  }, 60_000);

  it("a running balance that does not add up is a line missing or misread: import by hand", async () => {
    const { db, close } = await testDb();
    await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    // 5000 in, then 100 out should leave 4900; the statement says 2900 (a 2000 line is missing)
    const files = { "hdfc/2024-01.csv": hdfc(["01/01/24,SALARY,,5000.00,5000.00", "09/01/24,SHOP,100.00,,2900.00"]) };
    const [line] = (await plan(db, files)).lines;
    expect(line!.status).toBe("by_hand");
    expect(line!.detail).toContain("9 Jan 2024 (SHOP): the running balance does not add up (the statement says ₹2,900, its rows give ₹4,900)");
    expect(line!.detail).toContain("running balance does not add up");
    close();
  }, 60_000);

  it("a funds-statement line the parser does not recognise: import by hand; imported on the Import page, it is then already imported", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const files = {
      "zerodha/ledger.csv": enc([
        "Client ID,XX0000",
        "Ledger for Equity from 2026-04-01 to 2026-11-30",
        "Particulars,Posting Date,Cost Center,Voucher Type,Debit,Credit,Net Balance",
        "Opening Balance,,,,,,0.0000",
        "Funds added using UPI,2026-05-04,NSE-EQ,Bank Receipts,0,1000,1000",
        "Journal entry JV0001 adjusted,2026-06-01,NSE-EQ,Journal Entry,250,0,750",
        "Closing Balance,,,,,,750",
      ]),
    };
    const { plan: p } = await importFolder(db, files);
    expect(p.lines[0]!.status).toBe("by_hand");
    expect(p.lines[0]!.detail).toContain("Journal entry JV0001 adjusted");
    expect(await ledgerOf(db, z.id)).toEqual([]);
    // the user imports it on the Import page, as it reads
    const reader = p.lines[0]!.file.reader!;
    await commitStatement(db, z, await readStatement({ filename: "ledger.csv", bytes: files["zerodha/ledger.csv"], sha256: p.lines[0]!.file.sha256 }, reader, z));
    expect((await plan(db, files)).lines.map((l) => l.status)).toEqual(["imported"]);
    close();
  }, 60_000);

  it("what counts as a line not read, among a reader's notes", () => {
    expect(isUnreadNote('Row 6: unrecognised narration: "Journal entry" (Dr 250 / Cr 0); skipped')).toBe(true);
    expect(isUnreadNote('Sample Fund: unrecognised line skipped: "xyz"')).toBe(true);
    expect(isUnreadNote("Page 3: table ended at \"Total\"; 2 transaction-like line(s) below it were dropped")).toBe(true);
    expect(isUnreadNote("A buy dated 2025-01-01 (INE000X07011) could not be read: 6 figures where the table has eight; skipped")).toBe(true);
    expect(isUnreadNote("Sample Fund: closing units 10 ≠ opening + transactions 9; some lines may be missing or misread")).toBe(true);
    // read, and deliberately not booked
    expect(isUnreadNote('Row 4: status "REJECTED"; skipped')).toBe(false);
    expect(isUnreadNote("2 schemes held in demat form left out: their units and trades are the demat account's")).toBe(false);
    expect(isUnreadNote("Row 9: pension-only row (500) kept in raw, not booked")).toBe(false);
    expect(isUnreadNote("An overnight fund investment of 1000.00 on 2026-03-30 comes back after this file ends: held at cost until the next file is in")).toBe(false);
  });
});

describe("a file read by a layout guessed from its column names alone", () => {
  // a wallet's export: Date, Description, Amount, Balance; only the guessed card layout's three columns match
  const wallet = enc(["Date,Description,Amount,Balance", "01/11/2026,SALARY,50000.00,50000.00", "03/11/2026,RENT,-20000.00,30000.00", "05/11/2026,GROCERIES,-1500.00,28500.00"]);
  const files = { "other/export.csv": wallet };

  it("keeps its guess and asks for the account: nothing goes in until the user says; their choice is a decision a Start over replays", async () => {
    const ledgers: string[][] = [];
    for (const replay of [false, true]) {
      const { db, close } = await testDb();
      const w = await repo.createAccount(db, { institution: "Sample Wallet", name: "Wallet", type: "bank", currency: "INR", country: "IN" });
      const sha = await sha256HexBytes(wallet);
      const part = (await plan(db, files)).lines[0]!.hintKey;
      if (!replay) {
        const first = await importFolder(db, files);
        const line = first.plan.lines[0]!;
        expect([line.status, line.target.kind, line.guess, line.file.reader?.id]).toEqual(["no_account", "none", "American Express statement CSV", "amex_card"]);
        expect(line.detail).toContain("guessed from its column names");
        expect(line.file.readerOptions?.map((o) => o.id)).toEqual(["amex_card"]);
        expect(await repo.listImportBatches(db)).toEqual([]);
      }
      await perform(db, "import.assign", { sha256: sha, filename: "export.csv", part, account: await accountRefOf(db, w.id) });
      const { plan: p } = await importFolder(db, files);
      expect([p.lines[0]!.status, p.lines[0]!.target.kind === "existing" ? p.lines[0]!.target.account.name : null]).toEqual(["new", "Wallet"]);
      ledgers.push(await ledgerOf(db, w.id));
      close();
    }
    expect(ledgers[0]!.length).toBe(3);
    expect(ledgers[1]).toEqual(ledgers[0]);
  }, 60_000);

  it("the user reads it another way, with a column mapping they saved: it goes in as that mapping reads it, into the mapping's account", async () => {
    const { db, close } = await testDb();
    const w = await repo.createAccount(db, { institution: "Sample Wallet", name: "Wallet", type: "bank", currency: "INR", country: "IN" });
    await repo.saveImportPreset(db, { name: "Wallet export", accountId: w.id, mapping: { version: 1, headerRow: 0, date: "Date", dateFormat: "DD/MM/YYYY", amount: { mode: "signed", column: "Amount", debitIsNegative: true }, balance: "Balance", narration: "Description", currency: "INR" } });
    const before = (await plan(db, files)).lines[0]!;
    expect(before.file.readerOptions?.map((o) => o.label)).toEqual(["American Express statement CSV", 'Saved mapping "Wallet export"']);
    await perform(db, "import.reader", { sha256: before.file.sha256, filename: "export.csv", reader: { kind: "saved", preset: { name: "Wallet export" } }, label: 'Saved mapping "Wallet export"' });
    const { plan: p } = await importFolder(db, files);
    expect([p.lines[0]!.file.reader?.kind, p.lines[0]!.file.readerChosen, p.lines[0]!.status, p.lines[0]!.guess]).toEqual(["saved", true, "new", undefined]);
    expect(await ledgerOf(db, w.id)).toEqual(["2026-11-01 DEPOSIT 50000.00", "2026-11-03 WITHDRAWAL 20000.00", "2026-11-05 WITHDRAWAL 1500.00"]);
    close();
  }, 60_000);

  it("a layout the app knows from a real export is not a guess: it goes in as before", () => {
    expect(findBuiltinPreset("hdfc_savings")?.confidence).toBe("known");
    expect(findBuiltinPreset("amex_card")?.confidence).toBe("guess");
  });
});

describe("two accounts of one bank, and the file names neither", () => {
  it("the plan asks, with the two to choose from; the user's choice puts it there and the number it prints sends the next file there too", async () => {
    const { db, close } = await testDb();
    await repo.createAccount(db, { institution: "HDFC Bank", name: "Joint", type: "bank", currency: "INR", country: "IN" });
    const salary = await repo.createAccount(db, { institution: "HDFC Bank", name: "Salary", type: "bank", currency: "INR", country: "IN" });
    const jan = { "hdfc/salary-2024-01.csv": hdfc(["01/01/24,SALARY,,500.00,1500.00"]) };
    const line = (await plan(db, jan)).lines[0]!;
    expect([line.status, line.target.kind === "none" ? line.target.choices?.map((a) => a.name) : null]).toEqual(["no_account", ["Joint", "Salary"]]);
    await perform(db, "import.assign", { sha256: line.file.sha256, filename: line.file.filename, part: line.hintKey, account: await accountRefOf(db, salary.id) });
    expect((await importFolder(db, jan)).result.failed).toEqual([]);
    expect(await ledgerOf(db, salary.id)).toEqual(["2024-01-01 DEPOSIT 500.00"]);
    const feb = { "hdfc/salary-2024-02.csv": hdfc(["01/02/24,SALARY,,500.00,2000.00"]) };
    const next = (await plan(db, feb)).lines[0]!;
    expect(next.target.kind === "existing" ? `${next.target.account.name} by ${next.target.by}` : next.target.kind).toBe("Salary by its account number");
    close();
  }, 60_000);
});

describe("each file's own day is recorded with its import", () => {
  it("the folder import records the day on disk; a report's period sums past it are dated that day, on whatever day it is imported", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const h = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    // a Tax P&L of the year 2025-26 downloaded on 10 Nov 2025: its charges sum the year so far
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["P&L Statement for Equity from 2025-04-01 to 2026-03-31"], [], ["Charges"], ["Account Head", "Amount"], ["Brokerage - Z", "50.00"]]), "Equity");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Other Debits and Credits from 2025-04-01 to 2026-03-31"], ["Particulars", "Posting Date", "Debit", "Credit"]]), "Other Debits and Credits");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Ledger Balances from 2025-04-01 to 2026-03-31"], ["Zerodha"], ["Opening Balance", "1000"], ["Closing Balance", "950"]]), "Ledger Balances");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Tradewise Exits from 2025-04-01 to 2026-03-31"]]), "Tradewise Exits from 2025");
    const taxpnl = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
    const files = { "zerodha/taxpnl-2025_2026.xlsx": taxpnl, "hdfc/2024-01.csv": hdfc(["01/01/24,SALARY,,500.00,500.00"]) };
    await importFolder(db, files, { "zerodha/taxpnl-2025_2026.xlsx": "2025-11-10", "hdfc/2024-01.csv": "2024-02-02" });
    const days = Object.fromEntries((await repo.listImportBatches(db)).map((b) => [b.filename, b.params.fileDay]));
    expect(days).toEqual({ "taxpnl-2025_2026.xlsx": "2025-11-10", "2024-01.csv": "2024-02-02" });
    expect(await ledgerOf(db, z.id)).toEqual(["2025-11-10 FEE 50.00"]);
    expect(await ledgerOf(db, h.id)).toEqual(["2024-01-01 DEPOSIT 500.00"]);
    close();
  }, 60_000);
});
