// Positioned PDF text → a cell matrix the generic mapper understands.
//
// Bank and card statements are one long table split across pages: a header row
// (repeated on every page) above rows whose long narrations wrap onto extra
// lines that carry no date and no amounts. This module recovers that table from
// text positions alone, so it needs no per-bank knowledge: column edges come
// from the header's word positions, and wrapped lines are folded back into the
// row above them.
//
// Nothing here is HDFC-specific. Bank-specific quirks belong in column-mapping
// presets, same as for XLS/CSV files.

import { parseAmount, parseDate } from "../generic/parse";
import type { PdfPage, PdfTextItem } from "./extract";

export interface PdfTableOptions {
  /**
   * Regex (flags "i") on a line's text that marks the end of the table on the
   * page it appears on; that line and everything below it on that page are dropped.
   * Default: statement-summary / total blocks.
   */
  stopPattern?: string;
  /** Lines matching this regex (flags "i") are dropped wherever they appear (page numbers, "continued…"). */
  noisePattern?: string;
}

export interface PdfTableResult {
  cells: string[][];
  /** Index into `cells` of the detected header row, or undefined when no table header was found. */
  headerRow: number | undefined;
  warnings: string[];
}

interface Line {
  y: number;
  fontSize: number;
  items: PdfTextItem[];
  /** All text joined with single spaces, for pattern tests. */
  text: string;
}

interface Fragment {
  x0: number;
  x1: number;
  text: string;
}

interface Column {
  x0: number;
  x1: number;
  header: string;
}

const DEFAULT_STOP = /^(statement\s+summary|summary\s+of|closing\s+summary|\*{3,}|end\s+of\s+(statement|report)|(grand\s+)?total\b)/i;
const DEFAULT_NOISE = /^(page\s*\d+(\s*(of|\/)\s*\d+)?|continued(\s+on\s+next\s+page)?\.{0,3}|\.{3,}|-{3,}|_{3,})$/i;

const HEADER_WORD_RE =
  /\b(date|dt|narration|description|particulars|details|remarks|transaction|chq|cheque|ref|reference|value|withdrawal|withdrawals|deposit|deposits|debit|debits|credit|credits|balance|bal|amount|amt|dr|cr|type|mode|branch|serial|sl|sr|s\.?no)\b/i;
const DATE_HEADER_RE = /\b(date|dt)\b/i;
const MONEY_HEADER_RE = /\b(withdrawal|withdrawals|deposit|deposits|debit|debits|credit|credits|balance|bal|amount|amt|dr|cr)\b/i;
/**
 * Footer-ish text that must never be folded into a transaction's narration. A line is a
 * "total" only when nothing but total vocabulary and figures follows the word ("Total",
 * "Total Purchases 6,735.00"): "TOTAL GAS STATION" is a merchant on a wrapped line.
 */
const NOT_CONTINUATION_RE =
  /^(statement\s+summary|opening\s+balance|closing\s+balance|(grand\s+|sub\s*)?total\b(\s*(:|debits?|credits?|withdrawals?|deposits?|amount|dues?|purchases?|payments?|spends?|charges?|count|balance|outstanding|[\d,.()-]+))*\s*$|dr\s+count|cr\s+count|generated|this\s+is\s+a|please|note[s:]|disclaimer|page\s*\d|\*|balance\s+(b\/f|c\/f|brought|carried))/i;
/**
 * A statement's wrap width is inferred from the longest wrapped cell. One short
 * sample ("UPI-PAYMENT TO", 14 chars) is a soft wrap at a space, not evidence of a
 * fixed-width cut: a length counts only when at least two wrapped lines reach it or it
 * is at least this many characters.
 */
const MIN_WRAP_LEN = 20;

function isDateLike(s: string): boolean {
  return parseDate(s.trim(), "auto") !== null;
}

function isAmountLike(s: string): boolean {
  const t = s.trim();
  return t !== "" && parseAmount(t) !== null && parseDate(t, "auto") === null;
}

// ---------------------------------------------------------------------------
// Lines

