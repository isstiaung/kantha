// Helpers the readers share: cells and numbers, header lookup, loading a sheet, and the rows they build.
// Pure TS; no DB, no DOM.

import { Decimal, ZERO, type Dec } from "@/core/model/decimal";
import type { Grid } from "@/core/importers/types";
import { parseAmount } from "@/core/importers/generic/parse";
import { parseFile } from "@/core/importers/generic/parseFile";
import { loadGrid, isPdf } from "@/core/importers/loadGrid";
import type { ParseInput } from "./bespoke/types";

/** The number in a cell, with a unit written after it left out ("12.5GMS", "1,000.50 INR"). Signed; null when there is none. */
function numberIn(s: string): Dec | null {
  const m = s.replace(/[,\s]/g, "").match(/^([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)(?:[A-Za-z][A-Za-z0-9]*)?$/);
  if (!m) return parseAmount(s);
  // a spreadsheet writes a very large or small number as "1.25E+05"; Decimal reads that directly
  return /[eE]/.test(m[1]!) ? new Decimal(m[1]!) : parseAmount(m[1]!);
}

/** Positive magnitude from a cell; blanks and dashes → ZERO; junk → null. */
export function magnitude(cell: string | undefined): Dec | null {
  const t = (cell ?? "").trim();
  if (t === "" || /^[-–—]+$/.test(t)) return ZERO;
  return numberIn(t)?.abs() ?? null;
}

/** Signed Decimal from a cell; blank → ZERO; junk → null. */
export function signed(cell: string | undefined): Dec | null {
  const t = (cell ?? "").trim();
  if (t === "" || /^[-–—]+$/.test(t)) return ZERO;
  return numberIn(t);
}

// ---------------------------------------------------------------------------
// Grids and headers

function norm(h: string): string {
  return h.toLowerCase().replace(/[\s_()./-]+/g, " ").trim();
}

/** Case/space-insensitive header lookup: first header matching any alias (exact after normalisation, else prefix). */
export function findHeader(headers: readonly string[], aliases: readonly string[]): number {
  const normed = headers.map(norm);
  for (const a of aliases) {
    const na = norm(a);
    const exact = normed.indexOf(na);
    if (exact >= 0) return exact;
  }
  for (const a of aliases) {
    const na = norm(a);
    const i = normed.findIndex((h) => h.startsWith(na));
    if (i >= 0) return i;
  }
  return -1;
}

/** Header lookup by regex. */
export function findHeaderRe(headers: readonly string[], re: RegExp): number {
  return headers.findIndex((h) => re.test(h));
}

/** header → cell for every column of a row. */
export function rawOf(grid: Grid, cells: readonly string[]): Record<string, string> {
  const raw: Record<string, string> = {};
  grid.headers.forEach((h, j) => {
    raw[h] = cells[j] ?? "";
  });
  return raw;
}

export function cell(cells: readonly string[], i: number): string {
  return i < 0 ? "" : (cells[i] ?? "").trim();
}

export function isBlankRow(cells: readonly string[]): boolean {
  return cells.every((c) => c.trim() === "");
}

/** The caller's grid when given, else parse the file (PDFs go through the table extractor). */
export async function gridFor(input: ParseInput, opts: { sheet?: string | number } = {}): Promise<Grid> {
  if (input.grid && opts.sheet === undefined) return input.grid;
  if (isPdf(input.bytes, input.filename)) {
    const loaded = await loadGrid(input.bytes, input.filename, input.password !== undefined ? { password: input.password } : {});
    return loaded.grid;
  }
  return parseFile(input.bytes, input.filename, opts.sheet !== undefined ? { sheet: opts.sheet } : {});
}

/** Detection must never throw: a parser that cannot read the file simply is not its parser. */
export async function safeGrid(input: ParseInput): Promise<Grid | null> {
  try {
    return await gridFor(input);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------

/** Deterministic group id for legs of one economic event (a switch between schemes, a charge taken by redeeming units). */
export function groupIdFor(source: string, ...parts: string[]): string {
  return `${source}:${parts.join(":")}`;
}
