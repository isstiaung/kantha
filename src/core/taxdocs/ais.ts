// The income-tax department's Annual Information Statement (AIS), the PDF downloaded from the compliance portal. One layout
// for every year from FY 2021-22, read by position:
//   - the first page: "Annual Information Statement (AIS) | Financial Year | 2025-26", then "Part A - General Information", a
//     block of personal details (nothing of it is read, let alone kept), and from the first "Part B…" heading the parts:
//     B1 (tax deducted or collected at source), B2 (specified financial transactions), B3 (payment of taxes), B4 (demand and
//     refund), B7 (any other information), in the order the file prints them. A part with nothing in it prints its table's
//     heading and "No Transactions Present";
//   - in B1, B2 and B7, under a category's heading on a line of its own ("Dividend", "Interest from deposit"), one block per
//     piece of information: the heading "SR. NO. | INFORMATION CODE | INFORMATION DESCRIPTION | INFORMATION SOURCE | COUNT |
//     AMOUNT", one row under it (the description and the source can run over several lines; the source ends with an
//     identifier in brackets), then a table of the block's own lines under a heading of its own, whose columns depend on what
//     is reported: a TDS statement's lines by quarter and day, a bank's interest by account, a depository's sales one lot a
//     row with fifteen columns and a heading over three lines, a registrar's sales in seventeen narrow columns whose text
//     wraps inside words;
//   - B3 has no blocks: one table of challans. B4 has a category ("Refund") and one table under it;
//   - a table that does not fit its page goes on at the top of the next under its heading again; a block's row can stand at the
//     foot of one page with its table on the next, and a category's heading likewise;
//   - a narrow column wraps its text, inside a word where the word is longer than the column: a cell's lines are joined with a
//     space, so such a word reads in two pieces ("Diversifi ed"). An ISIN is read with the breaks taken out;
//   - a part can end with a "Note - …" of the department's own, which can run on to the next page;
//   - every page ends with "Download ID", "Generation Date : 30/06/2024, 11:00:00" and "Page 2 of 4"; pages after the first
//     open with "PAN | Name | Financial Year" and their values. None of these lines is read: they are known by their words,
//     and the line of values also by the PAN standing alone in it.
//
// How a table is read. A heading's cells are put into columns by where they stand (a heading's second and third lines belong
// to the cell they stand under); a column is known by its heading with the spaces taken out, so "STATU / S" and "STATUS" are
// one column (COLUMNS below: what each column is and whether it is kept). A row starts on the line that has its number in the
// first column; that line prints one cell a column, in order. The lines under it are the rest of its cells: each belongs to
// the cell above that starts where it starts. A table with a column the reader does not know, or without an amount, is not
// read and the file is held.
//
// What is kept:
//   - the financial year (the title's) and the day the statement was generated;
//   - per block, its amount as a total: the information code as printed, the description joined across its lines, the
//     source's name without the identifier after it (the last bracket that follows a space; a bracket set against the name,
//     "MUTUAL FUND(101)", is the name's), the count, the part and the category;
//   - per line of a block's table, an item: its day (which day it is, is said in `detail.dateIs`), its amount (the column the
//     block's amount adds up: see below), the tax deducted or collected where the table has it, its status as printed, and its
//     other columns under plain names. A line whose status is not "Active" is kept and marked inactive;
//   - per challan of B3 and per refund of B4, an item; the statement prints no total for either;
//   - never kept: anything of Part A, the page headings, the download id, an account number, a client id (a demat account or a
//     folio), the name and PAN of the person money was sent to, a challan's bank branch code, serial number and
//     identification number (its day and amount say which payment it is).
//
// The topic is the category's, by the written table below (the department's own names for its categories); "Interest from
// others" is interest on securities where the code or the description says so; a challan's is its minor head's (advance tax,
// self-assessment tax, else tax paid). A category the table lacks is kept as "other" under its printed name, with a note.
//
// It must agree with itself, or the file is held (a note that reads as unread):
//   - a block's count is the number of its lines marked Active, and its amount is the sum of the amount column over those
//     lines: lines marked Inactive (a duplicate, or a report since replaced) are in neither. The statement adds the amounts
//     up as they were reported and then prints the lines and the sum in whole rupees, so the two may differ by rounding:
//     by less than half a rupee for each line printed in whole rupees, and half a rupee for the sum. A block of one line
//     therefore agrees to the rupee;
//   - a challan's total is its tax, surcharge, education cess and other sums together;
//   - blocks are numbered on from 1 within a part and lines from 1 within a table, none missing;
//   - every page prints its own number and the number of pages read;
//   - every line of a part is a heading, a table's, or the department's note.

