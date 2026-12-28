// Audit: a statement with separate debit and credit columns whose cells carry their own side ("500.00 Dr").
// `parseAmount` turns a "Dr" figure negative, and the debit/credit rule reads a negative figure in the debit column as money
// coming back (the HDFC "-1.00" reversal rule), so every debit becomes a credit. Synthetic.
import { describe, expect, it } from "vitest";
import { applyMapping, type ColumnMapping } from "./mapping";

describe("audit: debit and credit columns whose cells print Dr / Cr", () => {
  it("a figure marked Dr in the debit column is a debit", () => {
    const grid = { headers: ["Date", "Details", "Debit", "Credit", "Balance"], headerRow: 0, rows: [["01/04/2025", "SALARY", "", "5,000.00 Cr", "5,000.00 Cr"], ["03/04/2025", "RENT", "2,000.00 Dr", "", "3,000.00 Cr"]] };
    const mapping: ColumnMapping = { version: 1, headerRow: 0, date: "Date", dateFormat: "DD/MM/YYYY", amount: { mode: "debit_credit", debit: "Debit", credit: "Credit" }, balance: "Balance", narration: "Details", currency: "INR" };
    const r = applyMapping(grid, mapping, { accountType: "bank" });
    expect(r.rows.map((x) => `${x.type} ${x.amount.toFixed(2)}`)).toEqual(["DEPOSIT 5000.00", "WITHDRAWAL 2000.00"]);
  });
});
