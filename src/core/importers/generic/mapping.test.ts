import { describe, it, expect } from "vitest";
import { applyMapping, suggestMapping, type ColumnMapping } from "./mapping";
import { parseFile } from "./parseFile";
import { parseAmount } from "./parse";
import { buildXlsx, fixtureBytes } from "./fixtures";
import type { Grid } from "../types";

const bank = { accountType: "bank", currency: "INR" } as const;
const card = { accountType: "credit_card", currency: "INR" } as const;

function hdfcGrid(): Grid {
  return parseFile(fixtureBytes("hdfc_like.csv"), "hdfc_like.csv");
}

describe("suggestMapping", () => {
  it("HDFC-like: debit/credit columns, DD/MM/YY, balance, narration; ignores the ref-number column", () => {
    const m = suggestMapping(hdfcGrid(), bank);
    expect(m).toMatchObject({
      version: 1,
      headerRow: 5,
      date: "Date",
      dateFormat: "DD/MM/YY",
      amount: { mode: "debit_credit", debit: "Withdrawal Amt.", credit: "Deposit Amt." },
      balance: "Closing Balance",
      narration: "Narration",
      currency: "INR",
    });
    expect(m.quantity).toBeUndefined();
    expect(m.price).toBeUndefined();
  });

  it("Axis-like: typed mode from the Dr/Cr column, DD-MM-YYYY", () => {
    const grid = parseFile(fixtureBytes("axis_like.csv"), "axis_like.csv");
    const m = suggestMapping(grid, bank);
    expect(m).toMatchObject({
      date: "Tran Date",
      dateFormat: "DD-MM-YYYY",
      amount: { mode: "typed", column: "Amount(INR)", typeColumn: "Dr/Cr", debitValues: ["DR"] },
      balance: "Balance(INR)",
      narration: "Particulars",
    });
  });

  it("card-like: signed single column with spends positive", () => {
    const grid = parseFile(fixtureBytes("card_like.csv"), "card_like.csv");
    const m = suggestMapping(grid, card);
    expect(m).toMatchObject({
      date: "Date",
      dateFormat: "DD/MM/YYYY",
      amount: { mode: "signed", column: "Amount (in Rs.)", debitIsNegative: false },
      narration: "Transaction Description",
    });
    expect(m.balance).toBeUndefined();
    // Same layout on a bank account: negatives would be debits.
    expect(suggestMapping(grid, bank).amount).toMatchObject({ mode: "signed", debitIsNegative: true });
  });

  it("XLSX: prefers Txn Date over Value Date, finds Debit/Credit/Balance, DD-MMM-YYYY", () => {
    const m = suggestMapping(parseFile(buildXlsx(), "s.xlsx"), bank);
    expect(m).toMatchObject({
      headerRow: 4,
      date: "Txn Date",
      dateFormat: "DD-MMM-YYYY",
      amount: { mode: "debit_credit", debit: "Debit", credit: "Credit" },
      balance: "Balance",
      narration: "Description",
    });
  });

  it("broker-ish grid: quantity, price, isin, symbol", () => {
    const grid: Grid = {
      headerRow: 0,
      headers: ["Trade Date", "Symbol", "ISIN", "Qty", "Price", "Net Amount", "Brokerage", "STT"],
      rows: [
        ["2024-04-01", "INFY", "INE009A01021", "10", "1500.5", "-15005", "20", "15"],
        ["2024-04-02", "TCS", "INE467B01029", "2", "3900", "7800", "20", "8"],
      ],
    };
    const m = suggestMapping(grid, { accountType: "broker", currency: "INR" });
    expect(m).toMatchObject({
      date: "Trade Date",
      dateFormat: "YYYY-MM-DD",
      amount: { mode: "signed", column: "Net Amount", debitIsNegative: true },
      quantity: "Qty",
      price: "Price",
      isin: "ISIN",
      symbol: "Symbol",
      fees: "Brokerage",
      taxes: "STT",
    });
  });

  it("returns an empty amount column rather than guessing an identifier column", () => {
    const grid: Grid = { headerRow: 0, headers: ["Date", "Ref No", "Remarks"], rows: [["01/04/2024", "123456", "x"]] };
    expect(suggestMapping(grid, bank).amount).toEqual({ mode: "signed", column: "", debitIsNegative: true });
  });
});

