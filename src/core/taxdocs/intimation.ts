// The income-tax department's intimation order, the PDF sent after a return is processed ("Intimation u/s 143(1)"). The
// order for any kind of return (an original, a revised or an updated one, assessment years 2020-21 on) opens with the whole order
// in Hindi and prints it again in English from the page titled "Intimation u/s 143(1)". The Hindi pages are not read: their
// text comes out of the file in broken pieces, and they carry no table heading in English, so nothing of them is taken for a
// table. Two printings, both read by position:
//   - the first English page: a letter head (personal: nothing of it is kept), one of "You have a Refund for A.Y. 2026-27",
//     "You have a Demand for A.Y. …" or "Your Return for A.Y. … has been processed. There is no payment due.", with "Amount
//     of Refund : ₹ …" where there is one; a small table of labels over values ("ITR Form Type | Date of Filing | Intimation
//     Order Date | Due Date", "ITR3 Original | 08/07/2026 | …"; a revised or an updated return prints "Date of Filing Revised
//     Return", "Date of Filing of Updated Return:" and the first filing's own day beside it); then "RETURN DETAILS" and a
//     short table of six or seven rows: the order in brief;
//   - then the long tables under the same heading, "Sl.No. | Particulars | Reporting Heads | As provided by Taxpayer | As
//     Computed u/s 143(1)". A row has its number in the first column ("07"), sub-rows a mark in brackets ("(a)", "(i)", and
//     "(ia)" one step further in), its label, and a figure under each of the two headings ("N/A" and an empty cell are no
//     figure). The older printing (to 2025-26) sets a row's number and figures on the middle line of a label that wraps, with
//     the label's other lines above and below it, and prints a mark as a piece of its own; the newer one (2026-27) sets them
//     on the label's first line and prints the mark at the head of the label ("(a) Advance Tax"). The "Particulars" column
//     names a group of rows ("TAX RELIEF"), wraps on its own, and for some rows holds the label itself, across both text
//     columns ("Net Amount Refundable 37=(35-36)"). A table runs on over pages, a row's sub-rows too, under the heading again;
//   - an updated return's order prints a second long table before the computation, numbered from 01 again: what the
//     updated return adds to the one before it and the additional tax on that;
//   - after the tables, where they apply: "Computation of 87A Rebate" (one column, "Amount"), "Table B : Details of
//     Unmatched TDS/ TCS" (what was claimed, matched and not matched, a line a deductor), pages of notes, and for a demand a
//     challan filled in for paying it.
//
// What is kept:
//   - the financial year (from the assessment year), the order's day, the section it is under (the title's), which filing it
//     answers and the day that return was filed, and the regime where the short table has a "Taxation option" row;
//   - every row of the computation that prints a figure, once for each column that has one: "filed" (as provided by the
//     taxpayer) and "computed". The code is the row's number with its marks as printed ("22(g)(iv)"); a mark printed a second
//     time under one row (the newer printing numbers the surcharge after marginal relief (i), (ii), (iii) again) is told apart
//     by an "a", as the table's own total names those rows ("Total (ia + iia)"). The label is the row's, joined where it
//     wraps; `detail.heading` is the "Particulars" group it stands under and `detail.under` the labels of the rows above it
//     in its own numbered row. The topic comes from the written table below; a label the table lacks is kept as "other" with
//     a note. An unsigned "Balance" is a refund where the taxes paid are more than the aggregate liability beside it, a
//     demand otherwise;
//   - the updated return's table under codes that begin "updated.", every row "other" but the tax still payable;
//   - a line of Table B as "other" under the table's own name, claimed as "filed" and matched as "computed"; the
//     deductor's TAN or the buyer's PAN is not kept;
//   - the short table and the 87A table repeat the computation's figures: a row of theirs is checked against the
//     computation's rows of the same topic and not kept a second time; one the computation does not have (the older orders'
//     "Net Amount Payable / Refundable") is kept under a code that begins "summary." or "87A.".
// Nothing of the notes or the challan is kept: they hold no figure the tables do not.
//
// It must agree with itself, or the file is held (a note that reads as unread):
//   - every page prints "Page n of N" with its own place and the number of pages read;
//   - every long table has both figure columns, its rows are numbered on from 01 with none missing or twice, lettered
//     sub-rows run on from (a), and every row with a figure has a label and stands under a number;
//   - a formula a row prints ("[7=(1+2+3+4+5)]", "(22d-22e)", "(higher of 21d and 22i)") is worked out from the rows it
//     names, in each column. The department rounds some totals to ten rupees and not others, up as often as down, so a
//     figure within ten rupees of its formula agrees. A row that prints 0 where its formula gives a figure is a row left
//     empty (the form's "in case refund has been issued" rows) and is not checked. A formula that fails under both headings
//     means a row was missed or misread: the file is held. One that fails under one heading only is the taxpayer's or the
//     department's own figure not following the form (such rows occur): a plain note, the figures kept as
//     printed. Words after "on" or "of" ("@ 4% on (22f+22g(iv))") name what a rate applies to and are no formula;
//   - the first page's refund or demand is the last refund or demand row of a table, as computed; each row of the short
//     table and of the 87A table agrees, within the same ten rupees, with a row of the computation;
//   - a line of Table B: what was claimed less what was matched is its mismatch;
//   - a table heading the reader does not know (a "Table A", another one-column table) holds the file.

import type { IsoDate } from "@/core/model/dates";
import { ZERO, type Dec } from "@/core/model/decimal";
import { t } from "@/strings";
import { money } from "@/strings/format";
import { isPdfInput, pageLines, pdfPagesFor, type TextLine } from "../importers/bespoke/helpers";
import type { ParseInput } from "../importers/bespoke/types";
import { parseAmount } from "../importers/generic/parse";
import { PdfPasswordError, type PdfPage, type PdfTextItem } from "../importers/pdf/extract";
import { fyOfAssessmentYear, type TaxBasis, type TaxDoc, type TaxDocEntry, type TaxDocReader, type TaxFiling, type TaxTopic } from "./types";

/** The English title at the head of a page, with the section the order is under. */
const TITLE_RE = /^Intimation\s+u\/s\s*(\d+[A-Z]*(?:\s*\([0-9A-Za-z]+\))*)/i;
const PAGE_OF_RE = /^Page\s+(\d+)\s+of\s+(\d+)$/i;
const SL_HEAD_RE = /^Sl\.?\s*No\.?$/i;
const PARTICULARS_RE = /^Particulars$/i;
const HEADS_RE = /^Reporting\s+Heads$/i;
const FILED_HEAD_RE = /^As\s+provided\s+by\b/i;
const COMPUTED_HEAD_RE = /^As\s+Computed\b/i;
const AMOUNT_HEAD_RE = /^Amount$/i;
const RETURN_DETAILS_RE = /^RETURN\s+DETAILS$/i;
const TABLE_RE = /^Table\s+([A-Z])\s*:\s*(.+)$/i;
const UNMATCHED_RE = /\bUnmatched\s+TDS/i;
const REBATE_TITLE_RE = /^Computation\s+of\s+87A\s+Rebate$/i;
/** A figure as the order prints it: whole rupees with Indian grouping; paise and a minus are read too. */
const FIGURE_RE = /^-?\d[\d,]*(?:\.\d+)?$/;
const NONE_RE = /^N\s*\/\s*A$/i;
const FLAG_RE = /^(?:Yes|No)$/i;
const SL_RE = /^\d{1,3}$/;
/** A sub-row's mark: a letter, or a roman number with the "a" the form adds to it ("(ia)"). */
const MARK_RE = /^\(([ivx]{1,5}a?|[a-z]|[A-Z])\)\s*/;
/** The words of a link the page draws beside a row ("Click Here to E-PAY TAX"): no part of the table. */
const LINK_RE = /^Click\s+here\b/i;
/** How far a formula's figure may stand from the one printed: the department rounds to ten rupees, either way. */
export const INTIMATION_ROUNDING = 10;