/** Group a page's items into lines by baseline, tolerance scaled to the font size. */
function groupLines(items: readonly PdfTextItem[]): Line[] {
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: Line[] = [];
  for (const it of sorted) {
    const last = lines[lines.length - 1];
    const tol = Math.max(1.5, 0.4 * Math.max(it.fontSize, last?.fontSize ?? 0));
    if (last && Math.abs(it.y - last.y) <= tol) {
      last.items.push(it);
    } else {
      lines.push({ y: it.y, fontSize: it.fontSize, items: [it], text: "" });
    }
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.fontSize = Math.max(...l.items.map((i) => i.fontSize));
    l.text = fragments(l, 0.5).map((f) => f.text).join(" ");
  }
  return lines;
}

/**
 * Merge a line's items into fragments: neighbours closer than `gapFactor × fontSize`
 * belong to the same run (a word space is ~0.25–0.3 em; a column gap is wider).
 * Items that touch (gap < 0.12 em) are joined without a space — pdf.js splits
 * runs at font changes and kerning pairs.
 */
function fragments(line: Line, gapFactor: number): Fragment[] {
  const out: Fragment[] = [];
  for (const it of line.items) {
    const last = out[out.length - 1];
    const gap = last ? it.x - last.x1 : Infinity;
    const em = Math.max(it.fontSize, line.fontSize, 1);
    if (last && gap < gapFactor * em) {
      last.text = gap < 0.12 * em ? last.text + it.str : `${last.text} ${it.str}`;
      last.x1 = Math.max(last.x1, it.x + it.width);
    } else {
      out.push({ x0: it.x, x1: it.x + it.width, text: it.str });
    }
  }
  for (const f of out) f.text = f.text.replace(/\s+/g, " ").trim();
  return out.filter((f) => f.text !== "");
}

// ---------------------------------------------------------------------------
// Header detection

function headerScore(line: Line): number {
  const frags = fragments(line, 0.5);
  if (frags.length < 3) return 0;
  if (frags.some((f) => isDateLike(f.text) || isAmountLike(f.text))) return 0;
  const words = frags.filter((f) => HEADER_WORD_RE.test(f.text)).length;
  if (words < 3) return 0;
  const hasDate = frags.some((f) => DATE_HEADER_RE.test(f.text));
  const hasMoney = frags.some((f) => MONEY_HEADER_RE.test(f.text));
  if (!hasDate || !hasMoney) return 0;
  return words + (hasDate ? 1 : 0) + (hasMoney ? 1 : 0);
}

/** The header's words joined, before any wrapped header words are absorbed: the signature of a repeated header. */
function rawLabel(line: Line): string {
  return fragments(line, 0.5)
    .map((f) => f.text)
    .join(" | ");
}

function headerLabel(header: readonly Fragment[]): string {
  return header.map((h) => h.text).join(" | ");
}

/**
 * A transaction-like line: a date, an amount and some other text (the narration).
 * A card statement's summary values ("14/03/2022 | 03/04/2022 | 26,677.50 | 2,000.00")
 * have no narration, so they do not count.
 */
function isTransactionLike(line: Line): boolean {
  let date = false;
  let amount = false;
  let other = false;
  for (const f of fragments(line, 0.5)) {
    if (isDateLike(f.text)) date = true;
    else if (isAmountLike(f.text)) amount = true;
    else other = true;
  }
  return date && amount && other;
}

/**
 * Header candidates on a page, best first: most transaction-like lines beneath it
 * (up to the next candidate), then the higher word score, then the higher position.
 * A card statement's summary block ("Statement Date | Payment Due Date | Total Dues |
 * Minimum Amount Due") scores exactly like a header and sits above the real one; only
 * the real one has transactions under it.
 */
function headerCandidates(lines: readonly Line[]): number[] {
  const scored = lines.map((l, i) => ({ i, score: headerScore(l) })).filter((c) => c.score > 0);
  const ranked = scored.map((c, k) => {
    const end = scored[k + 1]?.i ?? lines.length;
    let dataRows = 0;
    for (let j = c.i + 1; j < end; j++) if (isTransactionLike(lines[j]!)) dataRows++;
    return { ...c, dataRows };
  });
  ranked.sort((a, b) => b.dataRows - a.dataRows || b.score - a.score || a.i - b.i);
  return ranked.map((c) => c.i);
}

function overlaps(a: { x0: number; x1: number }, b: { x0: number; x1: number }): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1;
}

