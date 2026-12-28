// Test helpers for bespoke parser specs: fixture bytes and an in-memory CSV → XLSX
// round trip so every tabular parser is exercised on both file types.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Papa from "papaparse";
import * as XLSX from "xlsx";
import type { Dec } from "@/core/model/decimal";
import { ZERO } from "@/core/model/decimal";
import type { CanonicalRow } from "../types";

export function fixtureBytes(dir: string, name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(process.cwd(), "fixtures", dir, name)));
}

export function fixtureJson<T>(dir: string, name: string): T {
  return JSON.parse(readFileSync(join(process.cwd(), "fixtures", dir, name), "utf8")) as T;
}

/** Same cells as the CSV, written as a single-sheet XLSX; plain numbers become numeric cells, as a real export's would be. */
export function csvToXlsx(csv: Uint8Array, sheetName = "Sheet1"): Uint8Array {
  const text = new TextDecoder().decode(csv);
  const parsed = Papa.parse<string[]>(text, { skipEmptyLines: false, dynamicTyping: false });
  const cells = parsed.data.map((row) => row.map((c) => (/^-?\d{1,15}(\.\d+)?$/.test(c) ? Number(c) : c)));
  const ws = XLSX.utils.aoa_to_sheet(cells);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}

export function sumAmounts(rows: readonly CanonicalRow[], type?: CanonicalRow["type"]): Dec {
  let acc = ZERO;
  for (const r of rows) if (!type || r.type === type) acc = acc.plus(r.amount);
  return acc;
}

export function countBy(rows: readonly CanonicalRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.type] = (out[r.type] ?? 0) + 1;
  return out;
}