type Cell = { kind: "amount"; value: Dec } | { kind: "none" } | { kind: "flag"; yes: boolean };

function cellOf(text: string): Cell | null {
  if (NONE_RE.test(text)) return { kind: "none" };
  if (FLAG_RE.test(text)) return { kind: "flag", yes: /^y/i.test(text) };
  if (!FIGURE_RE.test(text)) return null;
  const value = parseAmount(text);
  return value === null ? null : { kind: "amount", value };
}

const amountOf = (cell: Cell | undefined): Dec | null => (cell?.kind === "amount" ? cell.value : null);

function isoOf(printed: string): IsoDate | null {
  const m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(printed.trim());
  if (!m) return null;
  const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d ? date.toISOString().slice(0, 10) : null;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

// -- Rows -----------------------------------------------------------------------------------------------------------------------

export type IntimationTableKind = "summary" | "computation" | "updated" | "rebate";

/** One row of a table, as printed. */
export interface IntimationRow {
  page: number;
  /** The row's number as printed ("07"), and its marks from the outside in ("g", "iv"). */
  sl: string;
  marks: string[];
  code: string;
  label: string;
  /** The "Particulars" group it stands under; "" where the column is empty above it. */
  heading: string;
  /** The labels it stands under inside its numbered row: the row's own, a sub-row's, a line that heads the rows after it. */
  under: string[];
  filed?: Cell;
  computed?: Cell;
}

export interface IntimationTable {
  kind: IntimationTableKind;
  /** One figure column ("Amount") or the two. */
  columns: 1 | 2;
  rows: IntimationRow[];
}

/** Where a two-column table's columns stand on a page. */
interface Zones {
  /** The right edge of the "Sl.No." heading: a row's number ends before it. */
  slRight: number;
  /** Where the "Reporting Heads" column starts. */
  heads: number;
  /** Where the figures start, and where the second column's heading starts. */
  figures: number;
  computed: number;
  em: number;
}

interface Block {
  page: number;
  top: number;
  bottom: number;
  sl: string[];
  /** The label's pieces, a line at a time. */
  label: PdfTextItem[][];
  filed: Cell[];
  computed: Cell[];
  /** What the "Particulars" column prints beside it. */
  side: string[];
  /** Pieces among the figures that are no figure. */
  unread: string[];
}

/** The lines of a table's body on one page, as blocks: a row's own lines, however its label wraps. */
function blocksOf(lines: readonly TextLine[], z: Zones, page: number): Block[] {
  const blocks: Block[] = [];
  const sides: { top: number; bottom: number; text: string[] }[] = [];
  const near = 1.5 * z.em;
  for (const l of lines) {
    const sl: string[] = [];
    const label: PdfTextItem[] = [];
    const side: PdfTextItem[] = [];
    const cells: { cell: Cell; computed: boolean }[] = [];
    const unread: string[] = [];
    for (const it of l.items) {
      const text = it.str.trim();
      if (text === "" || LINK_RE.test(text)) continue;
      if (it.x >= z.figures - z.em) {
        const cell = cellOf(text);
        if (cell) cells.push({ cell, computed: it.x + it.width / 2 >= z.computed });
        else unread.push(text);
      } else if (SL_RE.test(text) && it.x + it.width <= z.slRight + 0.5 * z.em) sl.push(text);
      else if (it.x >= z.heads - 0.5 * z.em) label.push(it);
      else side.push(it);
    }
    if (side.length > 0) {
      const last = sides[sides.length - 1];
      const text = squash(side.map((it) => it.str).join(" "));
      if (last && l.y - last.bottom <= near) {
        last.bottom = l.y;
        last.text.push(text);
      } else sides.push({ top: l.y, bottom: l.y, text: [text] });
    }
    if (sl.length === 0 && label.length === 0 && cells.length === 0) continue;
    let block = blocks[blocks.length - 1];
    if (!block || l.y - block.bottom > near) {
      block = { page, top: l.y, bottom: l.y, sl: [], label: [], filed: [], computed: [], side: [], unread: [] };
      blocks.push(block);
    }
    block.bottom = l.y;
    block.sl.push(...sl);
    if (label.length > 0) block.label.push(label);
    for (const c of cells) (c.computed ? block.computed : block.filed).push(c.cell);
    // a piece among a row's figures that is no figure: a figure printed in a way the reader does not know
    if (sl.length > 0 || label.length > 0) block.unread.push(...unread);
  }
  // what the "Particulars" column prints belongs to the first row whose lines it stands among
  for (const s of sides) {
    const block = blocks.find((b) => b.top - 0.5 * z.em <= s.bottom && b.bottom + 0.5 * z.em >= s.top);
    if (block) block.side.push(...s.text);
  }
  return blocks;
}

/** A block's mark and label: the mark is a piece of its own, or the head of the label's first piece. */
function labelOf(block: Block, em: number): { mark: { text: string; x: number } | null; label: string } {
  let mark: { text: string; x: number } | null = null;
  const lines = block.label.map((items) => [...items]);
  for (const items of lines) {
    const at = items.findIndex((it) => MARK_RE.test(it.str.trim()) && it.str.trim().replace(MARK_RE, "") === "");
    if (at < 0) continue;
    mark = { text: MARK_RE.exec(items[at]!.str.trim())![1]!, x: items[at]!.x };
    items.splice(at, 1);
    break;
  }
  const texts = lines.filter((items) => items.length > 0).map((items) => ({ x: items[0]!.x, text: squash(items.map((it) => it.str).join(" ")) }));
  if (!mark && texts.length > 0) {
    const m = MARK_RE.exec(texts[0]!.text);
    if (m) {
      mark = { text: m[1]!, x: texts[0]!.x };
      texts[0]!.text = texts[0]!.text.slice(m[0].length);
    }
  }
  // a label's lines start where its first does; a line that starts elsewhere is something drawn beside the row
  const left = Math.min(...texts.map((x) => x.x));
  return { mark, label: squash(texts.filter((x) => x.x - left <= 0.5 * em).map((x) => x.text).join(" ")) };
}

interface Problems {
  held: string[];
  notes: string[];
}

/** Puts blocks into rows: keeps the row number, the marks under it and the group across lines and pages. */
class TableBuilder {
  readonly tables: IntimationTable[] = [];
  private table: IntimationTable | null = null;
  private seen = new Set<string>();
  private sl = "";
  private slLabel = "";
  private stack: { mark: string; x: number; label: string }[] = [];
  /** A line that heads the sub-rows after it, and where the first of them stands. */
  private sub: { text: string; firstX: number | null } | null = null;
  private heading = "";

  constructor(private readonly problems: Problems) {}

  /** A table's heading on a page: the short table starts anew, any other runs on unless its numbers start again. */
  start(kind: "summary" | "long"): void {
    if (kind === "summary" || this.table === null || this.table.kind === "summary") this.open(kind === "summary" ? "summary" : "computation");
  }

  private open(kind: IntimationTableKind): void {
    this.table = { kind, columns: 2, rows: [] };
    this.tables.push(this.table);
    this.seen = new Set();
    this.sl = "";
    this.slLabel = "";
    this.stack = [];
    this.sub = null;
    this.heading = "";
  }

  add(block: Block, em: number): void {
    const { mark, label: ownLabel } = labelOf(block, em);
    const side = squash(block.side.join(" "));
    const figures = block.filed.length + block.computed.length > 0;
    if (block.sl.length > 1) this.problems.held.push(t("imports.taxDocs.intimation.twoNumbers", { page: block.page, numbers: block.sl.join(", ") }));
    const sl = block.sl[0];
    if (sl !== undefined) {
      const padded = sl.padStart(2, "0");
      // a table numbered from 01 again is another table
      if (Number(sl) === 1 && this.seen.size > 0 && this.table) this.open(this.table.kind === "summary" ? "computation" : this.table.kind);
      this.sl = padded;
      this.slLabel = "";
      this.stack = [];
      this.sub = null;
    }
    if (!this.table) return;
    // the "Particulars" column names a group where the row has a label of its own, and is the row's label where it has none
    let label = ownLabel;
    if (side !== "") {
      if (ownLabel !== "" || mark) this.heading = side;
      else {
        label = side;
        this.heading = "";
      }
    }
    if (this.sl === "") {
      if (figures || mark) this.problems.held.push(t("imports.taxDocs.intimation.noNumber", { page: block.page, label: label || "?" }));
      return;
    }
    if (mark) {
      while (this.stack.length > 0 && this.stack[this.stack.length - 1]!.x >= mark.x - 0.3 * em) this.stack.pop();
      // a mark printed again under one row is told apart as the form's own total names it: (i) again is (ia)
      const codeWith = (m: string) => `${this.sl}${[...this.stack.map((s) => s.mark), m].map((x) => `(${x})`).join("")}`;
      const text = this.seen.has(codeWith(mark.text)) && /^[ivx]+$/.test(mark.text) ? `${mark.text}a` : mark.text;
      this.stack.push({ mark: text, x: mark.x, label });
      // a heading line holds for the sub-rows that follow it at their own depth, and ends with the first one further out
      if (this.sub && this.sub.firstX !== null && mark.x < this.sub.firstX - 0.3 * em) this.sub = null;
      else if (this.sub && this.sub.firstX === null) this.sub.firstX = mark.x;
    } else if (sl === undefined) {
      if (figures) {
        this.problems.held.push(t("imports.taxDocs.intimation.noNumber", { page: block.page, label: label || "?" }));
        return;
      }
      // a line that heads the rows after it ("Surcharge computed before marginal relief")
      if (label !== "") this.sub = { text: label, firstX: null };
      return;
    } else this.slLabel = label;
    const marks = this.stack.map((s) => s.mark);
    const code = `${this.sl}${marks.map((m) => `(${m})`).join("")}`;
    if (this.seen.has(code)) this.problems.held.push(t("imports.taxDocs.intimation.rowTwice", { row: code, page: block.page }));
    this.seen.add(code);
    if (block.filed.length > 1 || block.computed.length > 1) this.problems.held.push(t("imports.taxDocs.intimation.twoFigures", { row: code, page: block.page }));
    for (const printed of block.unread) this.problems.held.push(t("imports.taxDocs.intimation.figure", { row: code, page: block.page, printed }));
    if (figures && label === "") this.problems.held.push(t("imports.taxDocs.intimation.noLabel", { row: code, page: block.page }));
    const under = [...(marks.length > 0 && this.slLabel !== "" ? [this.slLabel] : []), ...this.stack.slice(0, -1).map((s) => s.label), ...(this.sub && mark ? [this.sub.text] : [])].filter((x) => x !== "");
    const row: IntimationRow = { page: block.page, sl: this.sl, marks, code, label, heading: this.heading, under };
    if (block.filed[0]) row.filed = block.filed[0];
    if (block.computed[0]) row.computed = block.computed[0];
    this.table.rows.push(row);
  }
}

// -- Formulas -------------------------------------------------------------------------------------------------------------------

interface Ref {
  /** The row's number; null for a sub-row named by its mark alone ("a+b+c"), a sister of the row with the formula. */
  number: number | null;
  marks: string[];
}

export type IntimationFormula = { kind: "sum"; terms: { sign: 1 | -1; ref: Ref }[] } | { kind: "higher"; refs: Ref[] };

type Token = { t: "open" | "close" | "+" | "-" | "=" } | { t: "ref"; ref: Ref };

function tokensOf(s: string): Token[] | null {
  const out: Token[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if ("([{".includes(c)) {
      // a sub-row's mark set against its row: 13(c), 21g(iv)
      const prev = out[out.length - 1];
      const sub = /^\(([a-z]{1,5})\)/i.exec(s.slice(i));
      if (sub && prev?.t === "ref" && !/\s/.test(s[i - 1] ?? " ")) {
        prev.ref.marks.push(sub[1]!);
        i += sub[0].length;
        continue;
      }
      out.push({ t: "open" });
      i += 1;
      continue;
    }
    if (")]}".includes(c)) {
      out.push({ t: "close" });
      i += 1;
      continue;
    }
    if (c === "+" || c === "-" || c === "=") {
      out.push({ t: c });
      i += 1;
      continue;
    }
    const m = /^(\d{1,2})?([a-z]{0,5})/i.exec(s.slice(i));
    if (!m || m[0] === "") return null;
    const next = s[i + m[0].length];
    if (next !== undefined && /[0-9a-z]/i.test(next)) return null;
    out.push({ t: "ref", ref: { number: m[1] ? Number(m[1]) : null, marks: m[2] ? [m[2]] : [] } });
    i += m[0].length;
  }
  return out;
}

function sumOf(tokens: readonly Token[]): { sign: 1 | -1; ref: Ref }[] | null {
  const terms: { sign: 1 | -1; ref: Ref }[] = [];
  let pos = 0;
  const term = (sign: 1 | -1): boolean => {
    const tk = tokens[pos];
    if (!tk) return false;
    if (tk.t === "open") {
      pos += 1;
      if (!expr(sign)) return false;
      // the form leaves a bracket open now and then
      if (tokens[pos]?.t === "close") pos += 1;
      return true;
    }
    if (tk.t !== "ref") return false;
    terms.push({ sign, ref: tk.ref });
    pos += 1;
    return true;
  };
  const expr = (sign: 1 | -1): boolean => {
    // "33e=" at the head of a bracket names the row itself
    if (tokens[pos]?.t === "ref" && tokens[pos + 1]?.t === "=") pos += 2;
    if (!term(sign)) return false;
    for (let op = tokens[pos]; op && (op.t === "+" || op.t === "-"); op = tokens[pos]) {
      pos += 1;
      if (!term(op.t === "+" ? sign : sign === 1 ? -1 : 1)) return false;
    }
    return true;
  };
  if (!expr(1)) return null;
  while (tokens[pos]?.t === "close") pos += 1;
  return pos === tokens.length && terms.length >= 2 ? terms : null;
}

/** The formula a row's label prints, if it prints one: a sum of rows, or the higher of two. */
export function intimationFormula(label: string): IntimationFormula | null {
  const higher = /\(\s*higher\s+of\s+(\S+)\s+and\s+(\S+?)\s*\)/i.exec(label);
  if (higher) {
    const refs = [higher[1]!, higher[2]!].map((x) => tokensOf(x));
    if (refs.every((r) => r?.length === 1 && r[0]!.t === "ref")) return { kind: "higher", refs: refs.map((r) => (r![0] as { t: "ref"; ref: Ref }).ref) };
  }
  for (let i = 0; i < label.length; i++) {
    if (!"([{".includes(label[i]!)) continue;
    // what a rate applies to ("@ 4% on (22f+22g(iv))", "70% of (9-7)") is no sum the row equals
    if (/(?:\b(?:on|of)|%)\s*[[({\s]*$/i.test(label.slice(0, i))) continue;
    let depth = 0;
    let end = label.length;
    for (let j = i; j < label.length; j++) {
      if ("([{".includes(label[j]!)) depth += 1;
      else if (")]}".includes(label[j]!)) {
        depth -= 1;
        if (depth === 0) {
          end = j + 1;
          break;
        }
      }
    }
    const tokens = tokensOf(label.slice(i, end));
    const terms = tokens ? sumOf(tokens) : null;
    if (terms) return { kind: "sum", terms };
  }
  return null;
}

const BASES = ["filed", "computed"] as const;
type Column = (typeof BASES)[number];

/** The row a formula names, seen from the row that prints the formula. */
function rowOf(table: IntimationTable, from: IntimationRow, ref: Ref): IntimationRow | undefined {
  const code = ref.number === null ? `${from.sl}${[...from.marks.slice(0, -1), ...ref.marks].map((m) => `(${m})`).join("")}` : `${String(ref.number).padStart(2, "0")}${ref.marks.map((m) => `(${m})`).join("")}`;
  const want = code.toLowerCase();
  return table.rows.find((r) => r.code.toLowerCase() === want);
}

export interface FormulaCheck {
  row: IntimationRow;
  column: Column;
  printed: Dec;
  expected: Dec;
  ok: boolean;
}

/** Every formula of a table worked out in each column where the row and all the rows it names print a figure. */
export function formulaChecks(table: IntimationTable): { checks: FormulaCheck[]; unresolved: IntimationRow[] } {
  const checks: FormulaCheck[] = [];
  const unresolved: IntimationRow[] = [];
  for (const row of table.rows) {
    const formula = intimationFormula(row.label);
    if (!formula) continue;
    const refs = formula.kind === "sum" ? formula.terms.map((x) => x.ref) : formula.refs;
    const rows = refs.map((ref) => rowOf(table, row, ref));
    let worked = false;
    for (const column of BASES) {
      const printed = amountOf(row[column]);
      const values = rows.map((r) => amountOf(r?.[column]));
      if (printed === null || values.some((v) => v === null)) continue;
      worked = true;
      const got = values as Dec[];
      const expected = formula.kind === "sum" ? formula.terms.reduce((a, x, i) => (x.sign === 1 ? a.plus(got[i]!) : a.minus(got[i]!)), ZERO) : got.reduce((a, v) => (v.gt(a) ? v : a));
      // a row left empty prints 0 whatever its formula would give
      const ok = expected.minus(printed).abs().lt(INTIMATION_ROUNDING) || printed.isZero();
      checks.push({ row, column, printed, expected, ok });
    }
    if (!worked && (row.filed || row.computed)) unresolved.push(row);
  }
  return { checks, unresolved };
}

// -- Topics ---------------------------------------------------------------------------------------------------------------------

interface Fit {
  topic: TaxTopic;
  level: "total" | "item";
  detail?: Record<string, string>;
}
/** "skip": no amount (a number of months). "balance": payable or refundable by the rows beside it. "net": the same, and a figure of the short table's own. */
type Place = Fit | "skip" | "balance" | "net";

const total = (topic: TaxTopic, detail?: Record<string, string>): Fit => ({ topic, level: "total", ...(detail ? { detail } : {}) });
const item = (topic: TaxTopic, detail?: Record<string, string>): Fit => ({ topic, level: "item", ...(detail ? { detail } : {}) });
const OTHER = total("other");

interface Rule {
  label: RegExp;
  /** Matched against the row's group and the labels it stands under, joined by " > ". */
  where?: RegExp;
  place: Place | ((m: RegExpExecArray) => Place);
}

/**
 * From a row's label to what it is, for the short table, the computation and the 87A table. The first rule that fits wins.
 * A row the list gives "other" on purpose is a step of the form's arithmetic that none of the app's topics is.
 */
const RULES: readonly Rule[] = [
  { label: /\(in\s+months\)/i, place: "skip" },
  // the alternate minimum tax block, and the figures that belong to it
  { label: /./, where: /115JC/i, place: OTHER },
  { label: /115JC|115JD/i, place: OTHER },
  // heads of income
  { label: /^Salar(?:y|ies)$/i, place: total("salary") },
  { label: /^Income from house property$/i, place: total("houseProperty") },
  { label: /^Profits? and gains (?:from|of) business or profession$/i, place: total("business") },
  { label: /^(?:Income from )?capital gains$/i, place: total("gains.total") },
  { label: /^Income from other sources$/i, place: total("otherSources") },
  { label: /^Intra head adjustments? of current year losses$/i, place: item("losses.setOff") },
  { label: /^Loss(?:es)? of current year (?:to be )?set off against\b/i, place: item("losses.setOff") },
  { label: /^Brought forward losses (?:to be )?set off against\b/i, place: item("losses.setOff") },
  { label: /^Loss(?:es)? of current year to be carried forward$/i, place: total("losses.carried") },
  { label: /^Total (?:of head wise income|\(after intra head adjustments\))/i, place: OTHER },
  { label: /^Balance after set off\b/i, place: OTHER },
  { label: /^Gross total income\b/i, place: total("income.gross") },
  { label: /^Income chargeable to tax at special rate u\/s (115BBE)$/i, place: (m) => item("income.special", { section: m[1]! }) },
  { label: /^Income chargeable to tax at special rate other than\b/i, place: item("income.special") },
  { label: /^Income which is included in \d+ and chargeable to tax at special rates\b/i, place: total("income.special") },
  { label: /^Less: Income chargeable at special rates$/i, place: total("income.special") },
  // deductions
  { label: /^Total Deductions Under Chapter VI-?A$/i, place: total("deductions") },
  { label: /^Total\s*[[(]/i, where: /^DEDUCTIONS\b/i, place: total("deductions") },
  { label: /^Part-/i, where: /^DEDUCTIONS\b/i, place: item("deductions") },
  { label: /^Deduction u\/s (10AA)$/i, place: (m) => total("deductions", { section: m[1]! }) },
  { label: /^Total income(?:\s*[[(].*)?$/i, place: total("income.total") },
  { label: /^Total income as computed$/i, place: total("income.total") },
  { label: /^Updated Income$/i, place: total("income.total") },
  { label: /^Net agricultural income\b/i, place: OTHER },
  { label: /^Aggregate income(?:\s*[[(].*)?$/i, place: total("income.slab") },
  { label: /^Balance income taxable at slab rate\b/i, place: total("income.slab") },
  // tax
  { label: /^Tax at normal rates\b/i, place: item("tax.onIncome", { rates: "normal" }) },
  { label: /^Tax on (115BBE)$/i, place: (m) => item("tax.onIncome", { rates: "special", section: m[1]! }) },
  { label: /^Other than section 115BBE$/i, place: item("tax.onIncome", { rates: "special" }) },
  { label: /^Tax at special rates$/i, place: item("tax.onIncome", { rates: "special" }) },
  { label: /^Rebate on agricultural income$/i, place: OTHER },
  { label: /^Tax Payable on Total Income\b/i, place: total("tax.onIncome") },
  { label: /^Rebate u\/s 87A$/i, place: total("tax.rebate") },
  { label: /^Eligible 87A rebate\b/i, place: total("tax.rebate") },
  { label: /^Tax Payable after Rebate\b/i, place: OTHER },
  { label: /^Total\s*[[(]/i, where: /(?:^| > )Surcharge(?: > |$)/i, place: total("tax.surcharge") },
  { label: /./, where: /(?:^| > )Surcharge(?: > |$)/i, place: item("tax.surcharge") },
  { label: /^Health and education cess\b/i, place: total("tax.cess") },
  { label: /^Gross tax (?:liability|payable)\b/i, place: OTHER },
  { label: /^Tax on income without including income on perquisites\b/i, place: OTHER },
  { label: /^Tax deferred\b/i, place: OTHER },
  { label: /^Tax payable after credit\b/i, place: OTHER },
  { label: /^Total(?: tax relief)?\s*[[(]/i, where: /^TAX RELIEF\b/i, place: total("tax.relief") },
  { label: /^(?:Relief u\/s|Section) (89|90\/90A|91)$/i, place: (m) => item("tax.relief", { section: m[1]! }) },
  { label: /^Net tax liability\b/i, place: total("tax.liability") },
  { label: /^Tax Liability after relief$/i, place: total("tax.liability") },
  { label: /^Tax liability \(Including additional Income Tax\)$/i, place: OTHER },
  // interest and fees
  { label: /^Interest u\/s (234[A-C])$/i, place: (m) => item("tax.interest", { section: m[1]!.toUpperCase() }) },
  { label: /^Fee u\/s (234-?[A-Z])$/i, place: (m) => item("tax.interest", { section: m[1]!.toUpperCase() }) },
  { label: /^Total Interest and fee\b/i, place: total("tax.interest") },
  { label: /^Aggregate (?:income tax )?liability\b/i, place: OTHER },
  // taxes paid
  { label: /^Advance tax$/i, place: total("tax.advance") },
  { label: /^TDS$/i, place: total("tax.tds") },
  { label: /^TCS$/i, place: total("tax.tcs") },
  { label: /^Self assessment tax$/i, place: total("tax.selfAssessment") },
  { label: /^Total Tax paid u\/s 140B$/i, place: OTHER },
  { label: /^Total tax(?:es)? paid\b/i, place: total("tax.paid") },
  // what is left
  { label: /^Net Amount Payable \/ Refundable$/i, place: "net" },
  { label: /^Balance(?:\s*\(after adjustment.*)?$/i, place: "balance" },
  { label: /^Refund amount\b/i, place: total("tax.refund") },
  { label: /^Interest u\/s 244A on refund\b/i, place: total("interest.refund") },
  { label: /^TDS deducted on interest paid u\/s 244A\b/i, place: OTHER },
  { label: /^Total income tax refund\(s\) already issued\b/i, place: OTHER },
  { label: /^Payment\(s\) made against demand\(s\)/i, place: OTHER },
  { label: /^Total income tax refund\b/i, place: total("tax.refund") },
  { label: /^Less: Amount of refund adjusted against demand/i, place: OTHER },
  { label: /^(?:Net amount|Balance) refundable\b/i, place: total("tax.refund") },
  { label: /^(?:Net amount payable|Balance tax payable|Tax payable)(?:\s*[[(].*)?$/i, place: total("tax.demand") },
];

/** The updated return's own table: what it adds to the return before it. Only the tax still payable is a topic of the app's. */
const UPDATED_RULES: readonly Rule[] = [
  { label: /^(?:Net amount payable|Balance tax payable)(?:\s*[[(].*)?$/i, place: total("tax.demand") },
  { label: /./, place: OTHER },
];

/** What a row is, by its label and where it stands; null when the written table does not know the label. */
export function intimationPlace(kind: IntimationTableKind, row: Pick<IntimationRow, "label" | "heading" | "under">): Place | null {
  const where = [row.heading, ...row.under].filter((x) => x !== "").join(" > ");
  for (const rule of kind === "updated" ? UPDATED_RULES : RULES) {
    const m = rule.label.exec(row.label);
    if (!m || (rule.where && !rule.where.test(where))) continue;
    return typeof rule.place === "function" ? rule.place(m) : rule.place;
  }
  return null;
}

const AGGREGATE_RE = /^Aggregate (?:income tax )?liability\b/i;

/** The regime a "Taxation option" row says, from its wording and its Yes or No; undefined for a wording the reader does not know. */
export function intimationRegime(label: string, yes: boolean): "new" | "old" | undefined {
  // "Opted for 115BAC": the new regime where chosen (to 2023-24)
  if (/\bOpt(?:ed|ing)\s+for\s+(?:section\s+)?115BAC\b/i.test(label)) return yes ? "new" : "old";
  // "Opting out of new tax regime as per sec. 115BAC(6)", "Opting for Old Tax Regime": the old regime where chosen (from 2024-25)
  if (/\bOpt(?:ed|ing)\s+out\s+of\s+(?:the\s+)?new\s+tax\s+regime\b/i.test(label) || /\bOpt(?:ed|ing)\s+for\s+(?:the\s+)?old\s+tax\s+regime\b/i.test(label)) return yes ? "old" : "new";
  return undefined;
}

// -- The pages ------------------------------------------------------------------------------------------------------------------

/** One line of Table B: a deductor's TDS or TCS as claimed and as matched. */
export interface IntimationMismatch {
  table: string;
  title: string;
  serial: string;
  year: string;
  claimed: Dec;
  matched: Dec;
  mismatch: Dec;
  reason: string;
}

export interface IntimationRead {
  /** The section the title names; null when no page is titled in English. */
  section: string | null;
  fy: number | null;
  outcome: "refund" | "demand" | null;
  /** The first page's "Amount of Refund" or "Amount of Demand". */
  amount: Dec | null;
  /** The form-type cell as printed ("ITR3 Original"). */
  formType: string | null;
  filedOn: IsoDate | null;
  asOf: IsoDate | null;
  tables: IntimationTable[];
  mismatches: IntimationMismatch[];
  held: string[];
  notes: string[];
}

const textOf = (items: readonly PdfTextItem[]) => squash(items.map((it) => it.str).join(" "));

/** The value printed under a label of the first page's small table: the nearest piece below it that starts where it does. */
function valueUnder(lines: readonly TextLine[], label: RegExp): string | null {
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i]!.items.find((it) => label.test(it.str.trim()));
    if (!head) continue;
    const em = Math.max(head.fontSize, 1);
    for (let j = i + 1; j < lines.length && lines[j]!.y - lines[i]!.y <= 3 * em; j++) {
      const value = lines[j]!.items.find((it) => Math.abs(it.x - head.x) <= em && it.str.trim() !== "");
      if (value) return value.str.trim();
    }
  }
  return null;
}

function yearOf(lines: readonly TextLine[]): number | null {
  const pair = (y: string, yy: string) => (Number(yy) === (Number(y) + 1) % 100 ? fyOfAssessmentYear(Number(y)) : null);
  for (const l of lines) {
    const m = /\bA\.?\s*Y\.?\s*:?\s*(\d{4})\s*-\s*(\d{2})\b/i.exec(l.text);
    const fy = m ? pair(m[1]!, m[2]!) : null;
    if (fy !== null) return fy;
  }
  // the head's own line, whose label is not relied on
  for (const l of lines) {
    for (const m of l.text.matchAll(/(?<![\d/-])(20\d{2})-(\d{2})(?![\d/-])/g)) {
      const fy = pair(m[1]!, m[2]!);
      if (fy !== null) return fy;
    }
  }
  return null;
}

function readHead(lines: readonly TextLine[], read: IntimationRead): void {
  read.fy = yearOf(lines);
  for (const l of lines) {
    const says = /\bYou\s+have\s+a\s+(Refund|Demand)\b/i.exec(l.text);
    if (says && read.outcome === null) read.outcome = says[1]!.toLowerCase() === "refund" ? "refund" : "demand";
    // the rupee's mark before the figure is a sign, a letter of an old font or "Rs."
    const amount = /\bAmount\s+of\s+(?:Refund|Demand)\s*:\s*[^\d-]{0,5}?(-?\d[\d,]*(?:\.\d+)?)/i.exec(l.text);
    if (amount && read.amount === null) read.amount = parseAmount(amount[1]!);
  }
  read.formType = valueUnder(lines, /^ITR\s+Form\s+Type$/i);
  const order = valueUnder(lines, /^Intimation\s+Order\s+Date$/i);
  read.asOf = order ? isoOf(order) : null;
  // a revised or an updated return's order prints the first filing's day too: the return the order answers is the other
  const filed = valueUnder(lines, /^Date\s+of\s+Filing\b(?!.*\bOriginal\b)/i) ?? valueUnder(lines, /^Date\s+of\s+Filing\b/i);
  read.filedOn = filed ? isoOf(filed) : null;
}

function filingOf(formType: string | null): TaxFiling | undefined {
  if (formType === null) return undefined;
  if (/\bRevised\b/i.test(formType)) return "revised";
  if (/\bUpdated\b/i.test(formType)) return "updated";
  if (/\bBelated\b/i.test(formType)) return "belated";
  if (/\bOriginal\b/i.test(formType)) return "original";
  return "other";
}

/** A one-column table ("Sl.No. | Particulars | Amount"): a row a line, its label between its number and its figure. */
function readOneColumn(lines: readonly TextLine[], head: TextLine, page: number, problems: Problems): IntimationRow[] {
  const slHead = head.items.find((it) => SL_HEAD_RE.test(it.str.trim()))!;
  const amountHead = head.items.find((it) => AMOUNT_HEAD_RE.test(it.str.trim()))!;
  const em = Math.max(slHead.fontSize, 1);
  const rows: IntimationRow[] = [];
  for (const l of lines) {
    const first = l.items[0];
    const last = l.items[l.items.length - 1];
    if (!first || !last || !SL_RE.test(first.str.trim()) || first.x > slHead.x + slHead.width) continue;
    const sl = first.str.trim().padStart(2, "0");
    const cell = l.items.length > 1 && last.x >= amountHead.x - 6 * em ? cellOf(last.str.trim()) : null;
    const label = textOf(l.items.slice(1, cell ? -1 : undefined));
    if (!cell || label === "") {
      problems.held.push(t("imports.taxDocs.intimation.figure", { row: sl, page, printed: l.text }));
      continue;
    }
    rows.push({ page, sl, marks: [], code: sl, label, heading: "", under: [], computed: cell });
  }
  return rows;
}

/** Table B's lines: a number, the year, three figures set under "Claimed", "Matched" and "Mismatch", and a reason that wraps. */
function readMismatches(lines: readonly TextLine[], table: string, title: string, page: number, problems: Problems): IntimationMismatch[] {
  const find = (re: RegExp) => lines.flatMap((l) => l.items).find((it) => re.test(it.str.trim()));
  const [slHead, claimed, matched, mismatch, reason] = [find(SL_HEAD_RE), find(/^Claimed$/i), find(/^Matched$/i), find(/^Mismatch$/i), find(/^Reason\b/i)];
  if (!slHead || !claimed || !matched || !mismatch || !reason) {
    problems.held.push(t("imports.taxDocs.intimation.unknownTable", { page, heading: `Table ${table} : ${title}` }));
    return [];
  }
  const em = Math.max(slHead.fontSize, 1);
  const below = Math.max(claimed.y, matched.y, mismatch.y, slHead.y);
  const body = lines.filter((l) => l.y > below + 0.5 * em);
  const out: IntimationMismatch[] = [];
  body.forEach((l, at) => {
    const first = l.items[0];
    if (!first || !SL_RE.test(first.str.trim()) || first.x > slHead.x + slHead.width) return;
    const figures = l.items.filter((it) => it.x >= claimed.x - 3 * em && it.x < reason.x - em && FIGURE_RE.test(it.str.trim())).map((it) => parseAmount(it.str.trim()));
    const year = l.items.find((it) => it !== first && it.x < claimed.x - 3 * em && /^(?:19|20)\d{2}$/.test(it.str.trim()));
    if (figures.length !== 3 || figures.some((f) => f === null)) {
      problems.held.push(t("imports.taxDocs.intimation.mismatchRow", { page, serial: first.str.trim() }));
      return;
    }
    // the reason wraps above and below the line with the figures
    const words: { y: number; text: string }[] = [];
    const take = (line: TextLine) => {
      const items = line.items.filter((it) => it.x >= reason.x - em);
      if (items.length > 0) words.push({ y: line.y, text: textOf(items) });
      return items.length > 0 && items.length === line.items.length;
    };
    take(l);
    for (let j = at - 1, y = l.y; j >= 0 && y - body[j]!.y <= 1.5 * em && take(body[j]!); j--) y = body[j]!.y;
    for (let j = at + 1, y = l.y; j < body.length && body[j]!.y - y <= 1.5 * em && take(body[j]!); j++) y = body[j]!.y;
    const [c, m, d] = figures as [Dec, Dec, Dec];
    if (!c.minus(m).eq(d)) problems.held.push(t("imports.taxDocs.intimation.mismatchSum", { page, serial: first.str.trim(), claimed: money(c), matched: money(m), mismatch: money(d) }));
    out.push({ table, title, serial: first.str.trim(), year: year?.str.trim() ?? "", claimed: c, matched: m, mismatch: d, reason: squash(words.sort((a, b) => a.y - b.y).map((w) => w.text).join(" ")) });
  });
  return out;
}

/** Everything the order's English pages print, and what in them does not agree with itself. */
export function readIntimationPages(pages: readonly PdfPage[]): IntimationRead {
  const read: IntimationRead = { section: null, fy: null, outcome: null, amount: null, formType: null, filedOn: null, asOf: null, tables: [], mismatches: [], held: [], notes: [] };
  const problems: Problems = { held: read.held, notes: read.notes };
  const builder = new TableBuilder(problems);
  const oneColumn: IntimationTable[] = [];
  let firstLines: TextLine[] | null = null;
  pages.forEach((page, index) => {
    const at = index + 1;
    const lines = pageLines(page);
    for (const l of lines) {
      const m = PAGE_OF_RE.exec(l.text);
      if (m && (Number(m[1]) !== at || Number(m[2]) !== pages.length)) read.held.push(t("imports.taxDocs.intimation.pageNumber", { page: at, pages: pages.length, printed: Number(m[1]), printedPages: Number(m[2]) }));
    }
    const title = lines.slice(0, 4).map((l) => TITLE_RE.exec(l.text)).find((m) => m !== null);
    if (title && read.section === null) read.section = squash(title[1]!).replace(/\s+/g, "");
    if (title && firstLines === null && lines.some((l) => l.items.some((it) => /^ITR\s+Form\s+Type$/i.test(it.str.trim())))) {
      firstLines = lines;
      readHead(lines, read);
    }
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      const slHead = l.items.find((it) => SL_HEAD_RE.test(it.str.trim()));
      const named = TABLE_RE.exec(l.text);
      if (named) {
        // a lettered table runs to the next one; its own heading has a "Sl.No." of its own
        const next = lines.findIndex((x, j) => j > i && TABLE_RE.test(x.text));
        const end = next < 0 ? lines.length : next;
        const part = lines.slice(i + 1, end).filter((x) => !PAGE_OF_RE.test(x.text));
        if (UNMATCHED_RE.test(named[2]!)) read.mismatches.push(...readMismatches(part, named[1]!.toUpperCase(), squash(named[2]!), at, problems));
        else read.held.push(t("imports.taxDocs.intimation.unknownTable", { page: at, heading: squash(l.text) }));
        i = end - 1;
        continue;
      }
      if (!slHead) continue;
      const next = lines.findIndex((x, j) => j > i && (TABLE_RE.test(x.text) || x.items.some((it) => SL_HEAD_RE.test(it.str.trim()))));
      const end = next < 0 ? lines.length : next;
      const body = lines.slice(i + 1, end).filter((x) => !PAGE_OF_RE.test(x.text));
      const particulars = l.items.find((it) => PARTICULARS_RE.test(it.str.trim()));
      const heads = l.items.find((it) => HEADS_RE.test(it.str.trim()));
      const em = Math.max(slHead.fontSize, 1);
      if (particulars && heads) {
        // the two figure headings stand beside the heading line or just under it, each over one or two lines
        const band = lines.filter((x) => Math.abs(x.y - l.y) <= 4 * em).flatMap((x) => x.items);
        const filed = band.find((it) => FILED_HEAD_RE.test(it.str.trim()));
        const computed = band.find((it) => COMPUTED_HEAD_RE.test(it.str.trim()));
        if (!filed || !computed) read.held.push(t("imports.taxDocs.intimation.noColumns", { page: at }));
        else {
          const z: Zones = { slRight: slHead.x + slHead.width, heads: heads.x, figures: filed.x, computed: computed.x, em };
          // the headings' own lines are not rows
          const from = body.findIndex((x) => x.y - l.y > 4 * em || !x.items.every((it) => it.x >= z.figures - em && cellOf(it.str.trim()) === null));
          builder.start(lines.slice(0, i).some((x) => RETURN_DETAILS_RE.test(x.text)) ? "summary" : "long");
          for (const block of blocksOf(from < 0 ? [] : body.slice(from), z, at)) builder.add(block, em);
        }
      } else if (particulars && l.items.some((it) => AMOUNT_HEAD_RE.test(it.str.trim())) && lines.slice(0, i).some((x) => REBATE_TITLE_RE.test(x.text))) {
        oneColumn.push({ kind: "rebate", columns: 1, rows: readOneColumn(body, l, at, problems) });
      } else read.held.push(t("imports.taxDocs.intimation.unknownTable", { page: at, heading: squash(l.text) }));
      i = end - 1;
    }
  });
  read.tables = [...builder.tables, ...oneColumn];
  // the long table that speaks of the updated return is its own, not the computation
  for (const table of read.tables) if (table.kind === "computation" && table.rows.some((r) => /\bupdated\s+(?:ITR|income|return)\b/i.test(r.label))) table.kind = "updated";
  return read;
}

// -- The document ---------------------------------------------------------------------------------------------------------------

const PREFIX: Record<IntimationTableKind, string> = { computation: "", summary: "summary.", updated: "updated.", rebate: "87A." };
const COLUMN_BASIS: Record<Column, TaxBasis> = { filed: "filed", computed: "computed" };

function sequenceProblems(table: IntimationTable, held: string[]): void {
  const first = table.rows[0]?.label ?? "";
  const numbers = [...new Set(table.rows.map((r) => Number(r.sl)))].sort((a, b) => a - b);
  const missing: number[] = [];
  for (let n = 1; n <= (numbers[numbers.length - 1] ?? 0); n++) if (!numbers.includes(n)) missing.push(n);
  if (missing.length > 0) held.push(t("imports.taxDocs.intimation.rowMissing", { first, missing: missing.map((n) => String(n).padStart(2, "0")).join(", ") }));
  // sub-rows lettered from (a) run on without a gap
  const groups = new Map<string, string[]>();
  for (const r of table.rows) {
    if (r.marks.length === 0) continue;
    const parent = `${r.sl}${r.marks.slice(0, -1).map((m) => `(${m})`).join("")}`;
    groups.set(parent, [...(groups.get(parent) ?? []), r.marks[r.marks.length - 1]!]);
  }
  for (const [parent, marks] of groups) {
    if (!/^a$/i.test(marks[0] ?? "") || !marks.every((m) => /^[a-z]$/i.test(m))) continue;
    const start = marks[0]!.charCodeAt(0);
    if (!marks.every((m, i) => m.charCodeAt(0) === start + i)) held.push(t("imports.taxDocs.intimation.subRows", { row: parent, marks: marks.map((m) => `(${m})`).join(", ") }));
  }
}

/** The order as the app keeps it. */
export function intimationDoc(read: IntimationRead & { fy: number }): TaxDoc {
  const held = [...read.held];
  const notes = [...read.notes];
  const entries: TaxDocEntry[] = [];
  const doc = (): TaxDoc => {
    const filing = filingOf(read.formType);
    return { kind: "intimation", fy: read.fy, asOf: read.asOf, ...(read.section ? { form: read.section } : {}), ...(filing ? { filing } : {}), ...(read.filedOn ? { filedOn: read.filedOn } : {}), ...(regime ? { regime } : {}), entries, warnings: [...held, ...notes] };
  };
  let regime: "new" | "old" | undefined;
  if (read.section === null) {
    held.push(t("imports.taxDocs.intimation.noEnglish"));
    return doc();
  }
  if (read.asOf === null) held.push(t("imports.taxDocs.intimation.noOrderDate"));
  if (read.filedOn === null) held.push(t("imports.taxDocs.intimation.noFilingDate"));
  if (read.formType !== null && filingOf(read.formType) === "other") notes.push(t("imports.taxDocs.intimation.ownFiling", { printed: read.formType }));
  const computations = read.tables.filter((x) => x.kind === "computation");
  const computation = computations[0];
  if (!computation || computations.length > 1 || computation.rows.length === 0) {
    held.push(computations.length > 1 ? t("imports.taxDocs.intimation.twoComputations") : t("imports.taxDocs.intimation.noComputation"));
    return doc();
  }

  for (const table of read.tables) {
    sequenceProblems(table, held);
    const { checks } = formulaChecks(table);
    const failed = checks.filter((c) => !c.ok);
    for (const c of failed) {
      const both = table.columns === 1 || failed.some((o) => o.row === c.row && o.column !== c.column);
      const [row, label, printed, expected] = [`${PREFIX[table.kind]}${c.row.code}`, c.row.label, money(c.printed), money(c.expected)];
      if (both) {
        if (c.column === "computed" || table.columns === 1) held.push(t("imports.taxDocs.intimation.formulaBoth", { row, label, printed, expected }));
      } else notes.push(c.column === "filed" ? t("imports.taxDocs.intimation.formulaFiled", { row, label, printed, expected }) : t("imports.taxDocs.intimation.formulaComputed", { row, label, printed, expected }));
    }
  }

  // an unsigned balance is a refund where the taxes paid are more than the aggregate liability, a demand otherwise
  const paidRow = [...computation.rows].reverse().find((r) => {
    const place = intimationPlace("computation", r);
    return typeof place === "object" && place !== null && place.topic === "tax.paid" && place.level === "total";
  });
  const liabilityRow = [...computation.rows].reverse().find((r) => AGGREGATE_RE.test(r.label));
  const wayOf = (column: Column): TaxTopic | null => {
    const paid = amountOf(paidRow?.[column]);
    const liability = amountOf(liabilityRow?.[column]);
    return paid === null || liability === null ? null : paid.gt(liability) ? "tax.refund" : "tax.demand";
  };

  interface Placed {
    table: IntimationTable;
    row: IntimationRow;
    column: Column;
    amount: Dec;
    fit: Fit;
    /** A figure of the short table's own, kept whatever the computation says. */
    own: boolean;
  }
  const unknown = new Set<string>();
  const placed: Placed[] = [];
  for (const table of read.tables) {
    for (const row of table.rows) {
      const place = intimationPlace(table.kind, row);
      if (place === "skip") continue;
      // the short table's "Taxation option": a Yes or a No, under the second heading where the two differ
      const flag = row.computed?.kind === "flag" ? row.computed : row.filed?.kind === "flag" ? row.filed : null;
      if (flag) {
        const says = intimationRegime(row.label, flag.yes);
        if (says) regime ??= says;
        else notes.push(t("imports.taxDocs.intimation.ownOption", { label: row.label }));
        continue;
      }
      for (const column of BASES) {
        const amount = amountOf(row[column]);
        if (amount === null) continue;
        let fit: Fit;
        if (place === "balance" || place === "net") {
          const way = wayOf(column);
          if (way === null) notes.push(t("imports.taxDocs.intimation.balanceWay", { row: `${PREFIX[table.kind]}${row.code}`, label: row.label }));
          fit = total(way ?? "other");
        } else if (place === null) {
          unknown.add(`${PREFIX[table.kind]}${row.code}\u0000${row.label}`);
          fit = OTHER;
        } else fit = place;
        placed.push({ table, row, column, amount, fit, own: place === "net" });
      }
    }
  }
  for (const key of unknown) {
    const [row, label] = key.split("\u0000") as [string, string];
    notes.push(t("imports.taxDocs.intimation.ownRow", { row, label }));
  }

  // the short table and the 87A table repeat the computation: a row of theirs is checked against it and kept only when it is not there
  const main = placed.filter((p) => p.table.kind === "computation" || p.table.kind === "updated");
  const keep = (p: Placed): boolean => {
    if (p.table.kind === "computation" || p.table.kind === "updated" || p.own) return true;
    const same = main.filter((o) => o.column === p.column && (p.fit.topic === "other" || o.fit.topic === p.fit.topic));
    if (p.fit.topic === "other") return !same.some((o) => o.amount.eq(p.amount));
    if (same.length === 0) return true;
    if (!same.some((o) => o.amount.minus(p.amount).abs().lt(INTIMATION_ROUNDING))) {
      const [row, label, amount, found] = [`${PREFIX[p.table.kind]}${p.row.code}`, p.row.label, money(p.amount), [...new Set(same.map((o) => money(o.amount)))].join(", ")];
      held.push(p.column === "filed" ? t("imports.taxDocs.intimation.repeatFiled", { row, label, amount, found }) : t("imports.taxDocs.intimation.repeatComputed", { row, label, amount, found }));
    }
    return false;
  };
  for (const p of placed) {
    if (!keep(p)) continue;
    const detail: Record<string, string> = { ...(p.fit.detail ?? {}) };
    if (p.row.heading !== "") detail.heading = p.row.heading;
    if (p.row.under.length > 0) detail.under = p.row.under.join(" > ");
    if (p.table.kind !== "computation") detail.table = p.table.kind;
    entries.push({ topic: p.fit.topic, code: `${PREFIX[p.table.kind]}${p.row.code}`, label: p.row.label, amount: p.amount, basis: COLUMN_BASIS[p.column], level: p.fit.level, ...(Object.keys(detail).length > 0 ? { detail } : {}) });
  }
  for (const m of read.mismatches) {
    const detail: Record<string, string> = { table: m.table, mismatch: m.mismatch.toString() };
    if (m.year !== "") detail.year = m.year;
    if (m.reason !== "") detail.reason = m.reason;
    for (const [basis, amount] of [["filed", m.claimed], ["computed", m.matched]] as const) entries.push({ topic: "other", code: `${m.table}.${m.serial}`, label: m.title, amount, basis, level: "item", detail: { ...detail } });
  }

  // the first page's refund or demand is the last such row of a table, as computed
  if (read.outcome !== null) {
    const topic: TaxTopic = read.outcome === "refund" ? "tax.refund" : "tax.demand";
    const lasts = read.tables.map((table) => [...placed].reverse().find((p) => p.table === table && p.column === "computed" && p.fit.topic === topic)).filter((p): p is Placed => p !== undefined);
    const refund = read.outcome === "refund";
    const amount = read.amount;
    if (amount === null) held.push(refund ? t("imports.taxDocs.intimation.refundAmount") : t("imports.taxDocs.intimation.demandAmount"));
    else if (lasts.length === 0) held.push(refund ? t("imports.taxDocs.intimation.refundNoRow", { amount: money(amount) }) : t("imports.taxDocs.intimation.demandNoRow", { amount: money(amount) }));
    else if (!lasts.some((p) => p.amount.eq(amount))) {
      const found = [...new Set(lasts.map((p) => money(p.amount)))].join(", ");
      held.push(refund ? t("imports.taxDocs.intimation.refundDiffers", { amount: money(amount), found }) : t("imports.taxDocs.intimation.demandDiffers", { amount: money(amount), found }));
    }
  }
  return doc();
}

/** Whether a PDF's pages are an intimation order: 0.95 with its English pages, 0.6 for one printed in Hindi only, else 0. */
export function intimationConfidence(pages: readonly PdfPage[]): number {
  let hindiOnly = false;
  for (const [index, page] of pages.entries()) {
    const lines = pageLines(page);
    const titled = lines.slice(0, 4).some((l) => TITLE_RE.test(l.text));
    if (titled && lines.some((l) => l.items.some((it) => /^ITR\s+Form\s+Type$/i.test(it.str.trim()))) && lines.some((l) => RETURN_DETAILS_RE.test(l.text))) return 0.95;
    // the Hindi first page: the section in its title, the order's reference ("CPC/2627/A3/…") and the return's form
    if (index === 0) hindiOnly = lines.slice(0, 4).some((l) => /\b143\(1\)/.test(l.text)) && lines.some((l) => /\bCPC\/\d{4}\/[A-Z]\d\//.test(l.text)) && lines.some((l) => l.items.some((it) => /^ITR\s*-?\s*\d/.test(it.str.trim())));
  }
  return hindiOnly ? 0.6 : 0;
}

export const intimationPdf: TaxDocReader = {
  id: "intimation_pdf",
  kind: "intimation",
  label: "Income-tax intimation order (PDF)",

  async detect(input: ParseInput): Promise<number> {
    if (!isPdfInput(input)) return 0;
    try {
      return intimationConfidence(await pdfPagesFor(input));
    } catch (e) {
      // a protected PDF asks for its password; a file that cannot be opened is not this order
      if (e instanceof PdfPasswordError) throw e;
      return 0;
    }
  },

  async read(input: ParseInput): Promise<TaxDoc> {
    const pages = await pdfPagesFor(input);
    const read = readIntimationPages(pages);
    // an order with no English page still prints its assessment year in figures
    const fy = read.fy ?? (pages[0] ? yearOf(pageLines(pages[0])) : null);
    if (fy === null) throw new Error(t("imports.taxDocs.intimation.noYear"));
    return intimationDoc({ ...read, fy });
  },
};
