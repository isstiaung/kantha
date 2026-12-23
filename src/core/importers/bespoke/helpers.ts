// Shared plumbing for bespoke parsers: lazy, cached access to the file as a
// Grid or as PDF text; header matching; small Decimal/ref utilities.
// Pure TS — no Tauri/DOM. Everything a parser needs that is not source-specific.

import type { Dec } from "@/core/model/decimal";
import { parseAmount } from "../generic/parse";
import { parseFile } from "../generic/parseFile";
import { isPdf } from "../loadGrid";
import { extractPdfPages, primeExtractedPages, type PdfPage, type PdfTextItem } from "../pdf/extract";
import type { InstrumentRef } from "../toTransactions";
import type { Grid } from "../types";
import type { ParseInput, ParseResult } from "./types";

// ---------------------------------------------------------------------------
// File access (cached per byte buffer so detect() and parse() do the work once)

/** Grids per byte buffer, keyed by the header row used (-1 = auto-detected). */
const gridCache = new WeakMap<Uint8Array, Map<number, Grid>>();
const pdfCache = new WeakMap<Uint8Array, Map<string, Promise<PdfPage[]>>>();

export function isPdfInput(input: ParseInput): boolean {
  return isPdf(input.bytes, input.filename);
}

/** Headers a parser needs; `min` of them must be present for a row to count as the header (default: all). */
export interface HeaderSpec {
  required: readonly (string | RegExp)[];
  min?: number;
}

function matchesSpec(cells: readonly string[], spec: HeaderSpec): boolean {
  const need = spec.min ?? spec.required.length;
  let n = 0;
  for (const c of spec.required) if (findColumn(cells, [c]) >= 0) n++;
  return n >= need;
}

/** The file's grid with the given row as its header (0: everything from the top, title block included); memoised per file. */
export function gridAt(input: ParseInput, headerRow: number): Grid | null {
  return isPdfInput(input) ? null : parseCached(input, headerRow);
}

function parseCached(input: ParseInput, headerRow: number | undefined): Grid {
  let byRow = gridCache.get(input.bytes);
  if (!byRow) {
    byRow = new Map();
    gridCache.set(input.bytes, byRow);
  }
  const key = headerRow ?? -1;
  let g = byRow.get(key);
  if (!g) {
    g = parseFile(input.bytes, input.filename, headerRow === undefined ? {} : { headerRow });
    byRow.set(key, g);
  }
  return g;
}

/**
 * The tabular view of a CSV/XLS(X) input; null for PDFs. Uses the UI's grid when
 * provided. With a `HeaderSpec`, a grid whose headers do not match is re-read with
 * the header row located by vocabulary: statement exports open with a title block
 * ("Ledger", "Client ID …") and the generic header heuristic can miss the real
 * header when the first data row is sparse (Zerodha's "Opening Balance" line).
 */
export function gridFor(input: ParseInput, spec?: HeaderSpec): Grid | null {
  if (isPdfInput(input)) return null;
  const base = input.grid ?? parseCached(input, undefined);
  if (!spec || matchesSpec(base.headers, spec)) return base;
  const limit = Math.min(base.rows.length, 60);
  for (let i = 0; i < limit; i++) {
    if (matchesSpec(base.rows[i]!, spec)) return parseCached(input, base.headerRow + 1 + i);
  }
  return base;
}

/**
 * Positioned text of every page. Throws `PdfPasswordError` when encrypted and the
 * password is missing or wrong — the UI catches it, prompts, and retries. The
 * (bytes, password) → pages promise is memoised so several PDF parsers probing the
 * same file in `detectParser` extract once.
 */
export function pdfPagesFor(input: ParseInput): Promise<PdfPage[]> {
  let byPassword = pdfCache.get(input.bytes);
  if (!byPassword) {
    byPassword = new Map();
    pdfCache.set(input.bytes, byPassword);
  }
  const key = input.password ?? "";
  let p = byPassword.get(key);
  if (!p) {
    p = extractPdfPages(input.bytes, input.password !== undefined ? { password: input.password } : {});
    byPassword.set(key, p);
  }
  return p;
}

/**
 * Pages already in hand for these bytes: the parsers that read `input` find them without opening anything. For a caller that
 * holds a file's text and not the file (a masked layout a reader is fitted to and checked against).
 */
export function primePdfPages(input: ParseInput, pages: PdfPage[]): void {
  pdfCache.set(input.bytes, new Map([[input.password ?? "", Promise.resolve(pages)]]));
  primeExtractedPages(input.bytes, pages, input.password);
}

// ---------------------------------------------------------------------------
// PDF text → lines

export interface TextLine {
  page: number;
  y: number;
  text: string;
  items: PdfTextItem[];
}

