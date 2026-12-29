// The income-tax department's Taxpayer Information Summary (TIS), the PDF downloaded beside the Annual Information Statement.
// One layout for every year from FY 2021-22, read by position:
//   - the first page: "Taxpayer Information Summary (TIS) | Financial Year | 2025-26", a block of personal details (nothing of
//     it is kept), then the summary table "SR. NO. | INFORMATION CATEGORY | PROCESSED BY SYSTEM | ACCEPTED BY TAXPAYER/
//     CONFIRMED BY SOURCE" with one row a category, and under it the department's notes on what its three figures mean;
//   - from the second page, after the line "Annexure to Taxpayer Information Summary (TIS)", per category: the summary's
//     table again with the category's one row, then the table of its lines, "SR. NO. | PART | INFORMATION DESCRIPTION |
//     INFORMATION SOURCE | AMOUNT DESCRIPTION | REPORTED BY SOURCE | PROCESSED BY SYSTEM | ACCEPTED BY TAXPAYER/CONFIRMED BY
//     SOURCE". Headings wrap over two to four lines and not the same way in every table; the text columns start where their
//     headings start and move from table to table; the figures are set against the right edge of their headings. A cell
//     wraps too (a description over four lines, a reporter's name over three), so a row is put together by position: it
//     starts on the line with its number in the first column and takes the lines under it until the next number;
//   - a table that does not fit its page goes on at the top of the next under its own heading again (never the category's
//     row again), and a category's row can stand at the foot of one page with its lines on the next;
//   - every page ends with "Download ID", "Generation Date : 15/06/2026, 09:30:12" and "Page 2 of 5"; pages after the first
//     open with "PAN | Name | Financial Year" and their values.
//
// What is kept:
//   - the financial year (the title's) and the day the summary was generated;
//   - per category, the summary's two figures as totals (processed, accepted). The topic comes from the written table
//     below, by the category's whole name; a category the table lacks is kept as "other" under its printed name, with a note;
//   - per line of the annexure, each figure it prints (reported, processed, accepted; "-" is no figure) as an item: the
//     code is the last bracket of the description that holds a digit ("SFT-015", "Section 194A", "u/s 206C(1G(a))",
//     "Purpose Code: S0305", spaces round a hyphen left out so "SFT - 017" and "SFT-017" are one code), the label the
//     description without that bracket; a description with no such bracket ("Sale of listed equity share (Depository)") is its
//     own code. The reporter's name is joined across its lines and loses the identifier printed after it (the last bracket
//     that follows a space: a PAN, a TAN, a PAN with a code). A bracket set against the name ("MUTUAL FUND(101)") is the name's.
//
// It must agree with itself, or the file is held (a note that reads as unread):
//   - the same income is often listed twice, once from a statement of financial transactions (SFT) and once from a TDS
//     statement; the department's processing drops one of the two, and the line dropped prints "-" under "processed" and
//     "accepted". So a category's processed total is the sum of the processed figures its lines print, and its accepted
//     total the sum of their accepted figures: both are checked;
//   - a category's row in the annexure is its row of the summary; every category of the summary has its lines and no other
//     category has; rows are numbered on from 1 with none missing; every row prints each of its figures (or "-");
//   - every table heading is one of the two above; every line of the annexure is a table's; every page prints its own
//     number and the number of pages read; every page is of the title's financial year.

import type { IsoDate } from "@/core/model/dates";
import { ZERO, type Dec } from "@/core/model/decimal";
import { t } from "@/strings";
import { financialYear, money } from "@/strings/format";
import { isPdfInput, pageLines, pdfPagesFor, type TextLine } from "../importers/bespoke/helpers";
import type { ParseInput } from "../importers/bespoke/types";
import { parseAmount } from "../importers/generic/parse";
import { PdfPasswordError, type PdfPage, type PdfTextItem } from "../importers/pdf/extract";
import { fyOfLabel, type TaxBasis, type TaxDoc, type TaxDocEntry, type TaxDocReader, type TaxTopic } from "./types";

