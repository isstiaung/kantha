// Helpers the readers share: cells and numbers, header lookup, loading a sheet, and the rows they build.
// Pure TS; no DB, no DOM.

import { Decimal, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate, IsoTimestamp } from "@/core/model/dates";
import type { Grid } from "@/core/importers/types";
import { parseAmount, parseDate } from "@/core/importers/generic/parse";
import { parseFile } from "@/core/importers/generic/parseFile";
import { loadGrid, isPdf } from "@/core/importers/loadGrid";
import type { ParseInput } from "./bespoke/types";

// ---------------------------------------------------------------------------
// Timestamps

export interface ParsedTimestamp {
  /** UTC instant. */
  tradeAt: IsoTimestamp;
  /** Calendar date as the source wrote it (its local market day). */
  tradeDate: IsoDate;
}

const ISO_TS = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?$/i;
const DMY_TS = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?)?$/;
const DMMMY_TS = /^(\d{1,2})[ -]([A-Za-z]{3,9})[ -,]+(\d{4})(?:[ ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?)?$/;
const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function offsetMinutesOf(zone: string | undefined, fallback: number): number {
  if (!zone) return fallback;
  const z = zone.toUpperCase();
  if (z === "Z" || z === "UTC" || z === "GMT") return 0;
  const m = z.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!m) return fallback;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3]));
}

function hour12(h: number, ampm: string | undefined): number {
  if (!ampm) return h;
  const pm = ampm.toLowerCase() === "pm";
  if (h === 12) return pm ? 12 : 0;
  return pm ? h + 12 : h;
}

/**
 * Parse a source timestamp. `offsetMinutes` is the source's clock offset from UTC
 * (IST = 330) and is used only when the string carries no zone of its own.
 * Date-only strings are taken as midnight in that zone.
 */
export function parseTimestamp(s: string, offsetMinutes = 0): ParsedTimestamp | null {
  const t = s.trim();
  if (!t) return null;
  let y: number, mo: number, d: number, h = 0, mi = 0, sec = 0;
  let zone: string | undefined;
  let m = t.match(ISO_TS);
  if (m) {
    [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
    h = m[4] ? +m[4] : 0;
    mi = m[5] ? +m[5] : 0;
    sec = m[6] ? +m[6] : 0;
    zone = m[7];
  } else if ((m = t.match(DMY_TS))) {
    [d, mo, y] = [+m[1]!, +m[2]!, +m[3]!];
    h = m[4] ? hour12(+m[4], m[7]) : 0;
    mi = m[5] ? +m[5] : 0;
    sec = m[6] ? +m[6] : 0;
  } else if ((m = t.match(DMMMY_TS))) {
    const mon = MONTHS[m[2]!.slice(0, 3).toLowerCase()];
    if (!mon) return null;
    [d, mo, y] = [+m[1]!, mon, +m[3]!];
    h = m[4] ? hour12(+m[4], m[7]) : 0;
    mi = m[5] ? +m[5] : 0;
    sec = m[6] ? +m[6] : 0;
  } else {
    // Anything the generic date parser understands, at local midnight.
    const iso = parseDate(t, "auto");
    if (!iso) return null;
    [y, mo, d] = [+iso.slice(0, 4), +iso.slice(5, 7), +iso.slice(8, 10)];
  }
  const local = Date.UTC(y, mo - 1, d, h, mi, sec);
  if (Number.isNaN(local)) return null;
  const check = new Date(local);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  const off = offsetMinutesOf(zone, offsetMinutes);
  const utc = new Date(local - off * 60_000);
  return { tradeAt: utc.toISOString().replace(/\.000Z$/, "Z"), tradeDate: `${y}-${pad(mo)}-${pad(d)}` };
}

/** Source clock offsets. Indian sources write wall-clock IST. */
export const IST_OFFSET_MINUTES = 330;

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