describe("applyMapping", () => {
  it("HDFC-like: 12 rows, bank defaults, footers dropped silently, Indian grouping, balances", () => {
    const grid = hdfcGrid();
    const { rows, errors } = applyMapping(grid, suggestMapping(grid, bank), { accountType: "bank" });
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(12);
    expect(rows.map((r) => r.tradeDate)).toEqual([
      "2024-04-01", "2024-04-02", "2024-04-03", "2024-04-03", "2024-04-05", "2024-04-08",
      "2024-04-12", "2024-04-15", "2024-04-18", "2024-04-22", "2024-04-26", "2024-04-30",
    ]);
    expect(rows[0]).toMatchObject({ type: "WITHDRAWAL", currency: "INR", rowIndex: 0 });
    expect(rows[0]?.amount.toFixed()).toBe("1250");
    expect(rows[0]?.balance?.toFixed()).toBe("123456.78");
    expect(rows[0]?.fees.isZero()).toBe(true);
    expect(rows[0]?.taxes.isZero()).toBe(true);
    expect(rows[0]?.raw).toMatchObject({ Date: "01/04/24", "Withdrawal Amt.": "1,250.00", "Deposit Amt.": "" });
    expect(rows[1]).toMatchObject({ type: "DEPOSIT", narration: "SALARY APR24 ACME PVT LTD" });
    expect(rows[1]?.amount.toFixed()).toBe("150000");
    // the two identical UPI rows are both kept
    expect(rows[2]?.narration).toBe(rows[3]?.narration);
    expect(rows[2]?.amount.eq(rows[3]!.amount)).toBe(true);
    expect(rows[2]?.balance?.eq(rows[3]!.balance!)).toBe(false);
    expect(rows[11]?.balance?.toFixed()).toBe("151912.44");
  });

  it("typeRules override the default by narration, first match wins", () => {
    const grid = hdfcGrid();
    const m: ColumnMapping = {
      ...suggestMapping(grid, bank),
      typeRules: [
        { pattern: "dividend", type: "DIVIDEND" },
        { pattern: "INTEREST", flags: "", type: "INTEREST" },
        { pattern: "CARD PAYMENT", type: "CARD_PAYMENT" },
        { pattern: "ZERODHA", type: "WITHDRAWAL" }, // never reached for the NEFT CR row below? it is: first match wins
      ],
    };
    const { rows, errors } = applyMapping(grid, m, { accountType: "bank" });
    expect(errors).toEqual([]);
    const byNarr = (s: string) => rows.find((r) => r.narration?.includes(s))?.type;
    expect(byNarr("DIVIDEND INFOSYS")).toBe("DIVIDEND");
    expect(byNarr("CREDIT INTEREST")).toBe("INTEREST");
    expect(byNarr("CRED-CARD PAYMENT")).toBe("CARD_PAYMENT");
    expect(byNarr("ZERODHA BROKING LTD-REFUND")).toBe("WITHDRAWAL");
    expect(byNarr("SALARY")).toBe("DEPOSIT");
  });

  it("credit_card defaults: plain amounts are CARD_SPEND, Cr-suffixed are CARD_PAYMENT", () => {
    const grid = parseFile(fixtureBytes("card_like.csv"), "card_like.csv");
    const { rows, errors } = applyMapping(grid, suggestMapping(grid, card), { accountType: "credit_card" });
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(9);
    expect(rows.map((r) => r.type)).toEqual([
      "CARD_SPEND", "CARD_SPEND", "CARD_PAYMENT", "CARD_SPEND", "CARD_PAYMENT",
      "CARD_SPEND", "CARD_PAYMENT", "CARD_SPEND", "CARD_SPEND",
    ]);
    expect(rows[2]?.amount.toFixed()).toBe("25000");
    expect(rows.every((r) => r.amount.isPositive())).toBe(true);
  });

  it("typed mode (Axis-like) and skipping opening/closing balance lines", () => {
    const grid = parseFile(fixtureBytes("axis_like.csv"), "axis_like.csv");
    const { rows, errors } = applyMapping(grid, suggestMapping(grid, bank), { accountType: "bank" });
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(7);
    expect(rows.map((r) => r.type)).toEqual([
      "WITHDRAWAL", "DEPOSIT", "WITHDRAWAL", "WITHDRAWAL", "DEPOSIT", "DEPOSIT", "WITHDRAWAL",
    ]);
    expect(rows[1]?.amount.toFixed()).toBe("120000");
    expect(rows[6]?.balance?.toFixed()).toBe("125816.33");
  });

  it("signed mode respects debitIsNegative and explicit markers", () => {
    const grid: Grid = {
      headerRow: 0,
      headers: ["Date", "Amount", "Memo"],
      rows: [
        ["01/04/2024", "-500", "a"],
        ["02/04/2024", "700", "b"],
        ["03/04/2024", "300 Dr", "c"],
        ["04/04/2024", "-300 Cr", "d"],
      ],
    };
    const base: ColumnMapping = {
      version: 1, headerRow: 0, date: "Date", dateFormat: "DD/MM/YYYY", currency: "INR", narration: "Memo",
      amount: { mode: "signed", column: "Amount", debitIsNegative: true },
    };
    const neg = applyMapping(grid, base, { accountType: "bank" }).rows.map((r) => r.type);
    expect(neg).toEqual(["WITHDRAWAL", "DEPOSIT", "WITHDRAWAL", "DEPOSIT"]);
    const pos = applyMapping(grid, { ...base, amount: { mode: "signed", column: "Amount", debitIsNegative: false } }, { accountType: "bank" });
    expect(pos.rows.map((r) => r.type)).toEqual(["DEPOSIT", "WITHDRAWAL", "WITHDRAWAL", "DEPOSIT"]);
    expect(pos.rows.map((r) => r.amount.toFixed())).toEqual(["500", "700", "300", "300"]);
  });

  it("XLSX round trip with DD-MMM-YYYY, numeric cells, and dataStartRow", () => {
    const grid = parseFile(buildXlsx(), "s.xlsx");
    const m = suggestMapping(grid, bank);
    const all = applyMapping(grid, m, { accountType: "bank" });
    expect(all.errors).toEqual([]);
    expect(all.rows.map((r) => [r.tradeDate, r.type, r.amount.toFixed()])).toEqual([
      ["2024-04-01", "WITHDRAWAL", "1250"],
      ["2024-04-03", "DEPOSIT", "150000"],
      ["2024-04-05", "WITHDRAWAL", "10000"],
      ["2024-04-09", "DEPOSIT", "1234.56"],
    ]);
    // dataStartRow is a sheet row index: header is row 4, so 7 skips the first two data rows.
    const later = applyMapping(grid, { ...m, dataStartRow: 7 }, { accountType: "bank" });
    expect(later.rows.map((r) => r.rowIndex)).toEqual([2, 3]);
  });

  it("reports rows with a date but no amount (and vice versa), skips footers and skipRowPattern matches", () => {
    const grid: Grid = {
      headerRow: 0,
      headers: ["Date", "Narration", "Debit", "Credit", "Balance"],
      rows: [
        ["01/04/2024", "ok", "100", "", "900"],
        ["02/04/2024", "amount missing", "", "", "900"],
        ["not a date", "date missing", "50", "", "850"],
        ["03/04/2024", "both sides", "10", "20", "860"],
        ["", "wrapped narration continuation", "", "", ""],
        ["Total", "", "160", "20", ""],
        ["04/04/2024", "REVERSAL to be skipped", "5", "", "855"],
        ["", "", "", "", ""],
      ],
    };
    const m: ColumnMapping = {
      version: 1, headerRow: 0, date: "Date", dateFormat: "DD/MM/YYYY", currency: "INR",
      narration: "Narration", balance: "Balance",
      amount: { mode: "debit_credit", debit: "Debit", credit: "Credit" },
      skipRowPattern: "reversal",
    };
    const { rows, errors } = applyMapping(grid, m, { accountType: "bank" });
    expect(rows.map((r) => r.rowIndex)).toEqual([0]);
    expect(errors.map((e) => e.rowIndex)).toEqual([1, 2, 3]);
    expect(errors[0]?.message).toMatch(/amount/i);
    expect(errors[1]?.message).toMatch(/date/i);
    expect(errors[2]?.message).toMatch(/both debit/i);
  });

  it("missing columns: required aborts, optional is reported and ignored, bad regex reported", () => {
    const grid: Grid = { headerRow: 0, headers: ["Date", "Amount"], rows: [["01/04/2024", "100"]] };
    const m: ColumnMapping = {
      version: 1, headerRow: 0, date: "Date", dateFormat: "auto", currency: "INR",
      amount: { mode: "signed", column: "Amount", debitIsNegative: true },
      balance: "Balance", typeRules: [{ pattern: "(", type: "FEE" }],
    };
    const r = applyMapping(grid, m, { accountType: "bank" });
    expect(r.rows).toHaveLength(1);
    expect(r.errors.map((e) => e.rowIndex)).toEqual([-1, -1]);
    expect(r.errors[0]?.message).toMatch(/balance column "Balance" not found/);
    expect(r.errors[1]?.message).toMatch(/Invalid type rule regex/);

    const bad = applyMapping(grid, { ...m, date: "Txn Date" }, { accountType: "bank" });
    expect(bad.rows).toEqual([]);
    expect(bad.errors[0]?.message).toMatch(/date column "Txn Date" not found/);
  });

  it("instrumentRef, quantity, price, fees, taxes", () => {
    const grid: Grid = {
      headerRow: 0,
      headers: ["Trade Date", "Symbol", "ISIN", "Qty", "Price", "Net Amount", "Brokerage", "STT"],
      rows: [["2024-04-01", "INFY", "INE009A01021", "10", "1500.5", "-15005", "20", "15"]],
    };
    const m = suggestMapping(grid, { accountType: "broker", currency: "INR" });
    const [row] = applyMapping(grid, m, { accountType: "broker" }).rows;
    expect(row).toMatchObject({ type: "WITHDRAWAL", instrumentRef: { symbol: "INFY", isin: "INE009A01021" } });
    expect(row?.quantity?.toFixed()).toBe("10");
    expect(row?.price?.toFixed()).toBe("1500.5");
    expect(row?.amount.toFixed()).toBe("15005");
    expect(row?.fees.toFixed()).toBe("20");
    expect(row?.taxes.toFixed()).toBe("15");
  });
});

