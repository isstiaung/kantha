// HDFC Bank credit card statement, the PDF the bank e-mails each month. Two layouts, one reader, both read by position:
//   - the older one: "<Product> Credit Card Statement" on every page, a block "Name / Email / Address" with
//     "Statement Date:06/09/2022" and "Card No: 1234 56XX XXXX 7890" beside it, an "Account Summary" (Opening Balance |
//     Payment/Credits | Purchase/Debits | Finance Charges | Total Dues), then tables under "Date | Transaction Description |
//     Amount (in Rs.)": a date ("06/08/2022", later with its time, "06/08/2022 20:14:09"), the merchant and its place, on a
//     foreign line the amount in its currency ("USD 18.00"), reward points, the amount, with "Cr" after a credit;
//   - the newer one: "Credit Card No. | 123456XXXXXX7890", "Statement Date | 10 Jan, 2026", "Billing Period | 11 Dec, 2025 -
//     10 Jan, 2026", a summary line "PREVIOUS STATEMENT DUES − PAYMENTS/CREDITS RECEIVED + PURCHASES/DEBIT + FINANCE CHARGES =
//     TOTAL AMOUNT DUE", then tables under "DATE & TIME | TRANSACTION DESCRIPTION | REWARDS | AMOUNT | PI": "10/12/2025| 00:00",
//     an "EMI" mark on a purchase that can be converted, the description, reward points ("+ 20"), a "+" before the amount of
//     a credit. A long description is printed around its row: its start on a line just above, its end on a line just below.
// Both print "Domestic Transactions" and "International Transactions" tables, each page's table under its own heading, and a
// cardholder's name above the lines of each card (the add-on cards too).
//
// What is owed is carried to the paisa; the amount to pay is printed rounded to the rupee. The summary's first four figures
// are exact (the next statement opens with previous − credits + purchases + finance charges, to the paisa), and "Total Dues"
// is that figure rounded: so the closing balance here is the exact one, checked to be within a rupee of the printed total.
// Finance charges are lines of the table like any other and are summed with the debits.
//
// The bank's own entries carry its reference ("(Ref# …)"): its charges among them (fees, finance charges, the mark-up on
// foreign spending, an instalment's interest and the GST on each) are FEE rows. Instalment tables, reward points, offers and
// notes are never rows: a row is a line that starts with a date, inside a table, before whatever ends it. Rows, their balances
// and the checks come from cards/statement.ts.

import { addDays, type IsoDate } from "@/core/model/dates";
import type { Dec } from "@/core/model/decimal";
import type { PdfTextItem } from "../pdf/extract";
import { PdfPasswordError } from "../pdf/extract";
import type { AccountHint, BespokeParser, ParseInput, ParseOptions, ParseResult } from "../bespoke/types";
import { addMonths, allLines, isPdfInput, pdfPagesFor, type TextLine } from "../bespoke/helpers";
import { identifiersOf, last4Of } from "../accountHints";
import { parseAmount } from "../generic/parse";
import { cardRows, type CardLine, type CardSummary } from "./statement";
import { money as showMoney } from "@/strings/format";