import type { IsoDate } from "@/core/model/dates";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { t } from "@/strings";
import { money } from "@/strings/format";
import { isPdfInput, pageLines, pdfPagesFor } from "../importers/bespoke/helpers";
import type { ParseInput } from "../importers/bespoke/types";
import { parseAmount } from "../importers/generic/parse";
import { PdfPasswordError, type PdfPage } from "../importers/pdf/extract";
import { fyOfLabel, type TaxDoc, type TaxDocReader, type TaxTopic } from "./types";

const TITLE_RE = /^Annual\s+Information\s+Statement\s*\(AIS\)\s+Financial\s+Year\s+(\d{4}\s*-\s*\d{2,4})\b/i;
const PART_RE = /^Part\s+([A-Z]\d*)\s*-\s*(.+)$/i;
const NOTE_RE = /^Note\s*-/i;
const DOWNLOAD_RE = /^Download\s+ID\b/i;
const GENERATED_RE = /\bGeneration\s+Date\s*:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\b/i;
const PAGE_OF_RE = /\bPage\s+(\d+)\s+of\s+(\d+)\s*$/i;
const NOTHING_RE = /^No\s+Transactions\s+Present$/i;
const SERIAL_RE = /^\d+$/;
/** A PAN standing alone: the statement prints the person's so at the head of a page, and nothing of a table so. */
const BARE_PAN_RE = /^[A-Z]{5}\d{4}[A-Z]$/;
/** What a challan's total is the sum of. */
const CHALLAN_PARTS = ["tax", "surcharge", "educationCess", "others"] as const;
/** No figure: the source gave none. */
const NONE_RE = /^[-–—]$/;
/** How far from where a column or a cell starts a piece of text may start and still be in it. */
const SLACK = 2;

/** The parts this reader knows, by the number the statement gives them. */
const PARTS = new Set(["B1", "B2", "B3", "B4", "B7"]);

// -- Lines and cells ----------------------------------------------------------------------------------------------------------

interface Cell {
  x: number;
  /** Right edge. */
  x1: number;
  text: string;
}

interface Line {
  page: number;
  y: number;
  /** The font size of its first piece. */
  size: number;
  cells: Cell[];
  text: string;
}

/** A page's lines as cells: pieces of text that touch are one cell, as a cell's text is printed in one run. */
function linesOf(page: PdfPage): Line[] {
  return pageLines(page).map((l) => {
    const cells: Cell[] = [];
    for (const it of l.items) {
      const text = it.str.replace(/\s+/g, " ").trim();
      if (text === "") continue;
      const last = cells[cells.length - 1];
      const gap = last ? it.x - last.x1 : Infinity;
      const em = Math.max(it.fontSize, 1);
      if (last && gap < 0.3 * em) {
        last.text += gap < 0.12 * em ? text : ` ${text}`;
        last.x1 = Math.max(last.x1, it.x + it.width);
      } else cells.push({ x: it.x, x1: it.x + it.width, text });
    }
    return { page: page.pageNumber, y: l.y, size: l.items[0]?.fontSize ?? 8, cells, text: cells.map((c) => c.text).join(" ") };
  });
}

const overlap = (a: { x: number; x1: number }, b: { x: number; x1: number }): number => Math.min(a.x1, b.x1) - Math.max(a.x, b.x);

function isoDay(printed: string): IsoDate | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(printed.trim());
  if (!m) return null;
  const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d ? date.toISOString().slice(0, 10) : null;
}

/** A figure as the statement prints it: rupees with Indian grouping, paise where the source gave them. */
function figure(printed: string): Dec | null {
  return /^-?\d[\d,]*(?:\.\d+)?$/.test(printed.trim()) ? parseAmount(printed) : null;
}

// -- Columns ------------------------------------------------------------------------------------------------------------------

/**
 * What a column of a table is.
 *   amount  the figure the block's amount adds up (one a table)
 *   tax     tax deducted or collected with it
 *   day     the line's day; `dateIs` says which day it is
 *   figure  another figure, kept under `key` as a plain number
 *   text    kept under `key` as printed, its lines joined
 *   drop    a number that names an account, a holding or a payment, or a person's name: read past, never kept
 */
type ColumnUse =
  | { use: "serial" }
  | { use: "amount" }
  | { use: "tax" }
  | { use: "status" }
  | { use: "day"; dateIs: string }
  | { use: "figure"; key: string }
  | { use: "text"; key: string }
  | { use: "drop" }
  // the block's own row
  | { use: "code" }
  | { use: "description" }
  | { use: "source" }
  | { use: "count" };

/**
 * Every column the statement's tables print, by its heading in capitals with the spaces taken out (a narrow column's heading
 * breaks inside a word, and not the same way in every table). A heading that ends in a bracket is known by its start.
 */
