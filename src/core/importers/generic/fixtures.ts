// Test helpers: load a fixture file as bytes, build a synthetic XLSX in memory.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as XLSX from "xlsx";

export function fixtureBytes(name: string): Uint8Array {
  const path = fileURLToPath(new URL(`../../../../fixtures/generic/${name}`, import.meta.url));
  return new Uint8Array(readFileSync(path));
}

/** Preamble rows 0–3, header at row 4, DD-MMM-YYYY dates, numeric cells as numbers. */
export const XLSX_HEADER_ROW = 4;
export const XLSX_ROWS: (string | number)[][] = [
  ["Sample Bank Ltd"],
  ["Account Statement"],
  ["Account Holder", "SAMPLE CUSTOMER"],
  [],
  ["Txn Date", "Value Date", "Description", "Ref No.", "Debit", "Credit", "Balance"],
  ["01-Apr-2024", "01-Apr-2024", "UPI/GROCERY MART/409112345678", "409112345678", 1250, "", 98750],
  ["03-Apr-2024", "03-Apr-2024", "NEFT/ACME PVT LTD/SALARY", "N0952412345", "", 150000, 248750],
  ["05-Apr-2024", "05-Apr-2024", "ATM WDL/SAMPLE BRANCH", "", 10000, "", 238750],
  ["09-Apr-2024", "09-Apr-2024", "INTEREST CREDIT", "", "", 1234.56, 239984.56],
  [],
  ["", "", "Closing Balance", "", "", "", 239984.56],
];

export function buildXlsx(rows: (string | number)[][] = XLSX_ROWS, sheetName = "Statement"): Uint8Array {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Terms"], ["Nothing to see"]]), "Notes");
  const out = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  return new Uint8Array(out);
}