describe("debit/credit columns with negative figures (HDFC reversals)", () => {
  const grid = {
    headerRow: 0,
    headers: ["Date", "Narration", "Withdrawal Amount", "Deposit Amount", "Closing Balance"],
    rows: [
      ["11/02/2021", "POS SAMPLE *TEMPORARY", "1.00", "0.00", "42,318.07"],
      ["11/02/2021", "POS SAMPLE *TEMPORARY", "-1.00", "0.00", "42,319.07"],
      ["12/02/2021", "NEFT CR-ACME", "0.00", "-250.00", "42,069.07"],
    ],
  };
  const mapping = {
    version: 1 as const,
    headerRow: 0,
    date: "Date",
    dateFormat: "DD/MM/YYYY" as const,
    amount: { mode: "debit_credit" as const, debit: "Withdrawal Amount", credit: "Deposit Amount" },
    balance: "Closing Balance",
    narration: "Narration",
    currency: "INR",
  };
  it("books a negative withdrawal as a credit and a negative deposit as a debit", () => {
    const { rows, errors } = applyMapping(grid, mapping, { accountType: "bank" });
    expect(errors).toEqual([]);
    expect(rows.map((r) => [r.type, r.amount.toFixed()])).toEqual([
      ["WITHDRAWAL", "1"],
      ["DEPOSIT", "1"],
      ["WITHDRAWAL", "250"],
    ]);
  });
});

describe("overdraft signs", () => {
  it("a separate Dr/Cr column beside the balance signs it", () => {
    const g = parseFile(new TextEncoder().encode("Date,Narration,Withdrawal,Deposit,Balance,Dr/Cr\n01/04/2024,UPI ONE,100.00,,50.00,Dr\n02/04/2024,NEFT IN,,500.00,450.00,Cr\n"), "od.csv");
    const m = suggestMapping(g, { accountType: "bank", currency: "INR" });
    expect(m.balanceTypeColumn).toBe("Dr/Cr");
    expect(m.amount.mode).toBe("debit_credit");
    const rows = applyMapping(g, m, { accountType: "bank" }).rows;
    expect(rows.map((r) => r.balance?.toFixed())).toEqual(["-50", "450"]);
  });

  it("reads '1,234.00 (Dr)' and '$ (12.30)' as negative", () => {
    expect(parseAmount("1,234.00 (Dr)")?.toFixed()).toBe("-1234");
    expect(parseAmount("$ (12.30)")?.toFixed()).toBe("-12.3");
    expect(parseAmount("Rs. 1,234.50")?.toFixed()).toBe("1234.5");
  });
});