const COLUMNS: readonly [RegExp, ColumnUse][] = [
  [/^SR\.?NO\.?$/, { use: "serial" }],
  // a block's row
  [/^INFORMATIONCODE$/, { use: "code" }],
  [/^INFORMATIONDESCRIPTION$/, { use: "description" }],
  [/^INFORMATIONSOURCE$/, { use: "source" }],
  [/^COUNT$/, { use: "count" }],
  [/^AMOUNT$/, { use: "amount" }],
  [/^STATUS$/, { use: "status" }],
  // tax deducted or collected at source (B1)
  [/^QUARTER$/, { use: "text", key: "quarter" }],
  [/^DATEOFPAYMENT\/CREDIT$/, { use: "day", dateIs: "paid or credited" }],
  [/^AMOUNTPAID\/CREDITED$/, { use: "amount" }],
  [/^TDSDEDUCTED$/, { use: "tax" }],
  [/^TDSDEPOSITED$/, { use: "figure", key: "taxDeposited" }],
  [/^DATEOFRECEIPT\/DEBIT$/, { use: "day", dateIs: "received or debited" }],
  [/^AMOUNTRECEIVED\/DEBITED$/, { use: "amount" }],
  [/^TAXCOLLECTED$/, { use: "tax" }],
  [/^TCSDEPOSITED$/, { use: "figure", key: "taxDeposited" }],
  // specified financial transactions (B2)
  [/^REPORTEDON$/, { use: "day", dateIs: "reported" }],
  [/^DIVIDENDAMOUNT$/, { use: "amount" }],
  [/^ACCOUNTNUMBER$/, { use: "drop" }],
  [/^ACCOUNTTYPE$/, { use: "text", key: "accountType" }],
  [/^INTERESTAMOUNT$/, { use: "amount" }],
  [/^CLIENTID$/, { use: "drop" }],
  [/^AMCNAME/, { use: "text", key: "amcName" }],
  [/^NO\.?OFHOLDERS$/, { use: "figure", key: "holders" }],
  [/^HOLDERFLAG$/, { use: "text", key: "holderFlag" }],
  [/^TOTALPURCHASEAMOUNT$/, { use: "amount" }],
  [/^TOTALSALESVALUE$/, { use: "figure", key: "totalSalesValue" }],
  [/^MARKETPURCHASE$/, { use: "amount" }],
  [/^MARKETSALES$/, { use: "figure", key: "marketSales" }],
  [/^GROSSAMOUNTRECEIVEDFROMTHEPERSONINCASH$/, { use: "figure", key: "receivedInCash" }],
  [/^GROSSAMOUNTRECEIVEDFROMTHEPERSON$/, { use: "amount" }],
  [/^GROSSAMOUNTPAIDTOTHEPERSON$/, { use: "figure", key: "paidToThePerson" }],
  // a sale of shares or units, one lot a row
  [/^DATEOFSALE/, { use: "day", dateIs: "sold or transferred" }],
  [/^SECURITYNAME/, { use: "text", key: "security" }],
  [/^SECURITYCLASS$/, { use: "text", key: "securityClass" }],
  [/^DEBITTYPE$/, { use: "text", key: "debitType" }],
  [/^CREDITTYPE$/, { use: "text", key: "creditType" }],
  [/^ASSETTYPE$/, { use: "text", key: "assetType" }],
  [/^QUANTITY$/, { use: "figure", key: "quantity" }],
  [/^SALEPRICEPER/, { use: "figure", key: "salePricePerUnit" }],
  [/^SALESCONSIDERATION$/, { use: "amount" }],
  [/^STT$/, { use: "figure", key: "stt" }],
  [/^COSTOFACQUISITION$/, { use: "figure", key: "costOfAcquisition" }],
  [/^UNITFMV$/, { use: "figure", key: "unitFmv" }],
  [/^FAIRMARKETVALUE$/, { use: "figure", key: "fairMarketValue" }],
  [/^INDEXEDCOST/, { use: "figure", key: "indexedCostOfAcquisition" }],
  // money sent abroad (B7)
  [/^REMITTEENAME/, { use: "drop" }],
  [/^DATEOFREMITTANCE$/, { use: "day", dateIs: "remitted" }],
  [/^COUNTRYOFREMITTANCE$/, { use: "text", key: "country" }],
  [/^REMITTANCEAMOUNT$/, { use: "amount" }],
  // payment of taxes (B3)
  [/^FINANCIALYEAR$/, { use: "text", key: "financialYear" }],
  [/^MAJORHEAD$/, { use: "text", key: "majorHead" }],
  [/^MINORHEAD$/, { use: "text", key: "minorHead" }],
  [/^TAX\(A\)$/, { use: "figure", key: "tax" }],
  [/^SURCHARGE\(B\)$/, { use: "figure", key: "surcharge" }],
  [/^EDUCATIONCESS\(C\)$/, { use: "figure", key: "educationCess" }],
  [/^OTHERS\(D\)$/, { use: "figure", key: "others" }],
  [/^TOTAL\(A\+B\+C\+D\)$/, { use: "amount" }],
  [/^BSRCODE$/, { use: "drop" }],
  [/^DATEOFDEPOSIT$/, { use: "day", dateIs: "deposited" }],
  [/^CHALLANSERIALNUMBER$/, { use: "drop" }],
  [/^CHALLANIDENTIFICATIONNUMBER$/, { use: "drop" }],
  // demand and refund (B4)
  [/^MODE$/, { use: "text", key: "mode" }],
  [/^NATUREOFREFUND$/, { use: "text", key: "nature" }],
  [/^REFUNDAMOUNT$/, { use: "amount" }],
  [/^DATEOFPAYMENT$/, { use: "day", dateIs: "paid" }],
];