/**
 * Group a page's items into reading-order lines. Items on the same baseline
 * (tolerance scaled to font size) form one line; neighbouring items that
 * touch are glued, others are joined with a single space.
 */
export function pageLines(page: PdfPage): TextLine[] {
  const sorted = [...page.items].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: TextLine[] = [];
  for (const it of sorted) {
    const last = lines[lines.length - 1];
    const tol = Math.max(1.5, 0.4 * Math.max(it.fontSize, last?.items[0]?.fontSize ?? 0));
    if (last && Math.abs(it.y - last.y) <= tol) last.items.push(it);
    else lines.push({ page: page.pageNumber, y: it.y, text: "", items: [it] });
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    let text = "";
    let lastX1 = -Infinity;
    for (const it of l.items) {
      const em = Math.max(it.fontSize, 1);
      const gap = it.x - lastX1;
      if (text === "") text = it.str;
      else text += gap < 0.12 * em ? it.str : ` ${it.str}`;
      lastX1 = Math.max(lastX1, it.x + it.width);
    }
    l.text = text.replace(/\s+/g, " ").trim();
  }
  return lines.filter((l) => l.text !== "");
}

export function allLines(pages: readonly PdfPage[]): TextLine[] {
  return pages.flatMap(pageLines);
}

/** Plain text of the first `n` pages, for detection markers. */
export function pagesText(pages: readonly PdfPage[], n = 1): string {
  return pages
    .slice(0, n)
    .flatMap(pageLines)
    .map((l) => l.text)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Headers

/** Header text normalised for matching: lower-case, punctuation → space, collapsed. "Price (USD)" → "price usd". */
export function normHeader(h: string): string {
  return h
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, " ")
    .trim();
}

/**
 * Index of the first header matching any candidate (in candidate order, so put the
 * most specific first). A string candidate must equal the normalised header; a
 * RegExp is tested against it.
 */
export function findColumn(headers: readonly string[], candidates: readonly (string | RegExp)[]): number {
  const norm = headers.map(normHeader);
  for (const c of candidates) {
    const i = typeof c === "string" ? norm.indexOf(c) : norm.findIndex((h) => c.test(h));
    if (i >= 0) return i;
  }
  return -1;
}

export function cellAt(row: readonly string[], i: number): string {
  return i < 0 ? "" : (row[i] ?? "").trim();
}

/** header → cell for every column, the `CanonicalRow.raw` contract. */
export function rawOf(grid: Grid, row: readonly string[]): Record<string, string> {
  const raw: Record<string, string> = {};
  grid.headers.forEach((h, i) => {
    raw[h] = row[i] ?? "";
  });
  return raw;
}

export function isBlankRow(row: readonly string[]): boolean {
  return row.every((c) => c.trim() === "");
}

// ---------------------------------------------------------------------------
// Values

/** Decimal from a cell; null when the cell is empty or not a number. */
export function dec(s: string | undefined): Dec | null {
  if (s === undefined) return null;
  return parseAmount(s);
}

/** Stable identity of an instrument reference, for de-duplicating `instrumentsSeen`. */
export function refKey(ref: InstrumentRef): string {
  if (ref.isin) return `isin:${ref.isin.toUpperCase()}`;
  if (ref.symbol) return `symbol:${ref.symbol.toUpperCase()}`;
  return `name:${(ref.name ?? "").trim().toLowerCase()}`;
}

/** Distinct refs by `refKey`, first occurrence wins but later ones fill in missing fields. */
export function uniqueRefs(refs: Iterable<InstrumentRef>): InstrumentRef[] {
  const out = new Map<string, InstrumentRef>();
  for (const r of refs) {
    const k = refKey(r);
    const cur = out.get(k);
    if (!cur) out.set(k, { ...r });
    else {
      if (!cur.symbol && r.symbol) cur.symbol = r.symbol;
      if (!cur.isin && r.isin) cur.isin = r.isin;
      if (!cur.name && r.name) cur.name = r.name;
    }
  }
  return [...out.values()];
}

export function emptyResult(): ParseResult {
  return { rows: [], warnings: [], checkpoints: [], instrumentsSeen: [] };
}

/** Finish a result: dedupe instruments from rows + checkpoints. */
export function finishResult(r: ParseResult): ParseResult {
  const refs: InstrumentRef[] = [];
  for (const row of r.rows) if (row.instrumentRef) refs.push(row.instrumentRef);
  for (const c of r.checkpoints) if (c.instrumentRef) refs.push(c.instrumentRef);
  for (const i of r.reportedIncome ?? []) refs.push(i.instrumentRef);
  for (const l of r.lots ?? []) refs.push(l.instrumentRef);
  r.instrumentsSeen = uniqueRefs(refs);
  return r;
}

/** Add months to an ISO date, clamping the day to the target month's length (31 Jan + 1 → 28/29 Feb). */
export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}
