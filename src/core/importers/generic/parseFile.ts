// File → Grid. CSV/TXT via papaparse, XLS/XLSX via SheetJS. Pure: bytes in, strings out.

import * as Papa from "papaparse";
import * as XLSX from "xlsx";
import { Decimal } from "@/core/model/decimal";
import type { Grid } from "../types";
import { excelSerialToText, parseAmount, parseDate } from "./parse";

export interface ParseFileOptions {
  /** Sheet name or 0-based index; defaults to the first sheet. Ignored for CSV. */
  sheet?: string | number;
  /** 0-based index of the header row in the sheet. Auto-detected when omitted. */
  headerRow?: number;
}

export function parseFile(bytes: Uint8Array, filename: string, opts: ParseFileOptions = {}): Grid {
  const kind = detectKind(bytes, filename);
  const { cells, sheetNames } = kind === "sheet" ? readSheet(bytes, opts.sheet) : { cells: readCsv(bytes), sheetNames: undefined };
  const grid = toGrid(cells, opts.headerRow);
  if (sheetNames) grid.sheetNames = sheetNames;
  return grid;
}

/**
 * Raw cells of one sheet (dates as ISO text, no header detection), for free-form workbooks a
 * parser walks section by section (Zerodha's Tax P&L). A CSV is returned whole.
 */
export function sheetCells(bytes: Uint8Array, filename: string, sheet?: string | number): { cells: string[][]; sheetNames: string[] } {
  if (detectKind(bytes, filename) !== "sheet") return { cells: readCsv(bytes), sheetNames: [] };
  return readSheet(bytes, sheet);
}

// ---------------------------------------------------------------------------

function detectKind(bytes: Uint8Array, filename: string): "sheet" | "csv" {
  const ext = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  if (["xls", "xlsx", "xlsm", "xlsb", "ods"].includes(ext)) return "sheet";
  if (["csv", "txt", "tsv"].includes(ext)) return "csv";
  // Unknown extension: sniff. ZIP (xlsx) = "PK", OLE2 (xls) = D0 CF 11 E0.
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return "sheet";
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return "sheet";
  return "csv";
}

function readCsv(bytes: Uint8Array): string[][] {
  // TextDecoder strips a UTF-8 BOM by default; strip again in case the text had two.
  let text = new TextDecoder("utf-8").decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const result = Papa.parse<string[]>(text, {
    delimiter: "", // auto-detect
    delimitersToGuess: [",", "\t", "|", ";"],
    skipEmptyLines: false,
    dynamicTyping: false,
  });
  return result.data.map((row) => row.map((c) => unwrapFormulaText(c == null ? "" : String(c))));
}

/** Some banks (Canara) wrap every cell as `="07-07-2011 14:14:32"` so Excel keeps it as text; the value is what is inside. */
export function unwrapFormulaText(cell: string): string {
  const m = /^="(.*)"$/s.exec(cell.trim());
  return m ? m[1]!.replace(/""/g, '"') : cell;
}

function readSheet(bytes: Uint8Array, sheet: string | number | undefined): { cells: string[][]; sheetNames: string[] } {
  // cellNF keeps each cell's number format, which is how a true date cell is recognised below.
  const wb = XLSX.read(bytes, { type: "array", cellDates: false, cellNF: true, raw: false });
  const sheetNames = wb.SheetNames;
  let name: string | undefined;
  if (typeof sheet === "number") name = sheetNames[sheet];
  else if (typeof sheet === "string") name = sheetNames.includes(sheet) ? sheet : undefined;
  name ??= sheetNames[0];
  if (name === undefined) return { cells: [], sheetNames };
  const ws = wb.Sheets[name];
  if (!ws) return { cells: [], sheetNames };
  dateCellsToIso(ws, wb.Workbook?.WBProps?.date1904 === true);
  numberCellsToText(ws);
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: false, defval: "", blankrows: true });
  const cells = rows.map((row) => row.map((c) => (c == null ? "" : String(c))));
  return { cells, sheetNames };
}

/**
 * Excel stores a date as a serial number plus a display format, and SheetJS renders it with
 * that format: an unformatted date cell comes out as "m/d/yy", which the DD/MM-first date
 * parser then reads with day and month swapped. Rewrite every date-formatted numeric cell as
 * ISO text (with the time when the serial has one) before the sheet is flattened, so what
 * reaches the mapper is unambiguous whatever the workbook's locale.
 */