export const HDFC_INSTITUTION = "HDFC Bank";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** "10 Jan, 2026" */
const LONG_DATE = String.raw`(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})`;
const NUMERIC_DATE = String.raw`(\d{2})\/(\d{2})\/(\d{4})`;
const STATEMENT_DATE_RE = new RegExp(String.raw`Statement\s+Date\s*:?\s*(?:${NUMERIC_DATE}|${LONG_DATE})`, "i");
const PERIOD_RE = new RegExp(String.raw`Billing\s+Period\s*:?\s*${LONG_DATE}\s*[-–]\s*${LONG_DATE}`, "i");
const CARD_NUMBER_RE = /Card\s+No\.?\s*:?\s*([\dXx*#][\dXx*#\s-]{6,}\d)/i;
const TITLE_RE = /^(.*\S)\s+Credit\s+Card\s+Statement$/i;
/** A figure as the statement prints one: the rupee sign may be its own piece or lead it; a credit balance has a minus or a "Cr". */
const FIGURE_RE = /^(?:[₹C]|Rs\.?)?\s*(-)?\s*((?:\d{1,3}(?:,\d{2,3})*|\d+)\.\d{2})\s*(Cr)?$/i;
/** A row's date, alone ("06/08/2022"), with its time ("06/08/2022 20:14:09", "10/12/2025| 00:00"), or after the "null" the older layout leaves before a foreign line. */
const ROW_DATE_RE = new RegExp(String.raw`^(?:null\s+)?${NUMERIC_DATE}(?:\s*\|?\s*\d{1,2}:\d{2}(?::\d{2})?)?$`);
const ROW_TIME_RE = /^\|?\s*\d{1,2}:\d{2}(?::\d{2})?$|^\|$/;
const FOREIGN_RE = /^([A-Z]{3})\s+((?:\d{1,3}(?:,\d{2,3})*|\d+)(?:\.\d+)?)$/;
const POINTS_RE = /^[+-]?\s*\d[\d,]*$/;
const SECTION_RE = /^(Domestic|International)\s+Transactions$/i;
/** What ends a table: the notes under it, the reward and instalment summaries, the page's foot. */
const TABLE_END_RE = /^\*|^Note\b|\bSummary\b|^Page\s+\d+\s+of\s+\d+|^Eligible\s+for\b|^TRANSACTIONS\s+TOTAL\s+AMOUNT|^Important\s+Information|^Offers\s+on\b|Points\s+expiring|^Opening\s+Balance\b|^Past\s+Dues\b/i;
/** A cardholder's name above the lines of a card. */
const NAME_RE = /^[A-Za-z][A-Za-z .'-]{2,}$/;
/** The bank's own entry (a payment, a charge, a cashback, an instalment), which a merchant's line never is. */
const OWN_ENTRY_RE = /\(Ref#/i;
/** Among the bank's own entries, its charges: a fee, finance charges or interest, a mark-up, and the GST on any of them. */
const CHARGE_RE = /^(?:[CSI]GST|UTGST|GST)\b|\bFEES?\b|\bCHARGES?\b|\bMARK-?UP\b|\bDCC\b|,\s*INT\s+NBR\b|\bINTEREST\b|\bSURCHARGE\b|\bPENAL/i;

/** How far above or below its row the rest of a long description is printed, at most, in points (rows are 11 or more apart). */
const BESIDE_ROW = 6;

/** Whether a PDF's first page is an HDFC Bank credit card statement, in either layout. */
export function isHdfcCardStatementText(text: string): boolean {
  // the bank names its card business on every statement ("HDFC Bank Credit Cards GSTIN …"); another bank's line that names HDFC Bank does not
  if (!/HDFC\s+Bank\s+Credit\s+Card/i.test(text) || !/Credit\s+Card\s+Statement/i.test(text)) return false;
  const older = /Account\s+Summary/i.test(text) && /Total\s+Dues/i.test(text) && /Minimum\s+Amount\s+Due/i.test(text);
  const newer = /PREVIOUS\s+STATEMENT\s+DUES/i.test(text) && /TOTAL\s+AMOUNT\s+DUE/i.test(text);
  return older || newer;
}

function iso(y: number, m: number, d: number): IsoDate | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const longDate = (d: string, month: string, y: string): IsoDate | null => iso(Number(y), MONTHS.indexOf(month.slice(0, 3).toLowerCase()) + 1, Number(d));

/** A printed figure as an amount owed: negative when the statement marks it a credit. */
function owedOf(printed: string): Dec | null {
  const m = FIGURE_RE.exec(printed.trim());
  const value = m ? parseAmount(m[2]!) : null;
  return value === null ? null : m![1] || m![3] ? value.neg() : value;
}

/** The card's name from the statement's title, a co-branded card's without the bank's own name after it (that is the institution). */
export function hdfcProductName(title: string): string {
  return title
    // the registered mark, which some statements print as a glyph with no letter behind it
    .replace(/[®™\u0000-\u001f\ufffd]/g, " ")
    .replace(/\s+Credit\s+Card\s+Statement$/i, "")
    .replace(/\s+HDFC\s+Bank$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

interface Head {
  product: string;
  date: IsoDate | null;
  last4?: string;
  period: { from: IsoDate; to: IsoDate } | null;
  summary: CardSummary | null;
  /** "Total Dues" / "TOTAL AMOUNT DUE" as printed: the closing balance rounded to the rupee. */
  due: Dec | null;
}

function readHead(lines: readonly TextLine[]): Head {
  const head: Head = { product: "", date: null, period: null, summary: null, due: null };
  const first = lines.filter((l) => l.page === 1);
  let printedFrom: IsoDate | null = null;
  for (let i = 0; i < first.length; i++) {
    const l = first[i]!;
    if (!head.product) {
      // the title is one piece of its line (the older layout prints marks beside it)
      const title = [...l.items.map((it) => it.str.trim()), l.text].find((s) => TITLE_RE.test(s) && !/^HDFC\s+Bank\s+Credit\s+Card\s+Statement$/i.test(s));
      if (title) head.product = hdfcProductName(title);
    }
    if (!head.last4) {
      const number = CARD_NUMBER_RE.exec(l.text);
      const tail = number ? last4Of(number[1]!) : undefined;
      if (tail) head.last4 = tail;
    }
    if (!head.date) {
      const d = STATEMENT_DATE_RE.exec(l.text);
      if (d) head.date = d[1] ? iso(Number(d[3]), Number(d[2]), Number(d[1])) : longDate(d[4]!, d[5]!, d[6]!);
    }
    if (!printedFrom) {
      const p = PERIOD_RE.exec(l.text);
      if (p) printedFrom = longDate(p[1]!, p[2]!, p[3]!);
    }
    if (!head.summary && /Account\s+Summary|PREVIOUS\s+STATEMENT\s+DUES/i.test(l.text)) {
      // the figures are the first line under the headings that has all five: previous, credits, debits, finance charges, total
      for (const under of first.slice(i + 1, i + 9)) {
        const figures = under.items.map((it) => owedOf(it.str)).filter((d): d is Dec => d !== null);
        if (figures.length < 5) continue;
        const [previous, credits, purchases, finance, due] = figures as [Dec, Dec, Dec, Dec, Dec];
        const debits = purchases.abs().plus(finance.abs());
        head.summary = { previous, credits: credits.abs(), debits, closing: previous.minus(credits.abs()).plus(debits) };
        head.due = due;
        break;
      }
    }
  }
  if (head.date) {
    // the newer layout prints its period; the older one's is the month ending on its statement date
    const from = printedFrom && printedFrom <= head.date ? printedFrom : addDays(addMonths(head.date, -1), 1);
    head.period = { from, to: head.date };
  }
  return head;
}

interface Columns {
  desc: number;
  amount: number;
}

function columnsOf(l: TextLine): Columns | null {
  const at = (re: RegExp) => l.items.find((it) => re.test(it.str.trim()))?.x;
  const date = at(/^Date(?:\s*&\s*Time)?$/i);
  const desc = at(/^Transaction\s+Description$/i);
  const amount = at(/^Amount(?:\s*\(in\s+Rs\.?\))?$/i);
  return date !== undefined && desc !== undefined && amount !== undefined && date < desc && desc < amount ? { desc, amount } : null;
}

interface Dated {
  /** The date as printed, with its time. */
  printed: string;
  date: IsoDate | null;
  rest: PdfTextItem[];
}

/** A table line that starts with a date, left of the descriptions: a row. */
function datedOf(l: TextLine, cols: Columns): Dated | null {
  const items = l.items.filter((it, k) => !(k === 0 && it.str.trim() === "null"));
  const first = items[0];
  if (!first || first.x >= cols.desc - 40) return null;
  const m = ROW_DATE_RE.exec(first.str.trim());
  if (!m) return null;
  let printed = first.str.trim().replace(/^null\s+/, "");
  let k = 1;
  // the time as a piece of its own
  while (k < items.length && items[k]!.x < cols.desc - 25 && ROW_TIME_RE.test(items[k]!.str.trim())) {
    printed += ` ${items[k]!.str.trim()}`;
    k += 1;
  }
  return { printed: printed.replace(/\s+/g, " "), date: iso(Number(m[3]), Number(m[2]), Number(m[1])), rest: items.slice(k) };
}

/** Whether every piece of a line sits in the description column: a cardholder's name, or part of a long description. */
const inDescription = (l: TextLine, cols: Columns) => l.items.every((it) => it.x >= cols.desc - 8 && it.x < (cols.desc + cols.amount) / 2);

const joined = (parts: readonly string[]) => parts.join(" ").replace(/\s+/g, " ").trim();

/** The statement's lines, with the notes of any it could not read. */
function readLines(lines: readonly TextLine[]): { read: CardLine[]; warnings: string[] } {
  const read: CardLine[] = [];
  const warnings: string[] = [];
  let cols: Columns | null = null;
  let page = 0;
  let section = "";
  let holder = "";
  /** The start of a long description, printed just above the row it belongs to. */
  let above: { text: string; page: number; y: number }[] = [];
  let last: { line: CardLine; page: number; y: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.page !== page) {
      // each page prints its table's heading again
      page = l.page;
      cols = null;
      last = null;
      above = [];
    }
    const sectionHead = SECTION_RE.exec(l.text);
    if (sectionHead) {
      section = sectionHead[1]!.toLowerCase();
      cols = null;
      last = null;
      continue;
    }
    const heading = columnsOf(l);
    if (heading) {
      cols = heading;
      last = null;
      continue;
    }
    if (!cols) continue;
    const mid = (cols.desc + cols.amount) / 2;
    const dated = datedOf(l, cols);
    if (!dated) {
      if (inDescription(l, cols)) {
        // part of a long description, close under its row or close above the next one
        if (last && last.page === l.page && l.y - last.y <= BESIDE_ROW) {
          last.line.narration = joined([last.line.narration, l.text]);
          last.line.raw.Description = last.line.narration;
          continue;
        }
        const next = lines.slice(i + 1, i + 3).find((n) => n.page === l.page && n.y - l.y <= BESIDE_ROW && datedOf(n, cols!));
        if (next) {
          above.push({ text: l.text, page: l.page, y: l.y });
          continue;
        }
      }
      if (TABLE_END_RE.test(l.text)) {
        cols = null;
        last = null;
        continue;
      }
      if (inDescription(l, cols) && l.items.length === 1 && NAME_RE.test(l.text)) holder = l.text;
      continue;
    }
    const start = above.filter((a) => a.page === l.page && l.y - a.y <= BESIDE_ROW).map((a) => a.text);
    above = [];
    const { rest } = dated;
    const amountItem = [...rest].reverse().find((it) => it.x > mid && FIGURE_RE.test(it.str.trim()));
    const what = `Line "${l.text}"`;
    if (!amountItem) {
      if (rest.length > 0 || start.length > 0) warnings.push(`${what}: could not read its amount; skipped`);
      last = null;
      continue;
    }
    const figure = FIGURE_RE.exec(amountItem.str.trim())!;
    const amount = parseAmount(figure[2]!);
    if (!dated.date || amount === null) {
      warnings.push(`${what}: could not read its ${!dated.date ? "date" : "amount"}; skipped`);
      last = null;
      continue;
    }
    // a credit: "Cr" after the amount (as its own piece too), or a "+" before it and its rupee sign
    const after = rest.filter((it) => it.x > amountItem.x);
    const before = rest.filter((it) => it.x < amountItem.x);
    const marked = Boolean(figure[3]) || after.some((it) => /^Cr$/i.test(it.str.trim()));
    const plus = before.some((it) => it.str.trim() === "+" && amountItem.x - it.x <= 30);
    const credit = marked || plus;
    // the amount as printed: "1,500.00 Cr" in the older layout, "+ 1,500.00" in the newer
    const raw: Record<string, string> = { Date: dated.printed, Description: "", Amount: marked ? `${figure[2]} Cr` : plus ? `+ ${figure[2]}` : figure[2]! };
    const words: string[] = [];
    let convertible = false;
    for (const it of before) {
      const s = it.str.trim();
      const gap = amountItem.x - it.x;
      // the rupee sign and a credit's "+", printed against the amount
      if ((s === "+" && gap <= 30) || (gap <= 12 && s.length <= 3 && !/\d/.test(s))) continue;
      if (s === "EMI" && it.x < cols.desc - 8) {
        convertible = true;
        continue;
      }
      const foreign = it.x >= cols.desc + 100 && (section === "international" || it.x > mid) ? FOREIGN_RE.exec(s) : null;
      if (foreign) {
        raw["Foreign Amount"] = foreign[2]!;
        raw.Currency = foreign[1]!;
        continue;
      }
      if (it.x > mid && POINTS_RE.test(s)) {
        raw["Reward Points"] = s.replace(/\s+/g, "");
        continue;
      }
      words.push(s);
    }
    const narration = joined([...start, ...words]);
    raw.Description = narration;
    if (section) raw.Section = section;
    if (holder) raw.Cardholder = holder;
    if (convertible) raw.EMI = "can be converted";
    const line: CardLine = { date: dated.date, narration, amount, credit, raw };
    read.push(line);
    last = { line, page: l.page, y: l.y };
  }
  // a charge is told by the whole description, the part printed under the row too; a credit is never one (a fee reversed is money back)
  for (const line of read) if (!line.credit && OWN_ENTRY_RE.test(line.narration) && CHARGE_RE.test(line.narration)) line.fee = true;
  return { read, warnings };
}

/** The account a statement is of: the card by its number's tail, named as the statement's title names it. */
export function hdfcCardHint(head: { last4?: string; product: string }): AccountHint {
  const name = head.product;
  return { institution: HDFC_INSTITUTION, accountType: "credit_card", currency: "INR", ...(head.last4 ? { last4: head.last4 } : {}), ...(name ? { name, part: name } : {}) };
}

export const hdfcCardStatement: BespokeParser = {
  id: "hdfc_card_pdf",
  label: "HDFC Bank card statement (PDF)",
  accountTypes: ["credit_card"],

  async detect(input: ParseInput): Promise<number> {
    if (!isPdfInput(input)) return 0;
    try {
      const pages = await pdfPagesFor(input);
      return isHdfcCardStatementText(allLines(pages.slice(0, 1)).map((l) => l.text).join("\n")) ? 0.95 : 0;
    } catch (e) {
      // a protected PDF asks for its password; a file pdf.js cannot open is not this statement
      if (e instanceof PdfPasswordError) throw e;
      return 0;
    }
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const currency = opts.accountCurrency || "INR";
    const lines = allLines(await pdfPagesFor(input));
    const head = readHead(lines);
    const hint = hdfcCardHint(head);
    const ids = identifiersOf(hint);
    const base: ParseResult = { rows: [], warnings: [], checkpoints: [], instrumentsSeen: [], accountHints: [hint], ...(Object.keys(ids).length > 0 ? { accountIdentifiers: ids } : {}), ...(head.period ? { covers: head.period } : {}) };
    if (!head.date || !head.summary || !head.due) {
      base.warnings.push(`The statement's ${!head.date ? "date" : "summary of balances"} could not be read: nothing was read from it`);
      return base;
    }
    const s = head.summary;
    // the total to pay is the closing balance to the nearest rupee
    if (s.closing.minus(head.due).abs().gte(1)) {
      base.warnings.push(`The statement's summary could not be read: previous ${showMoney(s.previous, currency)} less credits ${showMoney(s.credits!, currency)} plus debits ${showMoney(s.debits!, currency)} is not its total due ${showMoney(head.due, currency)}`);
      return base;
    }
    const { read, warnings } = readLines(lines);
    const { rows, warnings: sums } = cardRows(read, s, currency, head.period?.from);
    base.rows = rows;
    base.warnings.push(...warnings, ...sums);
    // what is owed on the statement's own day, to the paisa, whatever day its last line is
    base.checkpoints.push({ date: head.date, kind: "balance", value: s.closing, currency });
    return base;
  },
};
