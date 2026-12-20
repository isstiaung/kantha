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
   * Header signatures of the presets that fit the account. A header candidate carrying
   * every word of one signature wins the page even with no rows beneath it, and a header word
   * printed too close to its neighbour to separate ("Chq No. Withdrawal") is split where a
   * signature word ends.
   */
  preferHeaders?: readonly (readonly string[])[];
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
  /** Span of the header word itself; the column may extend beyond it. */
  hx0: number;
  hx1: number;
  x0: number;
  x1: number;
  header: string;
}

const DEFAULT_STOP = /^(statement\s+summary|summary\s+of|closing\s+summary|\*{3,}|end\s+of\s+(statement|report)|(grand\s+)?total\b)/i;
const DEFAULT_NOISE = /^(page\s*\d+(\s*(of|\/)\s*\d+)?|continued(\s+on\s+next\s+page)?\.{0,3}|\.{3,}|-{3,}|_{3,})$/i;

const HEADER_WORD_RE =
  /\b(date|dt|narration|description|particulars|details|remarks|transaction|chq|cheque|ref|reference|value|withdrawal|withdrawals|deposit|deposits|debit|debits|credit|credits|balance|bal|amount|amt|dr|cr|type|mode|branch|serial|sl|sr|s\.?no)\b/i;
const DATE_HEADER_RE = /\b(date|dt)\b/i;
const NARRATION_HEADER_RE = /narration|description|particulars|details|remarks|transaction/i;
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

/**
 * A bank that masks UPI handles prints them as runs of asterisks ("UPI-SHOP-******0042@SMPLPY"), and a narration wrapped
 * at a fixed width can begin a line with the tail of such a run ("******.ABC@SMPLBANK-…"). That line is narration: neither
 * a footnote ("*Closing balance includes…") nor a rule that ends the table ("*** End of statement ***", "*****").
 * `above` is the line it would continue: one asterisk at the start is a mask only when the mask began on that line.
 */
/**
 * A line with its numbers taken out, to recognise page furniture that only counts up ("Page No .: 2 Statement of account").
 * A line with no words is left as it is: a bare "19" (a date's year wrapped under it) is not every other bare number.
 */
function unnumbered(text: string): string {
  return /[A-Za-z]{3}/.test(text) ? text.replace(/\d+/g, "#") : text;
}

function startsMasked(text: string, above?: string): boolean {
  if (/^\*+\s*end\b/i.test(text)) return false;
  if (/^\*{2,}[^\s*]/.test(text)) return true;
  return above !== undefined && /\*$/.test(above.trimEnd()) && /^\*[^\s*]/.test(text);
}

function isDateLike(s: string): boolean {
  const t = s.trim();
  // a bare number is a figure or a wrapped year ("14 Feb" / "2031"), never a date on its own
  if (/^\d+$/.test(t)) return false;
  return parseDate(t, "auto") !== null;
}

function isAmountLike(s: string): boolean {
  const t = s.trim();
  return t !== "" && parseAmount(t) !== null && parseDate(t, "auto") === null;
}

// ---------------------------------------------------------------------------
// Typed runs

interface Piece {
  str: string;
  x: number;
  width: number;
}

/**
 * Some generators (Axis) emit "date narration" and "deposit balance" as one text run, which no
 * gap can separate. A run is split only where the pieces are typed values: a leading date, or
 * nothing but amounts. Free text is never split, so a long narration that reaches under the next
 * column stays whole. Positions come from the run's average character width; the first piece
 * keeps the run's left edge and the last its right edge. Null when there is nothing to split.
 */
function typedPieces(str: string, x: number, width: number): Piece[] | null {
  const tokens: { text: string; start: number; end: number }[] = [];
  for (const m of str.matchAll(/\S+/g)) tokens.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  if (tokens.length < 2) return null;
  let cuts: number[];
  if (tokens.every((t) => isAmountLike(t.text))) cuts = tokens.map((_, i) => i).slice(1);
  else if (isDateLike(tokens[0]!.text) && !isDateLike(str)) cuts = [1];
  else return null;
  const cw = width / str.length;
  const bounds = [0, ...cuts, tokens.length];
  const pieces: Piece[] = [];
  for (let b = 0; b + 1 < bounds.length; b++) {
    const first = tokens[bounds[b]!]!;
    const last = tokens[bounds[b + 1]! - 1]!;
    const x0 = b === 0 ? x : x + cw * first.start;
    const x1 = b + 2 === bounds.length ? x + width : x + cw * last.end;
    pieces.push({ str: str.slice(first.start, last.end), x: x0, width: x1 - x0 });
  }
  return pieces;
}