function dateCellsToIso(ws: XLSX.WorkSheet, date1904: boolean): void {
  for (const addr of Object.keys(ws)) {
    if (addr.startsWith("!")) continue;
    const c = ws[addr] as XLSX.CellObject | undefined;
    if (!c || c.t !== "n" || typeof c.v !== "number" || !c.z || !XLSX.SSF.is_date(String(c.z))) continue;
    const iso = excelSerialToText(c.v, date1904);
    if (iso === null) continue;
    c.t = "s";
    c.v = iso;
    c.w = iso;
  }
}

/**
 * A numeric cell's display text is not its value: General shows a 12-digit trade id as "1.23457E+11"
 * and a "0.00" format rounds 45.6789 to "45.68". Every remaining numeric cell (dates were rewritten
 * above) is flattened from its stored value instead, so a workbook reads like the same export's CSV.
 * Formats that carry meaning keep it: a percent cell (0.0925 shown "9.25%") stays a percent, a
 * zero-padded number ("000000": cheque and reference numbers) keeps its zeros, a text format is text.
 */
function numberCellsToText(ws: XLSX.WorkSheet): void {
  for (const addr of Object.keys(ws)) {
    if (addr.startsWith("!")) continue;
    const c = ws[addr] as XLSX.CellObject | undefined;
    if (!c || c.t !== "n" || typeof c.v !== "number" || !Number.isFinite(c.v)) continue;
    const z = String(c.z ?? "General");
    if (z.includes("@")) continue;
    if (z.includes("%")) {
      c.w = `${new Decimal(c.v).times(100).toFixed()}%`;
      continue;
    }
    if (/^0{2,}$/.test(z)) {
      c.w = new Decimal(c.v).toFixed().padStart(z.length, "0");
      continue;
    }
    c.w = new Decimal(c.v).toFixed();
  }
}

// ---------------------------------------------------------------------------

function isBlank(c: string): boolean {
  return c.trim() === "";
}

function nonEmptyCount(row: readonly string[]): number {
  return row.reduce((n, c) => n + (isBlank(c) ? 0 : 1), 0);
}

/** Header cells are words, not numbers or dates. */
function isTextCell(c: string): boolean {
  const t = c.trim();
  if (parseAmount(t) !== null) return false;
  if (parseDate(t, "auto") !== null) return false;
  return true;
}

function looksLikeDate(c: string): boolean {
  return parseDate(c.trim(), "auto") !== null;
}

function looksLikeNumberOrDate(c: string): boolean {
  const t = c.trim();
  return parseAmount(t) !== null || parseDate(t, "auto") !== null;
}

/** A line ruled under a header: every filled cell is a run of one mark (asterisks, dashes, equals signs, underscores). */
function isRuleRow(row: readonly string[]): boolean {
  const filled = row.filter((c) => !isBlank(c));
  return filled.length > 0 && filled.every((c) => /^([*\-=_])\1+$/.test(c.trim()));
}

/**
 * A line of a details block ("Name: | A B HOLDER | Branch Name: | Sample Branch"): labels ending in a colon, each with its
 * value beside it. A header whose own names end in colons has no values among them, and one whose first name alone ends in a
 * colon has more names after it than a label has values: both are still headers.
 */
function isLabelledRow(row: readonly string[]): boolean {
  const filled = row.filter((c) => !isBlank(c));
  if (!/:\s*$/.test(filled[0] ?? "")) return false;
  const labels = filled.filter((c) => /:\s*$/.test(c)).length;
  const values = filled.length - labels;
  return values >= 1 && values <= labels;
}

/**
 * First non-empty row within `within` rows after `i`, or undefined. A line ruled under the header's columns (at least half as
 * many marks as the header has names) is passed over; a single rule across the page parts two blocks, and is what comes next.
 */