/**
 * Header words sometimes wrap ("Withdrawal" above "Amt."). A neighbouring line
 * with no data-like text whose every fragment sits under exactly one header
 * fragment is part of the header. Returns the header with those words appended,
 * or null when the line is not a header wrap.
 */
function absorbHeaderLine(header: readonly Fragment[], line: Line | undefined, maxGap: number, headerY: number): Fragment[] | null {
  if (!line) return null;
  if (Math.abs(line.y - headerY) > maxGap) return null;
  const frags = fragments(line, 0.5);
  if (frags.length === 0) return null;
  if (frags.some((f) => isDateLike(f.text) || isAmountLike(f.text))) return null;
  const targets: number[] = [];
  for (const f of frags) {
    const hits = header.map((h, i) => (overlaps(h, f) ? i : -1)).filter((i) => i >= 0);
    if (hits.length !== 1) return null;
    targets.push(hits[0]!);
  }
  const out = header.map((h) => ({ ...h }));
  frags.forEach((f, k) => {
    const h = out[targets[k]!]!;
    h.text = line.y < headerY ? `${f.text} ${h.text}` : `${h.text} ${f.text}`;
    h.x0 = Math.min(h.x0, f.x0);
    h.x1 = Math.max(h.x1, f.x1);
  });
  return out;
}

/**
 * The header at `hi` with wrapped header words absorbed from the lines below and
 * above it, plus the indices of the lines used. On the page that establishes the
 * layout every absorbable line is taken. Once the layout is `known`, the reading
 * that reproduces it wins: a wrapped narration that happens to start page 2 right
 * under the repeated header must stay a body line, not become a header word.
 */
function resolveHeader(lines: readonly Line[], hi: number, pitch: number, known: string | null): { header: Fragment[]; used: number[] } {
  const line = lines[hi]!;
  const base = fragments(line, 0.5);
  const maxGap = pitch * 1.5;
  const below = absorbHeaderLine(base, lines[hi + 1], maxGap, line.y);
  const above = absorbHeaderLine(base, lines[hi - 1], maxGap, line.y);
  const both = below ? absorbHeaderLine(below, lines[hi - 1], maxGap, line.y) : null;
  const none = { header: base, used: [] as number[] };
  const options = [
    none,
    below ? { header: below, used: [hi + 1] } : null,
    above ? { header: above, used: [hi - 1] } : null,
    both ? { header: both, used: [hi + 1, hi - 1] } : null,
  ];
  if (known !== null) {
    for (const o of options) if (o && headerLabel(o.header) === known) return o;
  }
  // Greedy: both neighbours, else the line below, else the line above, else the bare header.
  return options[3] ?? options[1] ?? options[2] ?? none;
}

function columnsFromHeader(header: readonly Fragment[]): Column[] {
  const sorted = [...header].sort((a, b) => a.x0 - b.x0);
  return sorted.map((h, i) => {
    const prev = sorted[i - 1];
    const next = sorted[i + 1];
    const x0 = prev ? (prev.x1 + h.x0) / 2 : -Infinity;
    const x1 = next ? (h.x1 + next.x0) / 2 : Infinity;
    return { x0, x1, header: h.text };
  });
}

/** Assign each item to the column it overlaps most; join a column's items. `leading[j]` says the cell began with a space. */
function lineToCells(line: Line, columns: readonly Column[]): { cells: string[]; leading: boolean[] } {
  const cells: string[] = columns.map(() => "");
  const leading: boolean[] = columns.map(() => false);
  const lastX1: number[] = columns.map(() => -Infinity);
  for (const it of line.items) {
    const x0 = it.x;
    const x1 = it.x + it.width;
    let best = -1;
    let bestOverlap = -1;
    columns.forEach((c, i) => {
      const o = Math.min(x1, c.x1) - Math.max(x0, c.x0);
      if (o > bestOverlap) {
        bestOverlap = o;
        best = i;
      }
    });
    if (best < 0) continue;
    const em = Math.max(it.fontSize, line.fontSize, 1);
    const gap = x0 - lastX1[best]!;
    const cur = cells[best]!;
    if (cur === "") leading[best] = /^\s/.test(it.str);
    cells[best] = cur === "" ? it.str : gap < 0.12 * em ? cur + it.str : `${cur} ${it.str}`;
    lastX1[best] = Math.max(lastX1[best]!, x1);
  }
  return { cells: cells.map((c) => c.replace(/\s+/g, " ").trim()), leading };
}

