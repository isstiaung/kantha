// Audit: a year's report downloaded part-way through the year prints the whole year as its period (the rule:
// "a printed period covers no day after the file was imported"). The Tax P&L reader dates the year's charges and its closing
// balance on the period's last day, so for the current year they are dated in the future, and "the last day the imported
// files reach" (repo.importedDataDay, the day the deposits' defaults are read as of) is in the future too.
// Synthetic workbook.
import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { today } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { parserById } from "./bespoke/registry";
import { commitStatement, readStatement, type Reader } from "./statementImport";

function workbook(from: string, to: string): Uint8Array {
  const wb = XLSX.utils.book_new();
  const sheet = (name: string, rows: string[][]) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  sheet("Equity", [[`P&L Statement for Equity from ${from} to ${to}`], [], ["Charges"], ["Account Head", "Amount"], ["Brokerage - Z", "120.50"], ["Securities Transaction Tax - Z", "80.00"]]);
  sheet("Other Debits and Credits", [[`Other Debits and Credits from ${from} to ${to}`], ["Particulars", "Posting Date", "Debit", "Credit"]]);
  sheet("Ledger Balances", [[`Ledger Balances from ${from} to ${to}`], ["Zerodha"], ["Opening Balance", "1000"], ["Closing Balance", "799.50"]]);
  sheet("Tradewise Exits from " + from.slice(0, 4), [[`Tradewise Exits from ${from} to ${to}`]]);
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}

describe("audit: this year's Tax P&L, downloaded before the year is over", () => {
  it("puts nothing on the ledger after today, and the imported data does not reach past today", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const now = today();
    const fy = Number(now.slice(0, 4)) - (now.slice(5) < "04-01" ? 1 : 0);
    const parser = parserById("zerodha_taxpnl")!;
    const reader: Reader = { kind: "parser", id: parser.id, label: parser.label, parser };
    const bytes = workbook(`${fy}-04-01`, `${fy + 1}-03-31`);
    expect(await parser.detect({ filename: "taxpnl-XX0000-2026_2027-Q1-Q4.xlsx", bytes })).toBeGreaterThanOrEqual(0.5);
    const read = await readStatement({ filename: "taxpnl-XX0000-2026_2027-Q1-Q4.xlsx", bytes, sha256: "c".repeat(64) }, reader, broker);
    expect(read.rows.length).toBe(2);
    await commitStatement(db, broker, read);
    // brokerage and STT charged since April are money already gone: not rows that take effect next 31 March
    const after = (await repo.allTransactions(db)).filter((t) => t.tradeDate > now).map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)}`);
    expect(after).toEqual([]);
    // and the deposits' defaults (afterImport → adoptAllWithDefaults) are not read as of a day that has not come
    expect((await repo.importedDataDay(db))! <= now).toBe(true);
    close();
  }, 30_000);
});