interface Column {
  x: number;
  x1: number;
  /** The heading as printed, its lines joined. */
  label: string;
  use: ColumnUse | null;
}

const useOf = (label: string): ColumnUse | null => {
  const squashed = label.replace(/\s+/g, "").toUpperCase();
  return COLUMNS.find(([re]) => re.test(squashed))?.[1] ?? null;
};

/** A heading's lines as columns: a cell of a later line is the column's it stands under. */
function columnsOf(heading: readonly Line[]): Column[] {
  const columns: { x: number; x1: number; parts: string[] }[] = [];
  for (const [i, line] of heading.entries()) {
    for (const cell of line.cells) {
      let best: (typeof columns)[number] | null = null;
      for (const c of columns) if (overlap(c, cell) > 0 && (best === null || overlap(c, cell) > overlap(best, cell))) best = c;
      if (best === null && i > 0 && columns.length > 0) {
        // under no cell of the first line: the nearest column's
        const far = (c: { x: number; x1: number }) => Math.max(c.x - cell.x1, cell.x - c.x1);
        best = columns.reduce((a, b) => (far(b) < far(a) ? b : a));
      }
      if (best === null) columns.push({ x: cell.x, x1: cell.x1, parts: [cell.text] });
      else {
        best.x = Math.min(best.x, cell.x);
        best.x1 = Math.max(best.x1, cell.x1);
        best.parts.push(cell.text);
      }
    }
  }
  return columns
    .sort((a, b) => a.x - b.x)
    .map((c) => {
      const label = c.parts.join(" ");
      return { x: c.x, x1: c.x1, label, use: useOf(label) };
    });
}

/** A row as it is put together: per column, the lines of its cell, and where each cell's first line starts. */
interface RawRow {
  page: number;
  serial: number;
  cells: string[][];
  starts: (Cell | null)[];
  /** A piece of the row that could not be given a column. */
  astray: boolean;
}

/** A row's first line: one cell a column, in order; where a cell is missing, each goes to the column it stands under. */
function startRow(line: Line, columns: readonly Column[]): RawRow {
  const row: RawRow = { page: line.page, serial: Number(line.cells[0]!.text), cells: columns.map(() => []), starts: columns.map(() => null), astray: false };
  if (line.cells.length === columns.length) {
    line.cells.forEach((cell, i) => {
      row.cells[i]!.push(cell.text);
      row.starts[i] = cell;
    });
    return row;
  }
  for (const cell of line.cells) {
    let best = -1;
    columns.forEach((c, i) => {
      if (overlap(c, cell) > 0 && (best < 0 || overlap(c, cell) > overlap(columns[best]!, cell))) best = i;
    });
    if (best < 0 || row.starts[best] !== null) row.astray = true;
    else {
      row.cells[best]!.push(cell.text);
      row.starts[best] = cell;
    }
  }
  return row;
}

/** A line under a row's first: each piece is the rest of the cell above that starts where it starts, else of the column it stands under. */
function continueRow(row: RawRow, line: Line, columns: readonly Column[]): void {
  for (const cell of line.cells) {
    let at = row.starts.findIndex((s) => s !== null && Math.abs(s.x - cell.x) <= SLACK);
    if (at < 0) {
      columns.forEach((c, i) => {
        const span = row.starts[i] ? { x: Math.min(c.x, row.starts[i]!.x), x1: Math.max(c.x1, row.starts[i]!.x1) } : c;
        if (overlap(span, cell) > 0 && at < 0) at = i;
      });
    }
    // a row's number is never more than one line
    if (at < 0 || columns[at]!.use?.use === "serial") row.astray = true;
    else row.cells[at]!.push(cell.text);
  }
}

// -- Topics -------------------------------------------------------------------------------------------------------------------

const saysSecurities = (code: string, description: string): boolean => /-193\b/.test(code) || (/\bsecurities\b/i.test(description) && !/\bother\s+than\b/i.test(description));

/**
 * The department's names for its categories of information, and the topic each is kept under. A name is matched whole from
 * its start, in small letters. A category that is not here is kept as "other" under its printed name, with a note.
 */