const TITLE_RE = /^Taxpayer\s+Information\s+Summary\s*\(TIS\)\s+Financial\s+Year\s+(\d{4}\s*-\s*\d{2,4})\b/i;
const ANNEXURE_RE = /\bAnnexure\s+to\s+Taxpayer\s+Information\s+Summary\b/i;
const DOWNLOAD_RE = /^Download\s+ID\b/i;
const GENERATED_RE = /\bGeneration\s+Date\s*:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\b/i;
const PAGE_OF_RE = /\bPage\s+(\d+)\s+of\s+(\d+)\s*$/i;
const FY_RE = /^\d{4}\s*-\s*\d{2,4}$/;
const SERIAL_RE = /^\d+$/;
/** A figure as the summary prints it: whole rupees with Indian grouping; paise are read too. */
const FIGURE_RE = /^-?\d[\d,]*(?:\.\d+)?$/;
/** No figure: the line was dropped as a duplicate, or the source gave none. */
const NONE_RE = /^[-–—]$/;
/** How far from a column's edge a piece of text may stand and still be in it. */
const SLACK = 3;
/** How much of a heading that was not recognised a note shows. */
const HEADING_SHOWN = 200;
/** A line this many font sizes under the one before is no continuation of a row (a cell's lines are 1.2 apart, rows 1.8). */
const FAR = 2.5;

// -- Categories ---------------------------------------------------------------------------------------------------------------

/**
 * The department's information categories that are one of the app's topics, by the category's whole name (case and spacing
 * apart). Whole names, because the list also has "Sale of land or building", "Rent payment" and "Purchase of vehicle",
 * which are none of these. A category that is not here is kept as "other" under its printed name.
 */
export const TIS_CATEGORY_TOPICS: readonly [RegExp, TaxTopic, known?: boolean][] = [
  [/^salary$/, "salary"],
  [/^rent received$/, "rent"],
  [/^dividend$/, "dividend"],
  [/^interest from savings bank$/, "interest.savings"],
  [/^interest from deposits?$/, "interest.deposit"],
  [/^interest from others$/, "interest.other"],
  [/^interest from income tax refund$/, "interest.refund"],
  [/^interest on bonds and government securities$/, "interest.securities"],
  [/^sale of securities and units of mutual funds?$/, "gains.sale"],
  [/^purchase of securities and units of mutual funds?$/, "gains.purchase"],
  [/^business receipts$/, "business"],
  [/^outward foreign remittance ?\/ ?purchase of foreign currency$/, "remittance"],
  // a category of its own by the contract (types.ts): kept as "other" knowingly, so without the note
  [/^miscellaneous payments?$/, "other"],
];

/** The topic a category's printed name stands for, or null when the table does not have it. */
export function tisTopic(category: string): TaxTopic | null {
  const name = category.replace(/\s+/g, " ").trim().toLowerCase();
  return TIS_CATEGORY_TOPICS.find(([re]) => re.test(name))?.[1] ?? null;
}

// -- A line's texts -----------------------------------------------------------------------------------------------------------

/** A cell's lines as one text: a line that ends in "/" runs on into the next ("TDS/" + "TCS", "Amount paid/" + "credited"). */
const joined = (lines: readonly string[]): string =>
  lines
    .reduce((a, l) => (a === "" ? l : a.endsWith("/") ? a + l : `${a} ${l}`), "")
    .replace(/\s+/g, " ")
    .trim();

/** The outermost brackets of a text, each with where it stands. */
function brackets(text: string): { from: number; to: number; inner: string }[] {
  const out: { from: number; to: number; inner: string }[] = [];
  let depth = 0;
  let from = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") {
      if (depth === 0) from = i;
      depth += 1;
    } else if (text[i] === ")" && depth > 0) {
      depth -= 1;
      if (depth === 0) out.push({ from, to: i + 1, inner: text.slice(from + 1, i) });
    }
  }
  return out;
}

