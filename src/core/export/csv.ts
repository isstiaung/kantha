// Normalised CSV bundle. RFC 4180 via papaparse; Decimals as plain strings, JSON columns
// as JSON text, booleans as true/false, nulls as empty cells. Headers are the SQLite column names.
// Pure TS: no Tauri/DOM.

import { getTableColumns } from "drizzle-orm";
import * as Papa from "papaparse";
import { zipSync } from "fflate";
import type { Db } from "@/core/db/drizzle";
import { accounts, checkpoints, fxRates, instruments, prices, transactions, transferLinks, valuations } from "@/core/db/schema";
import { Decimal } from "@/core/model/decimal";

export interface ExportFile {
  name: string;
  bytes: Uint8Array;
}

/** Tables in the bundle, in file order. */
export const CSV_BUNDLE_TABLES = {
  accounts,
  instruments,
  transactions,
  prices,
  fx_rates: fxRates,
  valuations,
  checkpoints,
  transfer_links: transferLinks,
} as const;

export type CsvBundleName = keyof typeof CSV_BUNDLE_TABLES;

export function cellToString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Decimal) return v.toFixed();
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number" || typeof v === "string") return String(v);
  return JSON.stringify(v);
}

/** Rows of one table as CSV text: column order and header names follow the schema definition. */
export function rowsToCsv(table: (typeof CSV_BUNDLE_TABLES)[CsvBundleName], rows: readonly Record<string, unknown>[]): string {
  const columns = Object.entries(getTableColumns(table)).map(([key, col]) => ({ key, name: col.name }));
  const fields = columns.map((c) => c.name);
  const data = rows.map((r) => columns.map((c) => cellToString(r[c.key])));
  // Narrations are counterparty text; a cell starting with = + - @ would run as a formula in a spreadsheet.
  return Papa.unparse({ fields, data }, { newline: "\r\n", quotes: false, escapeFormulae: true });
}

export async function exportCsvBundle(db: Db): Promise<ExportFile[]> {
  const encoder = new TextEncoder();
  const out: ExportFile[] = [];
  for (const [name, table] of Object.entries(CSV_BUNDLE_TABLES) as [CsvBundleName, (typeof CSV_BUNDLE_TABLES)[CsvBundleName]][]) {
    const rows = (await db.select().from(table)) as Record<string, unknown>[];
    out.push({ name: `${name}.csv`, bytes: encoder.encode(rowsToCsv(table, rows)) });
  }
  return out;
}

/** Deflate the files into one zip archive. */
export function zipFiles(files: readonly ExportFile[]): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const f of files) entries[f.name] = f.bytes;
  return zipSync(entries, { level: 6 });
}