function nextFilledRow(cells: readonly (readonly string[])[], i: number, within = 2): readonly string[] | undefined {
  const columns = Math.max(2, Math.ceil(nonEmptyCount(cells[i] ?? []) / 2));
  let seen = 0;
  for (let j = i + 1; seen < within && j < cells.length; j++) {
    if (isRuleRow(cells[j]!) && nonEmptyCount(cells[j]!) >= columns) continue;
    seen++;
    if (nonEmptyCount(cells[j]!) > 0) return cells[j];
  }
  return undefined;
}

/**
 * Header-row heuristic for statements with preamble rows (holder name, address,
 * period…) before the real table.
 *
 * A row is the header when it has ≥3 non-empty cells, ≥60% of them non-numeric
 * text, and the next non-empty row (within two rows) looks like data: at least
 * half as many non-empty cells and at least one date cell. Bank rows leave the
 * debit *or* credit cell blank, so "at least as many cells" is deliberately not
 * required. A second pass accepts an amount cell instead of a date (tables
 * without dates, e.g. holdings). A row of a details block (labels ending in a
 * colon, each with its value) is never the header, and a line ruled under a
 * header's columns (asterisks, dashes) is passed over. Falls back to the first non-empty row.
 */
export function detectHeaderRow(cells: readonly (readonly string[])[]): number {
  const passes: ((c: string) => boolean)[] = [looksLikeDate, looksLikeNumberOrDate];
  for (const dataLike of passes) {
    for (let i = 0; i < cells.length - 1; i++) {
      const row = cells[i]!;
      const filled = row.filter((c) => !isBlank(c));
      if (filled.length < 3) continue;
      // a details block before the table pairs labels with values ("Address Last Update On: | 12/03/2022"): not a header
      if (isLabelledRow(row)) continue;
      const text = filled.filter(isTextCell).length;
      if (text / filled.length < 0.6) continue;
      const next = nextFilledRow(cells, i);
      if (!next) continue;
      // A wide header (≥5 named columns) is convincing on its own; its first data row may be a
      // sparse "Opening Balance" line (Zerodha ledger) with only a date and a balance.
      const minCells = filled.length >= 5 ? 2 : Math.max(2, Math.ceil(filled.length / 2));
      if (nonEmptyCount(next) < minCells) continue;
      if (!next.some(dataLike)) continue;
      return i;
    }
  }
  const first = cells.findIndex((r) => nonEmptyCount(r) > 0);
  return first < 0 ? 0 : first;
}

/** Trim, collapse whitespace, name blanks `col_<n>`, suffix duplicates ` (2)`, ` (3)`… */
export function normaliseHeaders(raw: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((h, i) => {
    let name = h.replace(/\s+/g, " ").trim();
    if (!name) name = `col_${i}`;
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    return n === 0 ? name : `${name} (${n + 1})`;
  });
}

/**
 * Build a Grid from a raw cell matrix: trims trailing blank rows, picks the header
 * row (given or detected), pads every row to the widest. Shared by every file type.
 */
export function gridFromCells(cells: readonly (readonly string[])[], headerRowOpt?: number, sheetNames?: string[]): Grid {
  const grid = toGrid(cells.map((r) => [...r]), headerRowOpt);
  if (sheetNames) grid.sheetNames = sheetNames;
  return grid;
}

function toGrid(cells: string[][], headerRowOpt: number | undefined): Grid {
  // Trim trailing all-empty rows.
  let end = cells.length;
  while (end > 0 && nonEmptyCount(cells[end - 1]!) === 0) end--;
  const body = cells.slice(0, end);

  if (body.length === 0) return { headers: [], rows: [], headerRow: 0 };

  const headerRow = headerRowOpt !== undefined ? Math.max(0, Math.min(headerRowOpt, body.length - 1)) : detectHeaderRow(body);
  const dataRows = body.slice(headerRow + 1);
  const width = Math.max(body[headerRow]!.length, ...dataRows.map((r) => r.length));

  const headerCells = [...body[headerRow]!];
  while (headerCells.length < width) headerCells.push("");
  const headers = normaliseHeaders(headerCells);

  const rows = dataRows.map((r) => {
    const out = r.slice(0, width);
    while (out.length < width) out.push("");
    return out;
  });
  const preamble = body.slice(0, headerRow).filter((r) => nonEmptyCount(r) > 0);
  return { headers, rows, headerRow, ...(preamble.length > 0 ? { preamble } : {}) };
}