/**
 * A description's code and what is left of it: the code is its last bracket that holds a digit ("(SFT-016)", "(Section
 * 194K)", "(u/s 206C(1G(a)))", "(Purpose Code: S0305)"); "(Depository)" and "(RTA)" are words of the description. A
 * description with no code is its own.
 */
export function tisCode(description: string): { code: string; label: string } {
  const at = brackets(description)
    .filter((b) => /\d/.test(b.inner))
    .at(-1);
  if (!at) return { code: description, label: description };
  const code = at.inner
    .replace(/\s*-\s*/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  const label = `${description.slice(0, at.from)} ${description.slice(at.to)}`
    .replace(/\s+/g, " ")
    .replace(/^[-–\s]+|[-–\s]+$/g, "");
  return { code, label: label || description };
}

/**
 * A reporter's name without the identifier printed after it: the last bracket, where it follows a space and holds no space
 * (or, broken over two lines, capitals and digits only). "(I)" in "SERVICES(I) LIMITED" and "(101)" in "MUTUAL FUND(101)"
 * stay: they are set against the name.
 */
export function tisParty(source: string): string {
  const m = /^(?:(.*\S)\s+)?\(([^()]*)\)$/.exec(source.trim());
  if (!m) return source.trim();
  const inner = m[2]!.trim();
  const identifier = !/\s/.test(inner) || (/^[A-Z0-9.\s]+$/.test(inner) && /\d/.test(inner));
  return identifier ? (m[1] ?? "") : source.trim();
}

// -- The tables ---------------------------------------------------------------------------------------------------------------

type Figure = Dec | null;

export interface TisCategory {
  serial: number;
  name: string;
  processed: Figure;
  accepted: Figure;
}

export interface TisLine {
  serial: number;
  /** "SFT", "TDS/TCS", "Other". */
  part: string;
  description: string;
  /** The reporter as printed, its identifier too: never kept, see `tisParty`. */
  source: string;
  /** What the figures are ("Total Dividend amount", "Amount paid/credited"). */
  amountIs: string;
  reported: Figure;
  processed: Figure;
  accepted: Figure;
}

export interface TisRead {
  fy: number | null;
  asOf: IsoDate | null;
  summary: TisCategory[];
  annexure: { category: TisCategory; lines: TisLine[] }[];
  /** What does not agree or was not read: each holds the file. */
  problems: string[];
}

type TableKind = "categories" | "lines";

/** The two tables: how many pieces their heading's first line has, what each is, and what each column's heading reads in all. */
const TABLES: readonly { kind: TableKind; first: readonly RegExp[]; whole: readonly string[]; figures: number }[] = [
  {
    kind: "categories",
    first: [/^SR\.? ?NO\.?$/, /^INFORMATION( CATEGORY)?$/, /^PROCESSED\b/, /^ACCEPTED\b/],
    whole: ["SR. NO.", "INFORMATION CATEGORY", "PROCESSED BY SYSTEM", "ACCEPTED BY TAXPAYER/CONFIRMED BY SOURCE"],
    figures: 2,
  },
  {
    kind: "lines",
    first: [/^SR\.? ?NO\.?$/, /^PART$/, /^INFORMATION( DESCRIPTION)?$/, /^INFORMATION( SOURCE)?$/, /^AMOUNT( DESCRIPTION)?$/, /^REPORTED\b/, /^PROCESSED\b/, /^ACCEPTED\b/],
    whole: ["SR. NO.", "PART", "INFORMATION DESCRIPTION", "INFORMATION SOURCE", "AMOUNT DESCRIPTION", "REPORTED BY SOURCE", "PROCESSED BY SYSTEM", "ACCEPTED BY TAXPAYER/CONFIRMED BY SOURCE"],
    figures: 3,
  },
];

const rightOf = (it: PdfTextItem) => it.x + it.width;
/** A heading's words, so that however it wraps it reads one way. */
const headingText = (s: string) =>
  s
    .toUpperCase()
    .replace(/\s+/g, " ")
    .replace(/ ?\/ ?/g, "/")
    .trim();
const isHeadingStart = (l: TextLine) => TABLES[0]!.first[0]!.test(headingText(l.items[0]!.str));

interface Columns {
  kind: TableKind;
  /** Where each text column starts. */
  left: number[];
  /** The right edge of each figure column. */
  right: number[];
}

/**
 * A table's columns from its heading's lines: the first line names every column and gives its place; a piece of a later
 * line belongs to the text column it starts with or the figure column it ends with. Null when the heading is neither table's.
 */
function columnsOf(lines: readonly TextLine[]): Columns | null {
  const first = lines[0]!.items;
  const table = TABLES.find((x) => x.first.length === first.length && x.first.every((re, i) => re.test(headingText(first[i]!.str))));
  if (!table) return null;
  const texts = table.first.length - table.figures;
  const left = first.slice(0, texts).map((it) => it.x);
  const right = first.slice(texts).map(rightOf);
  const words = first.map((it) => [it.str]);
  for (const l of lines.slice(1)) {
    for (const it of l.items) {
      let at = left.findIndex((x) => Math.abs(it.x - x) <= SLACK);
      if (at < 0) {
        const edge = right.findIndex((x) => Math.abs(rightOf(it) - x) <= SLACK);
        at = edge < 0 ? -1 : texts + edge;
      }
      if (at < 0) return null;
      words[at]!.push(it.str);
    }
  }
  return words.every((w, i) => headingText(w.join(" ")) === table.whole[i]) ? { kind: table.kind, left, right } : null;
}

/** A row as it is put together: its number, each text column's lines, each figure column's figure. */
interface Row {
  serial: number;
  text: string[][];
  figures: (Figure | undefined)[];
  /** A piece that could not be placed, or two figures in one column. */
  bad: boolean;
}

function addPieces(row: Row, cols: Columns, items: readonly PdfTextItem[]): void {
  const lastText = cols.left[cols.left.length - 1]!;
  for (const it of items) {
    const str = it.str.trim();
    if (str === "") continue;
    const figure = FIGURE_RE.test(str);
    if (figure || NONE_RE.test(str)) {
      const at = cols.right.findIndex((x) => Math.abs(rightOf(it) - x) <= SLACK);
      if (at >= 0) {
        const value = figure ? parseAmount(str) : null;
        if (row.figures[at] !== undefined || (figure && value === null)) row.bad = true;
        else row.figures[at] = value;
        continue;
      }
      // a figure past where the last text column starts, under no figure column: it is not its row's text
      if (figure && it.x > lastText + SLACK) {
        row.bad = true;
        continue;
      }
    }
    let at = -1;
    cols.left.forEach((x, i) => {
      if (x <= it.x + SLACK) at = i;
    });
    // the first column holds the row's number and nothing else
    if (at <= 0) row.bad = true;
    else row.text[at]!.push(str);
  }
}

const dayOf = (d: string, m: string, y: string): IsoDate | null => {
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return date.getUTCFullYear() === Number(y) && date.getUTCMonth() === Number(m) - 1 && date.getUTCDate() === Number(d) ? date.toISOString().slice(0, 10) : null;
};

const sameName = (a: string, b: string) => a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();
const sameFigure = (a: Figure, b: Figure) => (a === null || b === null ? a === b : a.eq(b));

/** Everything the summary's pages print, and what in them does not agree. */
export function readTisPages(pages: readonly PdfPage[]): TisRead {
  const read: TisRead = { fy: null, asOf: null, summary: [], annexure: [], problems: [] };
  const problems = read.problems;
  let inAnnexure = false;
  let current: TisRead["annexure"][number] | null = null;

  for (const page of pages) {
    const at = page.pageNumber;
    // a page's lines are: its own heading's, a table heading's, a table's rows, a table's whose heading was not recognised, or none of these
    let mode: "none" | "pageHead" | "heading" | "rows" | "unknown" = "none";
    let heading: TextLine[] = [];
    let cols: Columns | null = null;
    let row: Row | null = null;
    let lastY = 0;
    let numbered = false;
    let stray = 0;
    let orphaned = false;

    const closeRow = () => {
      if (!row || !cols) return;
      const done = row;
      row = null;
      const figures = done.figures.map((f) => f ?? null);
      const whole = !done.bad && cols.right.every((_, i) => done.figures[i] !== undefined);
      if (cols.kind === "categories") {
        const category: TisCategory = { serial: done.serial, name: joined(done.text[1]!), processed: figures[0] ?? null, accepted: figures[1] ?? null };
        if (!whole || category.name === "") problems.push(t("imports.taxDocs.tis.categoryRow", { page: at, serial: done.serial }));
        if (!inAnnexure) {
          const before = read.summary.at(-1)?.serial ?? 0;
          if (category.serial !== before + 1) problems.push(t("imports.taxDocs.tis.summaryNumber", { serial: category.serial, before }));
          read.summary.push(category);
        } else if (!(current && current.category.serial === category.serial && sameName(current.category.name, category.name))) {
          current = { category, lines: [] };
          read.annexure.push(current);
        }
        return;
      }
      if (!current) {
        if (!orphaned) problems.push(t("imports.taxDocs.tis.linesWithoutCategory", { page: at }));
        orphaned = true;
        return;
      }
      const line: TisLine = { serial: done.serial, part: joined(done.text[1]!), description: joined(done.text[2]!), source: joined(done.text[3]!), amountIs: joined(done.text[4]!), reported: figures[0] ?? null, processed: figures[1] ?? null, accepted: figures[2] ?? null };
      if (!whole || line.description === "") problems.push(t("imports.taxDocs.tis.lineRow", { category: current.category.name, serial: done.serial, page: at }));
      const before = current.lines.at(-1)?.serial ?? 0;
      if (line.serial !== before + 1) problems.push(t("imports.taxDocs.tis.lineNumber", { category: current.category.name, serial: line.serial, before }));
      current.lines.push(line);
    };
    const unknownHeading = () => {
      const printed = heading.map((h) => h.text).join(" / ");
      problems.push(t("imports.taxDocs.tis.heading", { page: at, heading: printed.length > HEADING_SHOWN ? `${printed.slice(0, HEADING_SHOWN)}…` : printed }));
    };
    const closeTable = () => {
      closeRow();
      // a heading with no row under it on its page (the page ended) is said again on the next: it is checked all the same
      if (mode === "heading" && !columnsOf(heading)) unknownHeading();
      heading = [];
      cols = null;
      mode = "none";
    };

    for (const printed of pageLines(page)) {
      const l: TextLine = { ...printed, items: printed.items.filter((it) => it.str.trim() !== "") };
      if (l.items.length === 0) continue;
      const title = at === pages[0]?.pageNumber ? TITLE_RE.exec(l.text) : null;
      if (title && read.fy === null) {
        read.fy = fyOfLabel(title[1]!.replace(/\s+/g, ""));
        continue;
      }
      const pageOf = PAGE_OF_RE.exec(l.text);
      const generated = GENERATED_RE.exec(l.text);
      if (pageOf || generated || DOWNLOAD_RE.test(l.text)) {
        closeTable();
        if (generated && read.asOf === null) read.asOf = dayOf(generated[1]!, generated[2]!, generated[3]!);
        if (pageOf) {
          numbered = true;
          if (Number(pageOf[1]) !== at || Number(pageOf[2]) !== pages.length) problems.push(t("imports.taxDocs.tis.pageNumber", { page: at, pages: pages.length, printed: Number(pageOf[1]), printedPages: Number(pageOf[2]) }));
        }
        continue;
      }
      if (ANNEXURE_RE.test(l.text)) {
        closeTable();
        inAnnexure = true;
        continue;
      }
      if (l.items.length === 3 && /^PAN$/i.test(l.items[0]!.str.trim()) && /^Name$/i.test(l.items[1]!.str.trim()) && /^Financial\s+Year$/i.test(l.items[2]!.str.trim())) {
        closeTable();
        mode = "pageHead";
        continue;
      }
      if (isHeadingStart(l)) {
        closeTable();
        mode = "heading";
        heading = [l];
        continue;
      }
      if (mode === "pageHead") {
        // the values of "PAN | Name | Financial Year": the year is checked, nothing is kept
        const year = l.items.map((it) => it.str.trim()).find((s) => FY_RE.test(s));
        const fy = year ? fyOfLabel(year.replace(/\s+/g, "")) : null;
        if (fy !== null && read.fy !== null && fy !== read.fy) problems.push(t("imports.taxDocs.tis.otherYear", { page: at, year: financialYear(fy), titleYear: financialYear(read.fy) }));
        continue;
      }
      if (mode === "heading") {
        const lead = l.items[0]!;
        const starts = SERIAL_RE.test(lead.str.trim()) && Math.abs(lead.x - heading[0]!.items[0]!.x) <= SLACK;
        if (!starts) {
          heading.push(l);
          continue;
        }
        cols = columnsOf(heading);
        if (!cols) {
          unknownHeading();
          mode = "unknown";
          continue;
        }
        mode = "rows";
      }
      if (mode === "rows" && cols) {
        const lead = l.items[0]!;
        const serial = SERIAL_RE.test(lead.str.trim()) && Math.abs(lead.x - cols.left[0]!) <= SLACK ? Number(lead.str.trim()) : null;
        if (serial !== null) {
          closeRow();
          row = { serial, text: cols.left.map(() => []), figures: cols.right.map(() => undefined), bad: false };
          addPieces(row, cols, l.items.slice(1));
          lastY = l.y;
          continue;
        }
        const far = l.y - lastY > FAR * Math.max(lead.fontSize, 1);
        if (row && !far && lead.x >= cols.left[0]! - SLACK) {
          addPieces(row, cols, l.items);
          lastY = l.y;
          continue;
        }
        // the table has ended: what follows it on the first page is the department's notes
        closeTable();
      }
      if (mode === "none" && inAnnexure) stray += 1;
    }
    closeTable();
    if (stray > 0) problems.push(t("imports.taxDocs.tis.strayLines", { count: stray, page: at }));
    if (!numbered) problems.push(t("imports.taxDocs.tis.pageUnnumbered", { page: at }));
  }

  // the summary against the annexure, and each category's totals against its lines
  if (read.summary.length === 0) problems.push(t("imports.taxDocs.tis.noSummary"));
  for (const s of read.summary) {
    const own = read.annexure.filter((a) => sameName(a.category.name, s.name));
    if (own.length === 0) {
      problems.push(t("imports.taxDocs.tis.noLines", { category: s.name }));
      continue;
    }
    for (const a of own) {
      if (!sameFigure(a.category.processed, s.processed) || !sameFigure(a.category.accepted, s.accepted)) {
        problems.push(t("imports.taxDocs.tis.repeatDiffers", { category: s.name, processed: money(s.processed), accepted: money(s.accepted), againProcessed: money(a.category.processed), againAccepted: money(a.category.accepted) }));
      }
    }
    const lines = own.flatMap((a) => a.lines);
    const sum = (of: (l: TisLine) => Figure) => lines.reduce((acc, l) => acc.plus(of(l) ?? ZERO), ZERO);
    const processed = sum((l) => l.processed);
    const accepted = sum((l) => l.accepted);
    if (!(s.processed ?? ZERO).eq(processed)) problems.push(t("imports.taxDocs.tis.processedDiffers", { category: s.name, total: money(s.processed), sum: money(processed) }));
    if (!(s.accepted ?? ZERO).eq(accepted)) problems.push(t("imports.taxDocs.tis.acceptedDiffers", { category: s.name, total: money(s.accepted), sum: money(accepted) }));
  }
  for (const a of read.annexure) {
    if (!read.summary.some((s) => sameName(s.name, a.category.name))) problems.push(t("imports.taxDocs.tis.notInSummary", { category: a.category.name }));
  }
  return read;
}

// -- The document -------------------------------------------------------------------------------------------------------------

const BASES: readonly (TaxBasis & keyof TisLine)[] = ["reported", "processed", "accepted"];

/** The summary as the app keeps it: per category its two totals, then each figure of each of its lines. */
export function tisDoc(read: TisRead & { fy: number }): TaxDoc {
  const entries: TaxDocEntry[] = [];
  const warnings = [...read.problems];
  const noted = new Set<string>();
  const topicOf = (category: string): TaxTopic => {
    const topic = tisTopic(category);
    if (topic === null && !noted.has(category.toLowerCase())) {
      noted.add(category.toLowerCase());
      warnings.push(t("imports.taxDocs.tis.ownCategory", { category }));
    }
    return topic ?? "other";
  };
  const linesOf = (a: TisRead["annexure"][number]) => {
    const topic = topicOf(a.category.name);
    for (const l of a.lines) {
      const { code, label } = tisCode(l.description);
      const party = tisParty(l.source);
      const detail: Record<string, string> = { category: a.category.name };
      if (l.part) detail.part = l.part;
      if (l.amountIs) detail.amountIs = l.amountIs;
      for (const basis of BASES) {
        const amount = l[basis];
        if (amount !== null) entries.push({ topic, code, label, ...(party ? { party } : {}), amount, basis, level: "item", detail: { ...detail } });
      }
    }
  };
  for (const s of read.summary) {
    const topic = topicOf(s.name);
    if (s.processed !== null) entries.push({ topic, code: s.name, label: s.name, amount: s.processed, basis: "processed", level: "total" });
    if (s.accepted !== null) entries.push({ topic, code: s.name, label: s.name, amount: s.accepted, basis: "accepted", level: "total" });
    for (const a of read.annexure) if (sameName(a.category.name, s.name)) linesOf(a);
  }
  // lines under a category the summary does not have: kept, and the file is held for it
  for (const a of read.annexure) if (!read.summary.some((s) => sameName(s.name, a.category.name))) linesOf(a);
  return { kind: "tis", fy: read.fy, asOf: read.asOf, entries, warnings };
}

/**
 * Whether a PDF's first page is this summary's: a line that opens with its title and has the financial year beside it. The
 * Annual Information Statement, laid out alike, has its own title. A summary with no table of categories under the title
 * is still this document: it is read, and held for what it lacks.
 */
export function isTisFirstPage(lines: readonly TextLine[]): boolean {
  return lines.some((l) => TITLE_RE.test(l.text));
}

export const tisPdf: TaxDocReader = {
  id: "tis_pdf",
  kind: "tis",
  label: "Taxpayer Information Summary (PDF)",

  async detect(input: ParseInput): Promise<number> {
    if (!isPdfInput(input)) return 0;
    try {
      const pages = await pdfPagesFor(input);
      return pages[0] && isTisFirstPage(pageLines(pages[0])) ? 0.95 : 0;
    } catch (e) {
      // a protected PDF asks for its password; a file that cannot be opened is not this summary
      if (e instanceof PdfPasswordError) throw e;
      return 0;
    }
  },

  async read(input: ParseInput): Promise<TaxDoc> {
    const read = readTisPages(await pdfPagesFor(input));
    if (read.fy === null) throw new Error(t("imports.taxDocs.tis.noYear"));
    return tisDoc({ ...read, fy: read.fy });
  },
};
