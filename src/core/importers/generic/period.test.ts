import { describe, expect, it } from "vitest";
import { checkpointFromRows } from "@/core/importers/toTransactions";
import type { CanonicalRow } from "@/core/importers/types";
import { D, ZERO } from "@/core/model/decimal";
import { parseFile } from "./parseFile";
import { printedPeriod } from "./period";

const row = (tradeDate: string, type: CanonicalRow["type"], amount: string, balance?: string): CanonicalRow => ({ tradeDate, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", rowIndex: 0, raw: {}, ...(balance !== undefined ? { balance: D(balance) } : {}) });

describe("the period a statement prints above its table", () => {
  const rows = [{ tradeDate: "2026-02-23" }, { tradeDate: "2026-05-30" }];

  it("is read in the forms statements print it, and covers days with no rows", () => {
    expect(printedPeriod({ preamble: [["Name:", "A B SAMPLE HOLDER"], [" Statement of Account for the period of 01-JAN-2026 to 21-DEC-2026"]] }, rows)).toEqual({ from: "2026-01-01", to: "2026-12-21" });
    expect(printedPeriod({ preamble: [["Statement From : 01/01/2026 To : 30/06/2026"]] }, rows)).toEqual({ from: "2026-01-01", to: "2026-06-30" });
    expect(printedPeriod({ preamble: [["Period", "01-01-2026 - 30-06-2026"]] }, rows)).toEqual({ from: "2026-01-01", to: "2026-06-30" });
  });

  it("is not taken from two dates that are no period, or from one the rows do not fit", () => {
    expect(printedPeriod({ preamble: [["Account Open Date:", "28/04/2022", "Date of Issue:", "21/12/2026"]] }, rows)).toBeNull();
    // a row outside the dates printed: some other pair of dates, then
    expect(printedPeriod({ preamble: [["for the period of 01-MAR-2026 to 21-DEC-2026"]] }, rows)).toBeNull();
    expect(printedPeriod({ preamble: [["for the period of 21-DEC-2026 to 01-JAN-2026"]] }, rows)).toBeNull();
    expect(printedPeriod({}, rows)).toBeNull();
  });

  it("the rows above a table's header are kept with the grid", () => {
    const csv = "Name:,A B SAMPLE HOLDER\nStatement of Account for the period of 01-JAN-2024 to 31-DEC-2024\n\nDate,Particulars,Withdrawals,Deposits,Balance\n02/01/2024,UPI IN/1,,25000.00,37000.00\n05/01/2024,UPIOUT/2,640.50,,36359.50\n";
    const grid = parseFile(new TextEncoder().encode(csv), "s.csv");
    expect(grid.headers).toEqual(["Date", "Particulars", "Withdrawals", "Deposits", "Balance"]);
    expect(printedPeriod(grid, [{ tradeDate: "2024-01-02" }, { tradeDate: "2024-01-05" }])).toEqual({ from: "2024-01-01", to: "2024-12-31" });
  });
});

describe("a statement's closing balance when its last rows print none", () => {
  it("is the last printed balance and the rows after it, on the last of their days", () => {
    const rows = [row("2026-05-20", "DEPOSIT", "500", "882"), row("2026-05-28", "WITHDRAWAL", "500", "382"), row("2026-05-30", "WITHDRAWAL", "382")];
    expect(checkpointFromRows(rows)).toEqual({ date: "2026-05-30", balance: D(0) });
    // newest first: the rows after the last balance are the file's first
    expect(checkpointFromRows([...rows].reverse())).toEqual({ date: "2026-05-30", balance: D(0) });
  });

  it("is the printed balance when the last row has one, and a row without one in the middle changes nothing", () => {
    const rows = [row("2026-05-20", "DEPOSIT", "500", "882"), row("2026-05-21", "WITHDRAWAL", "100"), row("2026-05-28", "WITHDRAWAL", "400", "382")];
    expect(checkpointFromRows(rows)).toEqual({ date: "2026-05-28", balance: D(382) });
    expect(checkpointFromRows([row("2026-05-20", "DEPOSIT", "500")])).toBeNull();
  });
});