export const AIS_CATEGORY_TOPICS: readonly [RegExp, TaxTopic | ((code: string, description: string) => TaxTopic)][] = [
  [/^salary\b/, "salary"],
  [/^rent received\b/, "rent"],
  [/^dividend\b/, "dividend"],
  [/^interest from savings bank\b/, "interest.savings"],
  [/^interest from deposits?\b/, "interest.deposit"],
  [/^interest from income tax refund\b/, "interest.refund"],
  [/^interest from others?\b/, (code, description) => (saysSecurities(code, description) ? "interest.securities" : "interest.other")],
  [/^interest\b.*\b(securities|bonds?)\b/, "interest.securities"],
  [/^sale of securities\b/, "gains.sale"],
  [/^purchase of securities\b/, "gains.purchase"],
  [/^business receipts\b/, "business"],
  [/^outward foreign remittance\b/, "remittance"],
  [/^miscellaneous payments?\b/, "other"],
  [/^refund\b/, "tax.refund"],
  [/^demand\b/, "tax.demand"],
];

/** The topic a category's figures are kept under, or null for a category the table lacks. */
export function aisTopic(category: string, code = "", description = ""): TaxTopic | null {
  const name = category.replace(/\s+/g, " ").trim().toLowerCase();
  const hit = AIS_CATEGORY_TOPICS.find(([re]) => re.test(name))?.[1];
  if (hit === undefined) return null;
  return typeof hit === "function" ? hit(code, description) : hit;
}

/** A challan's topic, by its minor head as printed. */
export function aisPaymentTopic(minorHead: string): TaxTopic {
  if (/\badvance\s+tax\b/i.test(minorHead)) return "tax.advance";
  if (/\bself[\s-]*assessment\b/i.test(minorHead)) return "tax.selfAssessment";
  return "tax.paid";
}

/** A source's name without the identifier printed after it: the last bracket, where it follows a space. */
export function aisParty(source: string): string {
  return source
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s+\([^()\s]*\)$/, "")
    .trim();
}

// -- The statement ------------------------------------------------------------------------------------------------------------

interface Block {
  code: string;
  label: string;
  party: string;
  count: number | null;
  amount: Dec | null;
  topic: TaxTopic;
  /** What its table's columns are, to tell its heading printed again from a second table. */
  layout: string | null;
  /** The lines marked Active: how many, how many of them print their amount in whole rupees, and what the amounts add up to. */
  active: number;
  activeWhole: number;
  activeSum: Dec;
  /** A line of it was not read: its count and amount are not checked on top of that. */
  unread: boolean;
}

interface Table {
  columns: Column[];
  /** False: a table with a column the reader does not know, or without an amount. Its rows are not read. */
  readable: boolean;
  block: Block | null;
  part: string;
  category: string | null;
  lastSerial: number;
}

interface State {
  part: string | null;
  partKnown: boolean;
  /** The number of the part's last block. */
  partSerial: number;
  category: string | null;
  inNote: boolean;
  /** The heading of a block's row was read and its row is awaited. */
  blockColumns: Column[] | null;
  block: Block | null;
  table: Table | null;
  /** The row being put together, and whether it is a block's own. */
  open: { row: RawRow; columns: Column[]; of: "block" | "table" } | null;
  /** Where a table's lines start: a heading of a part or a category starts to the left of it. */
  tableX: number | null;
}

const layoutOf = (columns: readonly Column[]): string => columns.map((c) => (c.use === null ? "?" : "key" in c.use ? c.use.key : c.use.use)).join("|");

/** A cell's lines as one text. A line that opens with a closing bracket ends the word above it: no word starts with one. */
const joined = (lines: readonly string[]): string =>
  lines
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/ (?=\))/g, "")
    .trim();

/** An ISIN a security's name ends with, in brackets; the name's lines can break inside it. */
function isinOf(lines: readonly string[]): string | null {
  return /\(([A-Z]{2}[A-Z0-9]{9}\d)\)$/.exec(lines.join("").replace(/\s+/g, ""))?.[1] ?? null;
}

const isHeading = (l: Line | undefined): boolean => l !== undefined && /^SR\.?(\s*NO\.?)?$/i.test(l.cells[0]?.text ?? "");
const startsRow = (l: Line, x: number): boolean => SERIAL_RE.test(l.cells[0]!.text) && Math.abs(l.cells[0]!.x - x) <= SLACK;
const isPartHeading = (l: Line): boolean => l.cells.length === 1 && PART_RE.test(l.text);