/** A line's items with every run that crosses a column boundary split into its typed pieces. */
function splitRuns(line: Line, columns: readonly Column[]): PdfTextItem[] {
  const out: PdfTextItem[] = [];
  for (const it of line.items) {
    const x1 = it.x + it.width;
    const em = Math.max(it.fontSize, line.fontSize, 1);
    const spanned = columns.filter((c) => Math.min(x1, c.x1) - Math.max(it.x, c.x0) > 0.5 * em).length;
    const pieces = spanned >= 2 ? typedPieces(it.str, it.x, it.width) : null;
    if (!pieces) {
      out.push(it);
      continue;
    }
    for (const p of pieces) out.push({ ...it, str: p.str, x: p.x, width: p.width });
  }
  return out;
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
/** Same normalisation as the preset matcher: case, spaces, dots and footnote stars do not count. */
function normHeader(h: string): string {
  return h.toLowerCase().replace(/[\s.*]+/g, "");
}

function matchesSignature(texts: readonly string[], prefer: readonly (readonly string[])[] | undefined): boolean {
  if (!prefer || prefer.length === 0) return false;
  const present = new Set(texts.map(normHeader));
  return prefer.some((sig) => sig.length > 0 && sig.every((h) => present.has(normHeader(h))));
}

/**
 * Header words printed too close to separate by gap ("Chq No. Withdrawal" at 0.2 em) are split
 * where a signature word begins or ends; a fragment that is itself a signature word stays whole.
 */
function splitHeaderWords(header: readonly Fragment[], prefer: readonly (readonly string[])[] | undefined): Fragment[] {
  if (!prefer || prefer.length === 0) return [...header];
  // a header that already carries a signature is read as printed: "Posting Date" is one word
  if (matchesSignature(header.map((h) => h.text), prefer)) return [...header];
  const words = new Set(prefer.flat().map(normHeader));
  const vocabulary = (s: string) => s.length <= 16 && s.trim().split(/\s+/).length <= 2 && HEADER_WORD_RE.test(s);
  const out: Fragment[] = [];
  for (const f of header) {
    if (!/\s/.test(f.text) || words.has(normHeader(f.text))) {
      out.push(f);
      continue;
    }
    const cw = (f.x1 - f.x0) / f.text.length;
    let cut = -1;
    for (const m of f.text.matchAll(/\s+/g)) {
      const left = f.text.slice(0, m.index);
      const right = f.text.slice(m.index + m[0].length);
      // one side a signature word, the other a header word of its own ("Chq No." | "Withdrawal")
      if ((words.has(normHeader(left)) && vocabulary(right)) || (words.has(normHeader(right)) && vocabulary(left))) {
        cut = m.index;
        break;
      }
    }
    if (cut < 0) {
      out.push(f);
      continue;
    }
    const left = f.text.slice(0, cut).trim();
    const right = f.text.slice(cut).trim();
    const split = f.x0 + cw * cut;
    out.push({ x0: f.x0, x1: split, text: left }, { x0: f.x1 - cw * right.length, x1: f.x1, text: right });
  }
  // only a split that completes a signature is believed
  return matchesSignature(out.map((h) => h.text), prefer) ? out : [...header];
}

function isTransactionLike(line: Line): boolean {
  let date = false;
  let amount = false;
  let other = false;
  const classify = (text: string) => {
    if (isDateLike(text)) date = true;
    else if (isAmountLike(text)) amount = true;
    else other = true;
  };
  for (const f of fragments(line, 0.5)) {
    // A glued "date narration" or "amount amount" run counts by its typed pieces.
    const pieces = typedPieces(f.text, f.x0, f.x1 - f.x0);
    if (pieces) for (const p of pieces) classify(p.str);
    else classify(f.text);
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
function linePreferred(line: Line, prefer: PdfTableOptions["preferHeaders"]): boolean {
  return matchesSignature(fragments(line, 0.5).map((f) => f.text), prefer);
}

export interface HeaderCandidate {
  /** Line index on the page. */
  i: number;
  label: string;
  score: number;
  dataRows: number;
  /** Rows, then its own stop line. */
  complete: boolean;
  /** Carries every word of a preferred signature. */
  preferred: boolean;
  /** Incomplete, and its rows run to the foot of the page. */
  runsToEnd: boolean;
}

/** Every header-like line on a page with what sits beneath it; computed once per page. */
function candidateStats(lines: readonly Line[], stopRe: RegExp, prefer: PdfTableOptions["preferHeaders"]): HeaderCandidate[] {
  const scored = lines.map((l, i) => ({ i, score: headerScore(l) })).filter((c) => c.score > 0);
  return scored.map((c, k) => {
    const end = scored[k + 1]?.i ?? lines.length;
    let dataRows = 0;
    let complete = false;
    let lastData = -1;
    for (let j = c.i + 1; j < end; j++) {
      const l = lines[j]!;
      if (isTransactionLike(l)) {
        dataRows++;
        lastData = j;
      } else if (dataRows > 0 && stopRe.test(l.text) && !startsMasked(l.text)) complete = true;
    }
    const runsToEnd = dataRows > 0 && !complete && end === lines.length && lastData >= lines.length - 3;
    return { i: c.i, label: rawLabel(lines[c.i]!), score: c.score, dataRows, complete: complete && dataRows > 0, preferred: linePreferred(lines[c.i]!, prefer), runsToEnd };
  });
}

/**
 * Best header first. A statement can hold several tables (savings, forex card, deposits): a
 * header that fits the account's presets wins outright; else the first table that is complete
 * (rows, then its own stop line) beats a later one however many rows it has, unless that one is
 * still going (runs to the page foot, or repeats its header on a later page); else the most
 * rows beneath.
 */
function rankCandidates(stats: readonly HeaderCandidate[], laterLabels: ReadonlySet<string>): number[] {
  const continues = (c: HeaderCandidate) => c.dataRows > 0 && !c.complete && (c.runsToEnd || laterLabels.has(c.label));
  return [...stats]
    .sort((a, b) => {
      if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
      if (a.complete && b.complete) return a.i - b.i;
      if (a.preferred && b.preferred) {
        // Both carry the wanted signature (Axis: the savings table and the Forex card table share
        // every word): the one that is complete is the table, however many rows the other one has.
        if (a.complete !== b.complete) return a.complete ? -1 : 1;
      } else {
        if (a.complete && !b.complete && !continues(b)) return -1;
        if (b.complete && !a.complete && !continues(a)) return 1;
      }
      return b.dataRows - a.dataRows || b.score - a.score || a.i - b.i;
    })
    .map((c) => c.i);
}

/** Diagnostics: every page's header candidates with the facts the ranking uses. */
export function pdfHeaderCandidates(pages: readonly PdfPage[], opts: PdfTableOptions = {}): HeaderCandidate[][] {
  const stopRe = opts.stopPattern ? new RegExp(opts.stopPattern, "i") : DEFAULT_STOP;
  const noiseRe = opts.noisePattern ? new RegExp(opts.noisePattern, "i") : DEFAULT_NOISE;
  return pages.map((page) => candidateStats(groupLines(page.items).filter((l) => !noiseRe.test(l.text)), stopRe, opts.preferHeaders));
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
function absorbHeaderLine(header: readonly Fragment[], line: Line | undefined, maxGap: number, headerY: number, headerFontSize: number, prefer?: PdfTableOptions["preferHeaders"]): Fragment[] | null {
  if (!line) return null;
  if (Math.abs(line.y - headerY) > maxGap) return null;
  // A wrapped header word shares the header's type size; a section title ("Summary") is larger.
  if (Math.abs(line.fontSize - headerFontSize) > 0.15 * headerFontSize) return null;
  const frags = fragments(line, 0.5);
  if (frags.length === 0) return null;
  if (frags.some((f) => isDateLike(f.text) || isAmountLike(f.text))) return null;
  // Labels and values ("UPI ID:", an e-mail address) are never header words.
  if (frags.some((f) => /[@:]/.test(f.text))) return null;
  const targets: (number | null)[] = [];
  for (const f of frags) {
    const hits = header.map((h, i) => (overlaps(h, f) ? i : -1)).filter((i) => i >= 0);
    if (hits.length > 1) return null;
    targets.push(hits.length === 1 ? hits[0]! : null);
  }
  // Words over no column are columns of their own ("Account No. | Branch" above "No | Amount"), but
  // only when the line reads as a header: most of it sits over columns and the rest is header
  // vocabulary, or the two lines together carry a signature the caller prefers.
  const extras = frags.filter((_, k) => targets[k] === null);
  if (extras.length > 0) {
    const hitCount = frags.length - extras.length;
    const vocabulary = hitCount >= 2 && extras.every((f) => HEADER_WORD_RE.test(f.text));
    const joined = frags.map((f, k) => {
      const t = targets[k];
      if (t === null || t === undefined) return "";
      return line.y < headerY ? `${f.text} ${header[t]!.text}` : `${header[t]!.text} ${f.text}`;
    });
    const signature = matchesSignature([...header.map((h) => h.text), ...frags.map((f) => f.text), ...joined], prefer);
    if (!vocabulary && !signature) return null;
  }
  const out = header.map((h) => ({ ...h }));
  frags.forEach((f, k) => {
    const t = targets[k];
    if (t === null || t === undefined) {
      out.push({ x0: f.x0, x1: f.x1, text: f.text });
      return;
    }
    const h = out[t]!;
    h.text = line.y < headerY ? `${f.text} ${h.text}` : `${h.text} ${f.text}`;
    h.x0 = Math.min(h.x0, f.x0);
    h.x1 = Math.max(h.x1, f.x1);
  });
  out.sort((a, b) => a.x0 - b.x0);
  return out;
}

/**
 * The header at `hi` with wrapped header words absorbed from the lines below and
 * above it, plus the indices of the lines used. On the page that establishes the
 * layout every absorbable line is taken. Once the layout is `known`, the reading
 * that reproduces it wins: a wrapped narration that happens to start page 2 right
 * under the repeated header must stay a body line, not become a header word.
 */
function resolveHeader(lines: readonly Line[], hi: number, pitch: number, known: string | null, prefer: PdfTableOptions["preferHeaders"]): { header: Fragment[]; used: number[] } {
  const line = lines[hi]!;
  const base = splitHeaderWords(fragments(line, 0.5), prefer);
  const maxGap = pitch * 1.5;
  // The line under the header may be the top of the first row's centred cell: it then sits
  // nearer the data line below it than the header, and is not short header vocabulary.
  const under = lines[hi + 1];
  const after = lines[hi + 2];
  const rowTop =
    under !== undefined &&
    after !== undefined &&
    after.y - under.y < under.y - line.y &&
    fragments(after, 0.5).some((f) => isDateLike(f.text) || isAmountLike(f.text)) &&
    !fragments(under, 0.5).every((f) => f.text.length <= 16 && f.text.split(/\s+/).length <= 2 && HEADER_WORD_RE.test(f.text));
  const below = rowTop ? null : absorbHeaderLine(base, lines[hi + 1], maxGap, line.y, line.fontSize, prefer);
  const above = absorbHeaderLine(base, lines[hi - 1], maxGap, line.y, line.fontSize, prefer);
  const both = below ? absorbHeaderLine(below, lines[hi - 1], maxGap, line.y, line.fontSize, prefer) : null;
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
    return { x0, x1, hx0: h.x0, hx1: h.x1, header: h.text };
  });
}

/**
 * Amounts are right-aligned, and a column is often wider than its header word: a short "0.00"
 * placeholder in Deposits can end past the midpoint to the Balance header and be read as the
 * balance. Learn each money column's right edge from the amounts that sit confidently
 * inside it (≥ 70% overlap) and extend the column to that edge, as long as it stays short of the
 * next header word.
 */
function refineColumns(columns: readonly Column[], lines: readonly Line[]): Column[] {
  const amounts: { x0: number; x1: number }[] = [];
  let em = 1;
  for (const line of lines) {
    em = Math.max(em, line.fontSize);
    for (const it of splitRuns(line, columns)) if (isAmountLike(it.str)) amounts.push({ x0: it.x, x1: it.x + it.width });
  }
  // Amounts sharing a right edge share a column; the widest of them says which column that is,
  // since a wide figure cannot be mistaken for its neighbour the way "0.00" can.
  amounts.sort((a, b) => a.x1 - b.x1);
  const edge = columns.map(() => -Infinity);
  let k = 0;
  while (k < amounts.length) {
    let end = k + 1;
    while (end < amounts.length && amounts[end]!.x1 - amounts[end - 1]!.x1 <= 1.5) end++;
    const cluster = amounts.slice(k, end);
    const widest = cluster.reduce((w, a) => (a.x1 - a.x0 > w.x1 - w.x0 ? a : w));
    let best = -1;
    let bestOverlap = 0;
    columns.forEach((c, i) => {
      const o = Math.min(widest.x1, c.x1) - Math.max(widest.x0, c.x0);
      if (o > bestOverlap && MONEY_HEADER_RE.test(c.header) && !DATE_HEADER_RE.test(c.header)) {
        bestOverlap = o;
        best = i;
      }
    });
    if (best >= 0) edge[best] = Math.max(edge[best]!, cluster[cluster.length - 1]!.x1);
    k = end;
  }
  const out = columns.map((c) => ({ ...c }));
  for (let i = 0; i + 1 < out.length; i++) {
    const want = edge[i]! + 0.25 * em;
    const next = out[i + 1]!;
    if (want > out[i]!.x1 && want < next.hx0) {
      out[i]!.x1 = want;
      next.x0 = want;
    }
  }
  return out;
}

/**
 * A narration is left-aligned and usually starts well left of its header word, hard against the date: "26/10/26" ends at
 * 67 and the narration begins at 68 while the headers sit at 40 and 144. The midpoint between the header words then leaves
 * a short wrapped tail ("RED", "PI") wholly inside the date column. Learn where the text column right of a date column
 * really begins from the lines that carry a date: the boundary goes between the dates' right edge and the text's left edge.
 * Returns the boundary and the text's left edge per date-column index; nothing for a pair with no evidence.
 */
function textEdges(columns: readonly Column[], lines: readonly Line[]): Map<number, { edge: number; left: number }> {
  const out = new Map<number, { edge: number; left: number }>();
  for (let i = 0; i + 1 < columns.length; i++) {
    const date = columns[i]!;
    const text = columns[i + 1]!;
    if (!DATE_HEADER_RE.test(date.header) || DATE_HEADER_RE.test(text.header) || !NARRATION_HEADER_RE.test(text.header)) continue;
    let dateRight = -Infinity;
    let textLeft = Infinity;
    let em = 1;
    for (const line of lines) {
      const items = splitRuns(line, columns).sort((a, b) => a.x - b.x);
      const di = items.findIndex((it) => isDateLike(it.str) && it.x < date.x1 && it.x + it.width > date.x0);
      const next = di >= 0 ? items[di + 1] : undefined;
      // the piece right after the date, when it is text that starts no later than the text column's own header word ends
      if (!next || isDateLike(next.str) || isAmountLike(next.str) || next.x >= text.hx1) continue;
      dateRight = Math.max(dateRight, items[di]!.x + items[di]!.width);
      textLeft = Math.min(textLeft, next.x);
      em = Math.max(em, line.fontSize);
    }
    if (!Number.isFinite(textLeft) || dateRight - textLeft > em) continue;
    out.set(i, { edge: dateRight < textLeft ? (dateRight + textLeft) / 2 : textLeft - 0.01, left: textLeft });
  }
  return out;
}

/** Assign each item to the column it overlaps most; join a column's items. `leading[j]` says the cell began with a space. */
function lineToCells(line: Line, columns: readonly Column[]): { cells: string[]; leading: boolean[]; right: number[] } {
  const cells: string[] = columns.map(() => "");
  const leading: boolean[] = columns.map(() => false);
  const lastX1: number[] = columns.map(() => -Infinity);
  for (const it of splitRuns(line, columns)) {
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
  return { cells: cells.map((c) => c.replace(/\s+/g, " ").trim()), leading, right: lastX1 };
}

// ---------------------------------------------------------------------------

interface RowRecord {
  cells: string[];
  /** Per cell: the source text began with whitespace (a soft wrap, not a hard one). */
  leading: boolean[];
  /** Per cell: right edge of its text on the page (−∞ when empty); a wrapped line that reaches the column's full width was cut mid-word. */
  right: number[];
  /** Font size of the line, for width tolerances. */
  em: number;
  page: number;
  y: number;
  pitch: number;
  /** All text of the line, for the stop pattern. */
  text: string;
  /** Left edge of the line's first piece of text. */
  x: number;
  /** True for rows carrying a date (or an amount in a money column). */
  isData: boolean;
  /** True when a date sits in a date column and an amount in a money column: a plausible transaction. */
  isTransaction: boolean;
  /** A wrapped-narration line continuing the data row above it (decided before the stop pattern is tested). */
  wrap: boolean;
  /** The line scored as a table header (another table may start here). */
  isHeader?: boolean;
  /**
   * A wrapped-narration line that belongs to the data row *below* it: HDFC centres the date and
   * amounts vertically in a multi-line cell, so the first narration line sits above the date line.
   */
  prefix?: boolean;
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
/** Every line's text, page by page, in reading order (noise lines dropped): for parsers that read a statement's prose and summary blocks rather than its table. */
export function pdfPageLines(pages: readonly PdfPage[]): string[][] {
  return pages.map((p) => groupLines(p.items).filter((l) => !DEFAULT_NOISE.test(l.text)).map((l) => l.text));
}

/** Diagnostics only: the pre-fold rows with their classification flags. */
export interface DebugRow { page: number; y: number; isData: boolean; wrap: boolean; prefix: boolean; cells: string[]; leading: boolean[]; right: number[]; em: number; full?: number[] }
export function pdfPagesToRowsDebug(pages: readonly PdfPage[], opts: PdfTableOptions = {}): DebugRow[] {
  const out: DebugRow[] = [];
  pdfPagesToCells(pages, { ...opts, _debugRows: out } as PdfTableOptions);
  return out;
}

export function pdfPagesToCells(pages: readonly PdfPage[], opts: PdfTableOptions = {}): PdfTableResult {
  const warnings: string[] = [];
  const debugRows = (opts as { _debugRows?: DebugRow[] })._debugRows;
  const stopRe = opts.stopPattern ? new RegExp(opts.stopPattern, "i") : DEFAULT_STOP;
  const noiseRe = opts.noisePattern ? new RegExp(opts.noisePattern, "i") : DEFAULT_NOISE;
  const stops = (text: string): boolean => stopRe.test(text) && !startsMasked(text);

  let columns: Column[] | null = null;
  /**
   * What the rows read so far say of the layout: a wrapped line that stayed under its row, and a line set above the row it
   * belongs to (a cell centred on its date line). A statement that wraps but never centres prints the date on a cell's first
   * line, so a text line that opens a page is the tail of the row the page before ended on.
   */
  let sawWrap = false;
  let sawCentred = false;
  /** Where the text column right of a date column begins, learned from the rows (`textEdges`); kept for a page with no row of its own. */
  const textEdge = new Map<number, { edge: number; left: number }>();
  let headerText: string | null = null;
  let rawHeaderText: string | null = null;
  const preamble: string[][] = [];
  const rows: RowRecord[] = [];
  /** The table hit its stop line; later pages only continue it by repeating its header. */
  let ended = false;

  /** The text right above `r`'s first cell: the same cell of the row it would continue. */
  const cellAbove = (r: RowRecord, prev: RowRecord | undefined): string | undefined => prev?.cells[r.cells.findIndex((c) => c !== "")];

  /** Does `r` continue the row before it? `prev` is the last kept row (a data row or an earlier wrapped line). */
  const continuesRow = (r: RowRecord, prev: RowRecord | undefined, firstOnPage: boolean): boolean => {
    if (r.isData || !prev || !(prev.isData || prev.wrap)) return false;
    if (!r.cells.some((c) => c !== "")) return false;
    const text = r.cells.filter((c) => c !== "").join(" ");
    if (NOT_CONTINUATION_RE.test(text) && !startsMasked(text, cellAbove(r, prev))) return false;
    if (firstOnPage) return true; // first table line of a page continues the previous page's last row
    return r.y - prev.y <= r.pitch * 1.6;
  };

  const pageLines = pages.map((page) => groupLines(page.items).filter((l) => !noiseRe.test(l.text)));
  // A line printed at the same place with the same words on most pages (only its numbers changing) is the page's own
  // furniture: a footer that sits one line under a full page's last row is not that row's wrapped text.
  const placeKey = (text: string, x: number, y: number): string => `${unnumbered(text)}|${Math.round(x)}|${Math.round(y)}`;
  const placeCount = new Map<string, number>();
  for (const lines of pageLines) for (const key of new Set(lines.map((l) => placeKey(l.text, Math.min(...l.items.map((it) => it.x)), l.y)))) placeCount.set(key, (placeCount.get(key) ?? 0) + 1);
  const repeatsOnPages = (r: { text: string; x: number; y: number }): boolean => {
    // a footer says something: a bare figure in the same place on two pages (a year wrapped under each page's last date) is data
    if (!/[A-Za-z]{3}/.test(r.text)) return false;
    const n = placeCount.get(placeKey(r.text, r.x, r.y)) ?? 0;
    return n >= 2 && n * 2 > pages.length;
  };
  // With preferences given and a matching header somewhere in the file, only a matching header may
  // establish the layout: a Forex card table on page 4 is wanted over the savings table on page 2.
  // header candidates per page, computed once: who is preferred anywhere, and which labels appear on later pages
  const statsByPage = pageLines.map((lines) => candidateStats(lines, stopRe, opts.preferHeaders));
  const anyPreferred = (opts.preferHeaders?.length ?? 0) > 0 && statsByPage.some((stats) => stats.some((c) => c.preferred));
  const labelsByPage = statsByPage.map((stats) => new Set(stats.map((c) => c.label)));

  for (const [pi, page] of pages.entries()) {
    const lines = pageLines[pi]!;
    if (lines.length === 0) continue;

    // Typical line pitch on this page: median gap between consecutive lines.
    const gaps = lines.slice(1).map((l, i) => l.y - lines[i]!.y).filter((g) => g > 0.5).sort((a, b) => a - b);
    const pitch = gaps[Math.floor(gaps.length / 2)] ?? Math.max(lines[0]!.fontSize * 1.3, 8);

    const laterLabels = new Set<string>();
    for (let q = pi + 1; q < labelsByPage.length; q++) for (const l of labelsByPage[q]!) laterLabels.add(l);
    const candidates = rankCandidates(statsByPage[pi]!, laterLabels);
    const candidateSet = new Set(candidates);
    let hi = candidates[0] ?? -1;
    /** First line of another table on a continuation page: our table's body ends there. */
    let cutAt = lines.length;
    if (columns === null && anyPreferred && hi >= 0 && !linePreferred(lines[hi]!, opts.preferHeaders)) {
      for (const l of lines) preamble.push([l.text]);
      continue;
    }
    // Later pages: the repeated header is the candidate that reads like page 1's, however the others score.
    if (rawHeaderText !== null) {
      const repeated = candidates.find((i) => rawLabel(lines[i]!) === rawHeaderText);
      if (repeated !== undefined) {
        hi = repeated;
        ended = false;
      } else if (ended) {
        // The table closed with its stop line and this page does not bring it back: whatever is
        // here (deposit summary, another account's table, notes) is not its body.
        // Other tables are expected when the wanted one was recognised by its signature; worth a word otherwise.
        const stray = anyPreferred ? 0 : lines.filter((l) => isTransactionLike(l)).length;
        const other = hi >= 0 ? rawLabel(lines[hi]!) : null;
        if (stray > 0) warnings.push(`Page ${page.pageNumber}: ${stray} row(s) under ${other ? `another table ("${other}")` : "no table header"} were left alone; the table this import reads ended earlier`);
        continue;
      } else {
        // No repeated header: the page is table body. Another table's header further down
        // ends ours there, rather than turning its rows into ours.
        if (hi >= 0) cutAt = hi;
        hi = -1;
      }
    }
    const skip = new Set<number>();
    if (hi >= 0) {
      const { header, used } = resolveHeader(lines, hi, pitch, headerText, opts.preferHeaders);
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
    // Pages without a repeated header still repeat the account block above the table; those lines
    // were seen on page 1 above the header, so drop them rather than fold them into a narration.
    // A line that differs only in its numbers ("Page No .: 2 Statement of account") is the same furniture.
    const furniture = new Set(preamble.map((p) => unnumbered(p[0] ?? "")));

    const dateCols = columns.map((c, i) => (DATE_HEADER_RE.test(c.header) ? i : -1)).filter((i) => i >= 0);
    // "Deposit Start Date" is a date column, however the word "deposit" reads
    const moneyCols = columns.map((c, i) => (MONEY_HEADER_RE.test(c.header) && !DATE_HEADER_RE.test(c.header) ? i : -1)).filter((i) => i >= 0);

    // Bucket the page's body lines into the columns, widened to the amounts they actually hold.
    const bodyLines = lines.filter((_, li) => li > hi && !skip.has(li));
    const pageColumns = refineColumns(columns, bodyLines);
    for (const [i, x] of textEdges(columns, bodyLines)) textEdge.set(i, x);
    for (const [i, { edge }] of textEdge) {
      // only ever moves the boundary left, and never onto the date header's own word
      if (edge < pageColumns[i]!.x1 && edge > pageColumns[i]!.hx0) {
        pageColumns[i]!.x1 = edge;
        pageColumns[i + 1]!.x0 = edge;
      }
    }
    /** Starts where a wrapped narration starts: looks like table text whatever else is true of it. */
    const atTextEdge = (x: number): boolean => [...textEdge.values()].some((t) => Math.abs(x - t.left) <= 1.5);
    const pageRows: RowRecord[] = [];
    lines.forEach((line, li) => {
      if (li >= cutAt) return;
      if (skip.has(li)) return;
      if (li <= hi) {
        if (page === pages[0] && li < hi) preamble.push([line.text]);
        return;
      }
      if (page !== pages[0] && furniture.has(unnumbered(line.text))) return;
      const { cells, leading, right } = lineToCells(line, pageColumns);
      const hasDate = dateCols.length ? dateCols.some((i) => isDateLike(cells[i]!)) : cells.some(isDateLike);
      const hasMoney = moneyCols.length ? moneyCols.some((i) => isAmountLike(cells[i]!)) : cells.some(isAmountLike);
      pageRows.push({ cells, leading, right, em: line.fontSize, page: page.pageNumber, y: line.y, pitch, text: line.text, x: Math.min(...line.items.map((it) => it.x)), isData: hasDate || hasMoney, isTransaction: hasDate && hasMoney, wrap: false, isHeader: candidateSet.has(li) });
    });

    if (cutAt < lines.length) {
      ended = true;
      const stray = anyPreferred ? 0 : lines.slice(cutAt + 1).filter((l) => isTransactionLike(l)).length;
      if (stray > 0) warnings.push(`Page ${page.pageNumber}: ${stray} row(s) under another table ("${rawLabel(lines[cutAt]!)}") were left alone; the table this import reads ended there`);
    }
    // Page footers: everything after the last data-like line that is not within wrap distance of
    // it (generation stamps, GST notes, disclaimers) is furniture, not table body.
    {
      const lastData = pageRows.map((r) => r.isData).lastIndexOf(true);
      if (lastData >= 0) {
        let keep = lastData;
        const footer = (r: RowRecord): boolean => !r.isData && repeatsOnPages(r) && !atTextEdge(r.x);
        while (keep + 1 < pageRows.length && pageRows[keep + 1]!.y - pageRows[keep]!.y <= pageRows[keep]!.pitch * 1.6 && !stops(pageRows[keep + 1]!.text) && !footer(pageRows[keep + 1]!)) keep++;
        pageRows.splice(keep + 1);
      }
    }

    // Stop pattern and continuation flags, in reading order. A wrapped narration is never a
    // stop line; "Total 1,250.00" (amount in a money column) or "STATEMENT SUMMARY" still is.
    let prev = rows[rows.length - 1];
    const narrCols = columns.map((c, i) => (NARRATION_HEADER_RE.test(c.header) ? i : -1)).filter((i) => i >= 0);
    for (const [k, r] of pageRows.entries()) {
      r.wrap = continuesRow(r, prev, k === 0);
      const ownText = r.cells.filter((c) => c !== "").join(" ");
      const textOnly = !r.isData && r.cells.some((c) => c !== "") && (!NOT_CONTINUATION_RE.test(ownText) || startsMasked(ownText, cellAbove(r, prev)));
      if (textOnly) {
        // Nearest data line wins: a text-only line closer to the data line below it than to the line
        // above is the top of that row's wrapped cell (HDFC centres date and amounts vertically in a
        // multi-line cell), not the tail of the previous row's.
        const ni = pageRows.findIndex((d, i) => i > k && d.isData);
        const nextData = ni >= 0 ? pageRows[ni] : undefined;
        const nextStop = pageRows.slice(k + 1, ni >= 0 ? ni : undefined).some((d) => stops(d.text) && !d.isData);
        if (nextData && !nextStop) {
          const down = nextData.y - r.y;
          let near: boolean;
          if (k > 0) {
            // a line midway between two rows (evenly spaced lines, the date on a cell's first line) stays with the row above
            near = down < r.y - pageRows[k - 1]!.y - Math.max(0.5, r.pitch * 0.1);
          } else {
            // First line on the page, nothing above to compare with. A centred cell shows itself in
            // the data line: its narration cell is empty (two-line cell) or the line after it is
            // text-only at the same spacing (three lines). A top-aligned continuation of the previous
            // page's row has neither.
            const after = pageRows[ni + 1];
            const narrEmpty = narrCols.length > 0 && narrCols.every((j) => nextData.cells[j] === "");
            const symmetric = after !== undefined && !after.isData && Math.abs(after.y - nextData.y - down) <= Math.max(1.5, down * 0.25);
            // only narration: a header's second line ("CRN" under two money columns) or a figure is not a row's tail
            const narrationOnly = narrCols.length > 0 && r.cells.every((c, j) => c === "" || narrCols.includes(j));
            const topAligned = sawWrap && !sawCentred && r.wrap && narrationOnly;
            near = !topAligned && (narrEmpty || symmetric);
          }
          if (k > 0 && near) sawCentred = true;
          if (near) {
            r.wrap = false;
            r.prefix = true;
          }
        }
      }
      if (!r.wrap && !r.prefix && stops(r.text)) {
        ended = true;
        // Rows under another table's header further down the page belong to that table, not this one.
        const below = pageRows.slice(k + 1);
        const nextHeader = below.findIndex((d) => d.isHeader);
        const dropped = (nextHeader >= 0 ? below.slice(0, nextHeader) : below).filter((d) => d.isTransaction).length;
        if (dropped > 0) warnings.push(`Page ${page.pageNumber}: table ended at "${r.text}"; ${dropped} transaction-like line(s) below it were dropped`);
        break;
      }
      if (k > 0 && r.wrap) sawWrap = true;
      rows.push(r);
      prev = r;
    }
  }

  if (debugRows) for (const r of rows) debugRows.push({ page: r.page, y: r.y, isData: r.isData, wrap: r.wrap, prefix: r.prefix ?? false, cells: r.cells, leading: r.leading, right: r.right, em: r.em });

  if (columns === null) {
    warnings.push("No table header found in the PDF; the file is passed through as lines of text");
    return { cells: preamble, headerRow: undefined, warnings };
  }

  // Statements wrap long cells at a fixed character count. A cell that is exactly
  // that long was cut mid-word, so its continuation is glued on without a space;
  // anything shorter was cut at a space, which the trim removed, so one is restored.
  // The length that matters is the wrapped *source line's*, not the folded cell's,
  // so the third line of a soft wrap still gets its space.
  // Banks wrap at a fixed character count, so the wrapped source lines share one length (a line
  // cut at a space loses it to trimming and comes out one shorter). Take the most common length
  // per column rather than the longest: one line with a stray fragment bucketed into it would
  // otherwise raise the bar so nothing ever glues.
  const lengthHits: Map<number, number>[] = columns.map(() => new Map());
  let lastSrc: string[] = columns.map(() => "");
  let afterPrefix = false;
  const learn = (r: RowRecord) => {
    r.cells.forEach((c, j) => {
      if (c === "") return;
      const len = lastSrc[j]!.length;
      if (len > 0) lengthHits[j]!.set(len, (lengthHits[j]!.get(len) ?? 0) + 1);
      lastSrc[j] = c;
    });
  };
  for (const r of rows) {
    if (afterPrefix && r.isData) {
      // The date line of a centred cell may carry no narration; the prefix line stays the source line there.
      learn(r);
      afterPrefix = false;
    } else if (r.wrap) {
      learn(r);
    } else if (r.prefix) {
      if (afterPrefix) learn(r);
      else lastSrc = [...r.cells];
      afterPrefix = true;
    } else {
      lastSrc = [...r.cells];
      afterPrefix = false;
    }
  }
  const wrapLen: number[] = columns.map(() => 0);
  const wrapHits: number[] = columns.map(() => 0);
  lengthHits.forEach((hits, j) => {
    for (const [len, n] of hits) {
      if (n > wrapHits[j]! || (n === wrapHits[j] && len > wrapLen[j]!)) {
        wrapLen[j] = len;
        wrapHits[j] = n;
      }
    }
  });
  const trusted = wrapLen.map((len, j) => len > 0 && (wrapHits[j]! >= 2 || len >= MIN_WRAP_LEN));

  if (debugRows && debugRows[0]) debugRows[0].full = wrapLen;

  const folded: RowRecord[] = [];
  lastSrc = columns.map(() => "");
  /** Prefix lines waiting for their data row, already joined with each other. */
  let pending: { cells: string[]; src: string[] } | null = null;
  const dateCol = columns.map((c) => DATE_HEADER_RE.test(c.header));
  // How much of the bank's fixed-width piece the lines since its start add up to. A cell narrower than the piece wraps it
  // again at a space ("MITED-SAMPLE NAME" / "SURNAMEWITHOUTEN" / "D-REF"): the two lines and their space are the 40
  // characters, so the line after them begins mid-word although the line before it is short.
  let pieceLen: number[] = columns.map(() => 0);
  const join = (cur: string, c: string, j: number, leading: boolean): string => {
    if (cur === "") {
      pieceLen[j] = c.length;
      return c;
    }
    // a date wrapped over two lines ("14 Feb" / "2031") is always a soft wrap; only text columns are cut mid-word
    const cuts = !leading && !dateCol[j] && trusted[j]!;
    const hardWrap = cuts && (lastSrc[j]!.length >= wrapLen[j]! || pieceLen[j] === wrapLen[j]);
    pieceLen[j] = hardWrap ? c.length : pieceLen[j]! + 1 + c.length;
    return hardWrap ? cur + c : `${cur} ${c}`;
  };
  rows.forEach((r, idx) => {
    const prev = folded[folded.length - 1];
    if (r.prefix) {
      if (!pending) {
        pending = { cells: [...r.cells], src: [...r.cells] };
        lastSrc = [...r.cells];
        pieceLen = r.cells.map((c) => c.length);
      } else {
        r.cells.forEach((c, j) => {
          if (c === "") return;
          pending!.cells[j] = join(pending!.cells[j]!, c, j, r.leading[j] ?? false);
          pending!.src[j] = c;
          lastSrc[j] = c;
        });
      }
      return;
    }
    if (pending && r.isData) {
      const head = pending;
      pending = null;
      const merged = r.cells.map((c, j) => (c === "" ? head.cells[j]! : join(head.cells[j]!, c, j, r.leading[j] ?? false)));
      folded.push({ ...r, cells: merged });
      // where the date line had no text of its own, the last prefix line is still the previous source line
      lastSrc = r.cells.map((c, j) => (c === "" ? head.src[j]! : c));
      return;
    }
    pending = null;
    if (r.wrap && prev?.isData) {
      r.cells.forEach((c, j) => {
        if (c === "") return;
        const cur = prev.cells[j]!;
        prev.cells[j] = join(cur, c, j, r.leading[j] ?? false);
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
    pieceLen = r.cells.map((c) => c.length);
  });

  const headerCells = columns.map((c) => c.header);
  const cells = [...preamble, headerCells, ...folded.map((r) => r.cells)];
  return { cells, headerRow: preamble.length, warnings };
}
