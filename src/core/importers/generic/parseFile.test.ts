import { describe, it, expect } from "vitest";
import { detectHeaderRow, normaliseHeaders, parseFile } from "./parseFile";
import { buildXlsx, fixtureBytes, XLSX_HEADER_ROW } from "./fixtures";

describe("parseFile – CSV", () => {
  it("skips the preamble and finds the HDFC-like header", () => {
    const grid = parseFile(fixtureBytes("hdfc_like.csv"), "hdfc_like.csv");
    expect(grid.headerRow).toBe(5);
    expect(grid.headers).toEqual([
      "Date", "Narration", "Chq./Ref.No.", "Value Dt", "Withdrawal Amt.", "Deposit Amt.", "Closing Balance",
    ]);
    expect(grid.rows.length).toBe(15); // 12 data + blank + Total + summary
    expect(grid.rows[0]?.[4]).toBe("1,250.00");
    expect(grid.rows[1]?.[5]).toBe("1,50,000.00");
    expect(grid.rows.every((r) => r.length === 7)).toBe(true);
    expect(grid.sheetNames).toBeUndefined();
  });

  it("finds the Axis-like and card-like headers", () => {
    const axis = parseFile(fixtureBytes("axis_like.csv"), "axis_like.csv");
    expect(axis.headerRow).toBe(6);
    expect(axis.headers).toEqual(["Tran Date", "Chq No", "Particulars", "Amount(INR)", "Dr/Cr", "Balance(INR)"]);

    const card = parseFile(fixtureBytes("card_like.csv"), "card_like.csv");
    expect(card.headerRow).toBe(5);
    expect(card.headers).toEqual(["Date", "Transaction Description", "Reward Points", "Amount (in Rs.)"]);
  });

  it("honours an explicit headerRow", () => {
    const grid = parseFile(fixtureBytes("hdfc_like.csv"), "hdfc_like.csv", { headerRow: 0 });
    expect(grid.headerRow).toBe(0);
    expect(grid.headers[0]).toBe("Statement of Account");
  });

  it("strips a BOM, auto-detects delimiter, names blank/duplicate headers", () => {
    const text = "﻿Date;Amount;;Amount\n01/04/2024;100;x;200\n02/04/2024;300;y;400\n";
    const grid = parseFile(new TextEncoder().encode(text), "export.txt");
    expect(grid.headers).toEqual(["Date", "Amount", "col_2", "Amount (2)"]);
    expect(grid.rows).toEqual([
      ["01/04/2024", "100", "x", "200"],
      ["02/04/2024", "300", "y", "400"],
    ]);
  });

  it("trims trailing empty rows and pads ragged rows", () => {
    const text = "Date,Narration,Amount\n01/04/2024,Foo,100\n02/04/2024,Bar\n\n\n";
    const grid = parseFile(new TextEncoder().encode(text), "x.csv");
    expect(grid.rows).toEqual([
      ["01/04/2024", "Foo", "100"],
      ["02/04/2024", "Bar", ""],
    ]);
  });
});

describe("parseFile – XLSX", () => {
  it("reads a sheet with preamble rows, header at index 4, string cells, sheet names", () => {
    const grid = parseFile(buildXlsx(), "statement.xlsx");
    expect(grid.headerRow).toBe(XLSX_HEADER_ROW);
    expect(grid.sheetNames).toEqual(["Statement", "Notes"]);
    expect(grid.headers).toEqual(["Txn Date", "Value Date", "Description", "Ref No.", "Debit", "Credit", "Balance"]);
    expect(grid.rows[0]).toEqual(["01-Apr-2024", "01-Apr-2024", "UPI/GROCERY MART/409112345678", "409112345678", "1250", "", "98750"]);
    expect(grid.rows[3]?.[5]).toBe("1234.56");
    expect(grid.rows.length).toBe(6); // 4 data + blank + closing
  });

  it("selects a sheet by name or index and sniffs the type without an extension", () => {
    const bytes = buildXlsx();
    expect(parseFile(bytes, "statement.xlsx", { sheet: "Notes" }).headers).toEqual(["Terms"]);
    expect(parseFile(bytes, "statement.xlsx", { sheet: 1 }).headers).toEqual(["Terms"]);
    expect(parseFile(bytes, "statement.xlsx", { sheet: "Nope" }).headerRow).toBe(XLSX_HEADER_ROW); // falls back to first
    expect(parseFile(bytes, "download").headerRow).toBe(XLSX_HEADER_ROW); // ZIP magic → sheet
  });
});