export async function readAis(input: ParseInput): Promise<TaxDoc> {
  const pages = await pdfPagesFor(input);
  const doc: TaxDoc = { kind: "ais", fy: 0, asOf: null, entries: [], warnings: [] };
  const hold = (note: string) => {
    if (!doc.warnings.includes(note)) doc.warnings.push(note);
  };

  // The pages' own lines: what a page prints at its head and foot is taken off, and its number checked.
  const body: Line[] = [];
  let title: string | null = null;
  for (const [index, page] of pages.entries()) {
    const lines = linesOf(page);
    let numbered = false;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      if (title === null && index === 0) {
        const m = TITLE_RE.exec(l.text);
        if (m) {
          title = m[1]!;
          continue;
        }
      }
      if (DOWNLOAD_RE.test(l.text)) continue;
      const made = GENERATED_RE.exec(l.text);
      const of = PAGE_OF_RE.exec(l.text);
      if (made || of) {
        if (made && doc.asOf === null) doc.asOf = isoDay(`${made[1]}/${made[2]}/${made[3]}`);
        if (of) {
          numbered = true;
          if (Number(of[1]) !== index + 1 || Number(of[2]) !== pages.length) hold(t("imports.taxDocs.ais.pageNumber", { page: index + 1, pages: pages.length, printed: Number(of[1]), printedPages: Number(of[2]) }));
        }
        continue;
      }
      // "PAN | Name | Financial Year" and the line of their values; a line with a PAN standing alone is that line too
      if (l.cells.length === 3 && /^PAN$/i.test(l.cells[0]!.text) && /^Name$/i.test(l.cells[1]!.text) && /^Financial\s+Year$/i.test(l.cells[2]!.text)) {
        i += 1;
        continue;
      }
      if (l.cells.some((c) => BARE_PAN_RE.test(c.text))) continue;
      body.push(l);
    }
    if (!numbered) hold(t("imports.taxDocs.ais.pageUnnumbered", { page: index + 1 }));
  }
  const fy = title === null ? null : fyOfLabel(title.replace(/\s+/g, ""));
  if (fy === null) {
    doc.warnings = [t("imports.taxDocs.ais.noYear")];
    return doc;
  }
  doc.fy = fy;

  const s: State = { part: null, partKnown: false, partSerial: 0, category: null, inNote: false, blockColumns: null, block: null, table: null, open: null, tableX: null };
  const notedCategories = new Set<string>();
  const ownCategory = (category: string, part: string) => {
    if (notedCategories.has(category)) return;
    notedCategories.add(category);
    doc.warnings.push(t("imports.taxDocs.ais.ownCategory", { category, part }));
  };

  /** A block's own row, read: its total is kept and its table awaited. */
  const closeBlockRow = (row: RawRow, columns: readonly Column[]) => {
    const cellOf = (use: ColumnUse["use"]): string => joined(row.cells[columns.findIndex((c) => c.use?.use === use)] ?? []);
    const part = s.part!;
    const category = s.category ?? "";
    const code = cellOf("code");
    const label = cellOf("description");
    const count = figure(cellOf("count"));
    const amount = figure(cellOf("amount"));
    const known = s.category === null ? null : aisTopic(category, code, label);
    if (known === null && s.category !== null) ownCategory(category, part);
    const block: Block = { code, label, party: aisParty(cellOf("source")), count: count !== null && count.isInteger() ? count.toNumber() : null, amount, topic: known ?? "other", layout: null, active: 0, activeWhole: 0, activeSum: ZERO, unread: false };
    s.block = block;
    if (row.astray || code === "" || block.count === null || amount === null) {
      block.unread = true;
      hold(t("imports.taxDocs.ais.blockRow", { part, serial: row.serial, page: row.page }));
      return;
    }
    doc.entries.push({ topic: block.topic, code, label, ...(block.party ? { party: block.party } : {}), amount, basis: "reported", level: "total", detail: { part, category, count: String(block.count) } });
  };

  /** A table's row, read: an item. */
  const closeTableRow = (row: RawRow, columns: readonly Column[], table: Table) => {
    const owner = table.block;
    const unread = () => {
      if (owner) owner.unread = true;
      hold(owner ? t("imports.taxDocs.ais.row", { row: row.serial, code: owner.code, page: row.page }) : t("imports.taxDocs.ais.partRow", { row: row.serial, part: table.part, page: row.page }));
    };
    if (row.astray) return unread();
    const detail: Record<string, string> = { part: table.part };
    if (table.category !== null) detail.category = table.category;
    let amount: Dec | null = null;
    let tax: Dec | undefined;
    let date: IsoDate | undefined;
    let status: string | undefined;
    let whole = false;
    for (const [i, c] of columns.entries()) {
      const lines = row.cells[i]!;
      const text = joined(lines);
      const u = c.use!;
      const none = text === "" || NONE_RE.test(text);
      switch (u.use) {
        case "status":
          if (none) return unread();
          status = text;
          detail.status = text;
          break;
        case "text": {
          if (!none) detail[u.key] = text;
          const isin = u.key === "security" ? isinOf(lines) : null;
          if (isin) detail.isin = isin;
          break;
        }
        case "day": {
          if (none) break;
          const day = isoDay(text);
          if (day === null) return unread();
          date = day;
          detail.dateIs = u.dateIs;
          break;
        }
        case "amount":
        case "tax":
        case "figure": {
          // "-" is no figure given: a line cannot do without its amount
          const value = none ? null : figure(text);
          if (value === null && (!none || u.use === "amount")) return unread();
          if (value === null) break;
          if (u.use === "amount") {
            amount = value;
            whole = !text.includes(".");
          } else if (u.use === "tax") tax = value;
          else detail[u.key] = value.toFixed();
          break;
        }
        default:
          // its number, and what is never kept
          break;
      }
    }
    if (amount === null) return unread();
    // a challan's total is its tax, surcharge, cess and other sums together
    if (CHALLAN_PARTS.every((k) => detail[k] !== undefined)) {
      const sum = CHALLAN_PARTS.reduce((acc, k) => acc.plus(D(detail[k]!)), ZERO);
      if (!sum.eq(amount)) hold(t("imports.taxDocs.ais.challanSum", { row: row.serial, part: table.part, page: row.page, sum: money(sum), total: money(amount) }));
    }
    const inactive = status !== undefined && !/^active$/i.test(status);
    let topic: TaxTopic;
    let code: string;
    let label: string;
    if (owner) {
      ({ topic, code, label } = owner);
      if (!inactive) {
        owner.active += 1;
        if (whole) owner.activeWhole += 1;
        owner.activeSum = owner.activeSum.plus(amount);
      }
    } else if (detail.minorHead !== undefined) {
      // a table of a part's own: a challan is known by its minor head, anything else by its category
      topic = aisPaymentTopic(detail.minorHead);
      code = table.part;
      label = detail.minorHead;
    } else {
      topic = aisTopic(table.category ?? "") ?? "other";
      code = table.part;
      label = table.category ?? "";
    }
    doc.entries.push({ topic, code, label, ...(owner?.party ? { party: owner.party } : {}), ...(date ? { date } : {}), amount, ...(tax !== undefined ? { tax } : {}), basis: "reported", level: "item", ...(inactive ? { inactive: true } : {}), detail });
  };

  const closeRow = () => {
    const cur = s.open;
    s.open = null;
    if (cur === null) return;
    if (cur.of === "block") closeBlockRow(cur.row, cur.columns);
    else if (s.table) closeTableRow(cur.row, cur.columns, s.table);
  };

  /** Everything open is done with: a block's count and amount are checked against the lines read under it. */
  const closeAll = () => {
    closeRow();
    const b = s.block;
    s.block = null;
    s.table = null;
    s.blockColumns = null;
    if (b === null || b.unread || b.count === null || b.amount === null) return;
    if (b.active !== b.count) hold(t("imports.taxDocs.ais.count", { code: b.code, party: b.party, printed: b.count, read: b.active }));
    // each line printed in whole rupees can be half a rupee off what was added up, and the sum so printed half a rupee more
    const apart = b.activeSum.minus(b.amount).abs();
    if (b.activeWhole === 0 ? !apart.isZero() : !apart.lt((b.activeWhole + 1) / 2)) hold(t("imports.taxDocs.ais.amount", { code: b.code, party: b.party, printed: money(b.amount), sum: money(b.activeSum) }));
  };

  for (let i = 0; i < body.length; i++) {
    const l = body[i]!;
    const first = l.cells[0]!;

    if (isPartHeading(l)) {
      const [, number, name] = PART_RE.exec(l.text)!;
      closeAll();
      s.inNote = false;
      s.category = null;
      s.partSerial = 0;
      s.part = number!.toUpperCase();
      s.partKnown = PARTS.has(s.part);
      // Part A is the person's own details: nothing of it is read. Any other part this reader has not met is held when it has rows.
      if (!s.partKnown && s.part !== "A") {
        let end = i + 1;
        while (end < body.length && !isPartHeading(body[end]!)) end++;
        if (body.slice(i + 1, end).some((x) => SERIAL_RE.test(x.cells[0]!.text))) hold(t("imports.taxDocs.ais.part", { part: s.part, name: name!.trim() }));
      }
      continue;
    }
    if (s.part === null || !s.partKnown) continue;
    const part = s.part;

    // a category's heading stands alone to the left of the tables, right above a table's heading
    const left = l.cells.length === 1 && (s.tableX === null || first.x < s.tableX - SLACK);
    if (left && isHeading(body[i + 1])) {
      closeAll();
      s.inNote = false;
      s.category = l.text;
      continue;
    }
    if (s.inNote) continue;
    if (NOTE_RE.test(l.text)) {
      closeAll();
      s.inNote = true;
      continue;
    }

    if (isHeading(l)) {
      // a heading's lines follow one another closely; a row's stand further below
      const heading = [l];
      while (i + 1 < body.length) {
        const next = body[i + 1]!;
        const last = heading[heading.length - 1]!;
        if (next.page !== last.page || next.y - last.y > 1.4 * last.size || isHeading(next) || NOTHING_RE.test(next.text) || startsRow(next, first.x) || next.cells[0]!.x < first.x - SLACK) break;
        heading.push(next);
        i += 1;
      }
      s.tableX = first.x;
      const columns = columnsOf(heading);
      const label = columns.map((c) => c.label).join(" | ");
      const unknown = columns.find((c) => c.use === null);
      const has = (use: ColumnUse["use"]) => columns.filter((c) => c.use?.use === use).length === 1;
      if (columns.some((c) => c.use?.use === "code")) {
        // the heading of a block's row
        closeAll();
        if (unknown || !has("amount") || !has("count") || !has("description") || !has("source")) hold(t("imports.taxDocs.ais.table", { heading: label, page: l.page }));
        else s.blockColumns = columns;
        continue;
      }
      const readable = !unknown && has("amount") && columns[0]?.use?.use === "serial";
      const layout = layoutOf(columns);
      if (s.open?.of === "block") closeRow();
      s.blockColumns = null;
      const block = s.block;
      if (s.table !== null && s.table.block === block && s.table.readable && readable && layoutOf(s.table.columns) === layout) {
        // the same table, its heading printed again at the top of a page: a row cut by the page goes on under it
        s.table.columns = columns;
        continue;
      }
      closeRow();
      if (block === null) closeAll();
      else if (block.layout !== null) {
        // a second table under one block: its lines cannot be told from the first's
        block.unread = true;
        hold(t("imports.taxDocs.ais.secondTable", { code: block.code, page: l.page }));
      }
      let placed = true;
      if (!readable) {
        if (block) block.unread = true;
        hold(t("imports.taxDocs.ais.table", { heading: label, page: l.page }));
      } else if (block === null && s.category === null && !columns.some((c) => c.use?.use === "text" && c.use.key === "minorHead")) {
        // a table of a part's own that says neither its category nor what kind of payment a row is
        placed = false;
        hold(t("imports.taxDocs.ais.table", { heading: label, page: l.page }));
      } else if (block === null && s.category !== null && aisTopic(s.category) === null) ownCategory(s.category, part);
      if (block) block.layout = layout;
      s.table = { columns, readable: readable && placed, block, part, category: s.category, lastSerial: 0 };
      continue;
    }

    if (NOTHING_RE.test(l.text)) {
      closeRow();
      s.blockColumns = null;
      continue;
    }

    if (s.tableX !== null && startsRow(l, s.tableX)) {
      const serial = Number(first.text);
      if (s.blockColumns !== null) {
        const columns = s.blockColumns;
        closeAll();
        if (serial !== s.partSerial + 1) hold(t("imports.taxDocs.ais.blockNumber", { part, before: s.partSerial, serial, page: l.page }));
        s.partSerial = serial;
        s.open = { row: startRow(l, columns), columns, of: "block" };
        continue;
      }
      if (s.table !== null && s.open?.of !== "block") {
        closeRow();
        const table = s.table;
        if (!table.readable) continue;
        if (serial !== table.lastSerial + 1) {
          if (table.block) table.block.unread = true;
          const before = table.lastSerial;
          hold(table.block ? t("imports.taxDocs.ais.rowNumber", { code: table.block.code, before, serial, page: l.page }) : t("imports.taxDocs.ais.partRowNumber", { part: table.part, before, serial, page: l.page }));
        }
        table.lastSerial = serial;
        s.open = { row: startRow(l, table.columns), columns: table.columns, of: "table" };
        continue;
      }
    }

    // the rest of the row above
    if (s.open !== null && !left) {
      continueRow(s.open.row, l, s.open.columns);
      continue;
    }
    if (s.table !== null && !s.table.readable && !left) continue;
    hold(t("imports.taxDocs.ais.strayLine", { part, page: l.page }));
  }
  closeAll();
  return doc;
}

/** Whether a PDF's first page is this statement's: its title with the year, and the part of personal details it opens with. */
export function isAisText(firstPage: string): boolean {
  const lines = firstPage.split("\n");
  return lines.some((l) => TITLE_RE.test(l)) && lines.some((l) => /^Part\s+A\s*-/i.test(l));
}

export const aisPdf: TaxDocReader = {
  id: "ais_pdf",
  kind: "ais",
  label: "Annual Information Statement (PDF)",

  async detect(input: ParseInput): Promise<number> {
    if (!isPdfInput(input)) return 0;
    try {
      const pages = await pdfPagesFor(input);
      const first = pages[0];
      if (!first) return 0;
      return isAisText(
        linesOf(first)
          .map((l) => l.text)
          .join("\n"),
      )
        ? 0.95
        : 0;
    } catch (e) {
      // a protected PDF asks for its password; a file that does not open is not this statement
      if (e instanceof PdfPasswordError) throw e;
      return 0;
    }
  },

  read: readAis,
};