// ---------------------------------------------------------------------------

interface RowRecord {
  cells: string[];
  /** Per cell: the source text began with whitespace (a soft wrap, not a hard one). */
  leading: boolean[];
  page: number;
  y: number;
  pitch: number;
  /** All text of the line, for the stop pattern. */
  text: string;
  /** True for rows carrying a date (or an amount in a money column). */
  isData: boolean;
  /** True when a date sits in a date column and an amount in a money column: a plausible transaction. */
  isTransaction: boolean;
  /** A wrapped-narration line continuing the data row above it (decided before the stop pattern is tested). */
  wrap: boolean;
}

/**
 * Convert extracted pages into a cell matrix plus the header row index.
 *
 * - Page 1 lines above the table header are kept as single-cell preamble rows.
 * - On later pages everything above (and including) the repeated header is dropped.
 * - Lines matching `stopPattern` end the table for that page; a wrapped narration
 *   that happens to start with a stop word ("TOTAL GAS STATION") is not a stop.
 * - Wrapped narration lines (no date, nothing in the money columns, close below
 *   a data row, not footer-ish) are appended to the row above, cell by cell.
 */
export function pdfPagesToCells(pages: readonly PdfPage[], opts: PdfTableOptions = {}): PdfTableResult {
  const warnings: string[] = [];
  const stopRe = opts.stopPattern ? new RegExp(opts.stopPattern, "i") : DEFAULT_STOP;
  const noiseRe = opts.noisePattern ? new RegExp(opts.noisePattern, "i") : DEFAULT_NOISE;

  let columns: Column[] | null = null;
  let headerText: string | null = null;
  let rawHeaderText: string | null = null;
  const preamble: string[][] = [];
  const rows: RowRecord[] = [];

  /** Does `r` continue the row before it? `prev` is the last kept row (a data row or an earlier wrapped line). */
  const continuesRow = (r: RowRecord, prev: RowRecord | undefined, firstOnPage: boolean): boolean => {
    if (r.isData || !prev || !(prev.isData || prev.wrap)) return false;
    if (!r.cells.some((c) => c !== "")) return false;
    if (NOT_CONTINUATION_RE.test(r.cells.filter((c) => c !== "").join(" "))) return false;
    if (firstOnPage) return true; // first table line of a page continues the previous page's last row
    return r.y - prev.y <= r.pitch * 1.6;
  };

  for (const page of pages) {
    const lines = groupLines(page.items).filter((l) => !noiseRe.test(l.text));
    if (lines.length === 0) continue;

    // Typical line pitch on this page: median gap between consecutive lines.
    const gaps = lines.slice(1).map((l, i) => l.y - lines[i]!.y).filter((g) => g > 0.5).sort((a, b) => a - b);
    const pitch = gaps[Math.floor(gaps.length / 2)] ?? Math.max(lines[0]!.fontSize * 1.3, 8);

    const candidates = headerCandidates(lines);
    let hi = candidates[0] ?? -1;
    // Later pages: the repeated header is the candidate that reads like page 1's, however the others score.
    if (rawHeaderText !== null) hi = candidates.find((i) => rawLabel(lines[i]!) === rawHeaderText) ?? hi;
    const skip = new Set<number>();
    if (hi >= 0) {
      const { header, used } = resolveHeader(lines, hi, pitch, headerText);
      for (const u of used) skip.add(u);
      const text = headerLabel(header);
      if (columns === null) {
        columns = columnsFromHeader(header);
        headerText = text;
        rawHeaderText = rawLabel(lines[hi]!);
      } else if (text !== headerText) {
        // Later page with a different header: keep the first layout, note it.
        // Layout is fixed by the first header; later pages only confirm it.
        warnings.push(`Page ${page.pageNumber}: header differs from page 1 ("${text}"); using page 1 columns`);
      }
    } else if (columns === null) {
      // No header anywhere yet: keep lines as preamble.
      for (const l of lines) preamble.push([l.text]);
      continue;
    } else {
      hi = -1; // continuation page without a repeated header: every line is table body
    }

    const dateCols = columns.map((c, i) => (DATE_HEADER_RE.test(c.header) ? i : -1)).filter((i) => i >= 0);
    const moneyCols = columns.map((c, i) => (MONEY_HEADER_RE.test(c.header) ? i : -1)).filter((i) => i >= 0);

    // Bucket the page's body lines into the columns.
    const pageRows: RowRecord[] = [];
    lines.forEach((line, li) => {
      if (skip.has(li)) return;
      if (li <= hi) {
        if (page === pages[0] && li < hi) preamble.push([line.text]);
        return;
      }
      const { cells, leading } = lineToCells(line, columns!);
      const hasDate = dateCols.length ? dateCols.some((i) => isDateLike(cells[i]!)) : cells.some(isDateLike);
      const hasMoney = moneyCols.length ? moneyCols.some((i) => isAmountLike(cells[i]!)) : cells.some(isAmountLike);
      pageRows.push({ cells, leading, page: page.pageNumber, y: line.y, pitch, text: line.text, isData: hasDate || hasMoney, isTransaction: hasDate && hasMoney, wrap: false });
    });

    // Stop pattern and continuation flags, in reading order. A wrapped narration is never a
    // stop line; "Total 1,250.00" (amount in a money column) or "STATEMENT SUMMARY" still is.
    // The previous page's trailing footer line is dropped by the fold, so look past it.
    let prev = rows[rows.length - 1];
    if (prev && !prev.isData && !prev.wrap) prev = rows[rows.length - 2];
    for (const [k, r] of pageRows.entries()) {
      r.wrap = continuesRow(r, prev, k === 0);
      if (!r.wrap && stopRe.test(r.text)) {
        const dropped = pageRows.slice(k + 1).filter((d) => d.isTransaction).length;
        if (dropped > 0) warnings.push(`Page ${page.pageNumber}: table ended at "${r.text}"; ${dropped} transaction-like line(s) below it were dropped`);
        break;
      }
      rows.push(r);
      prev = r;
    }
  }

  if (columns === null) {
    warnings.push("No table header found in the PDF; the file is passed through as lines of text");
    return { cells: preamble, headerRow: undefined, warnings };
  }

  // Statements wrap long cells at a fixed character count. A cell that is exactly
  // that long was cut mid-word, so its continuation is glued on without a space;
  // anything shorter was cut at a space, which the trim removed, so one is restored.
  // The length that matters is the wrapped *source line's*, not the folded cell's,
  // so the third line of a soft wrap still gets its space.
  const wrapLen: number[] = columns.map(() => 0);
  const wrapHits: number[] = columns.map(() => 0);
  let lastSrc: string[] = columns.map(() => "");
  for (const r of rows) {
    if (r.wrap) {
      r.cells.forEach((c, j) => {
        if (c === "") return;
        const len = lastSrc[j]!.length;
        if (len > wrapLen[j]!) {
          wrapLen[j] = len;
          wrapHits[j] = 1;
        } else if (len === wrapLen[j]) wrapHits[j]!++;
        lastSrc[j] = c;
      });
    } else {
      lastSrc = [...r.cells];
    }
  }
  const trusted = wrapLen.map((len, j) => len > 0 && (wrapHits[j]! >= 2 || len >= MIN_WRAP_LEN));

  const folded: RowRecord[] = [];
  lastSrc = columns.map(() => "");
  rows.forEach((r, idx) => {
    const prev = folded[folded.length - 1];
    if (r.wrap && prev?.isData) {
      r.cells.forEach((c, j) => {
        if (c === "") return;
        const cur = prev.cells[j]!;
        const hardWrap = trusted[j]! && lastSrc[j]!.length >= wrapLen[j]! && !r.leading[j];
        prev.cells[j] = cur === "" ? c : hardWrap ? cur + c : `${cur} ${c}`;
        lastSrc[j] = c;
      });
      return;
    }
    // Non-data lines at the end of a page (footers, disclaimers) are dropped so a
    // narration that continues on the next page still folds into its row.
    const next = rows[idx + 1];
    const lastOnPage = next === undefined || next.page !== r.page;
    if (!r.isData && lastOnPage && folded.length > 0) return;
    folded.push({ ...r, cells: [...r.cells] });
    lastSrc = [...r.cells];
  });

  const headerCells = columns.map((c) => c.header);
  const cells = [...preamble, headerCells, ...folded.map((r) => r.cells)];
  return { cells, headerRow: preamble.length, warnings };
}