describe("detectHeaderRow / normaliseHeaders", () => {
  it("rejects a text-only preamble row followed by text, accepts header followed by dated data", () => {
    const cells = [
      ["Account Name", "Account Number", "Branch", "IFSC"],
      ["SAMPLE CUSTOMER", "123456789012", "MUMBAI", "HDFC0000001"],
      [],
      ["Date", "Narration", "Debit", "Credit"],
      ["01/04/2024", "UPI/FOO", "100", ""],
    ];
    expect(detectHeaderRow(cells)).toBe(3);
  });

  it("falls back to the first non-empty row", () => {
    expect(detectHeaderRow([[], ["only", "two"], ["a", "b"]])).toBe(1);
  });

  it("a details block of labels and values is not the header, and a line ruled under the header is passed over", () => {
    const cells = [
      ["Name:", "A B SAMPLE HOLDER", "", "", "Branch Name:", "Sample Branch"],
      // a label row followed by one that carries a date: the look of a header over its first row
      ["Communication Address:", "1 SAMPLE STREET", "", "", "Branch Address:", "Sample Road"],
      ["Address Last Update On:", "12/03/2022", "", "", "Branch Id:", "1234"],
      ["Statement of Account for the period of 01-JAN-2024 to 31-DEC-2024"],
      [],
      ["Date", "Value Date", "Particulars", "Tran Type", "Withdrawals", "Deposits", "Balance"],
      ["******", "************", "*****************", "*********", "***********", "********", "*******"],
      ["", "", "Opening Balance", "", "", "", "12000.00"],
      ["02/01/2024", "02/01/2024", "UPI IN/1/a@b", "TFR", "", "25000.00", "37000.00"],
    ];
    expect(detectHeaderRow(cells)).toBe(5);
    // dashes and equals signs rule a header as asterisks do
    expect(detectHeaderRow([["Date", "Details", "Amount"], ["----", "-------", "------"], ["02/01/2024", "x", "5.00"]])).toBe(0);
    // a table whose header cells end in colons is still found when nothing else is a header
    expect(detectHeaderRow([["Date:", "Details:", "Amount:"], ["02/01/2024", "x", "5.00"]])).toBe(0);
    expect(detectHeaderRow([])).toBe(0);
  });

  it("normalises whitespace and de-duplicates", () => {
    expect(normaliseHeaders(["  Txn   Date ", "", "Amount", "Amount", "Amount"])).toEqual([
      "Txn Date", "col_1", "Amount", "Amount (2)", "Amount (3)",
    ]);
  });
});

describe("Excel text-formula cells", () => {
  it("reads the text inside Excel text-formula wrappers", async () => {
    const { parseFile, unwrapFormulaText } = await import("./parseFile");
    expect(unwrapFormulaText('="07-07-2011 14:14:32"')).toBe("07-07-2011 14:14:32");
    expect(unwrapFormulaText(String.raw`="He said ""hi"""`)).toBe('He said "hi"');
    expect(unwrapFormulaText("plain")).toBe("plain");
    const grid = parseFile(new TextEncoder().encode('Txn Date,Description,Debit,Credit,Balance\n="07-07-2011 14:14:32",="UPI to X",="100.00",,="900.00"\n'), "canara.csv");
    expect(grid.rows[0]).toEqual(["07-07-2011 14:14:32", "UPI to X", "100.00", "", "900.00"]);
  });
});
