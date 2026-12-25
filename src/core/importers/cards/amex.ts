// American Express (India) card statement, the "Statement of Account" PDF the site and app give. One layout for the
// charge cards ("Previous Balance Rs … Amount Payable Rs") and the credit cards ("Opening Balance Rs … Minimum Payment Rs", a
// "Statement Period" and a credit summary). Read by position:
//   - the head of every page: "Prepared for | Membership Number | Date", then the name, the masked number and the statement date;
//   - the summary: previous − credits + debits = closing, a credit balance printed with a trailing CR;
//   - the lines under "Details | Foreign Spending | Amount Rs": a date with no year ("November 09", "May 5"), the merchant and
//     its place, the amount in the foreign currency where there is one, the amount in rupees. A line below a row says more
//     about it: "CR" (a credit), the foreign currency's name or code, the card that paid;
//   - headings between them: "New domestic transactions for <cardmember>", "New overseas transactions for …", "OTHER ACCOUNT
//     TRANSACTIONS" (the issuer's own fees and the tax on them); "Total of …" lines are the statement's sums, never rows.
// A row's year is the statement's, or the year before for a month after the statement's month (a January statement's
// December lines). The issuer's charges are FEE rows: everything under OTHER ACCOUNT TRANSACTIONS, and the mark-up on a foreign
// purchase with its tax, printed beside the purchase. Rows, their balances and the checks come from cards/statement.ts. A
// credit card prints its period ("From September 20 to October 19, 2023"); a charge card's is the month ending on its statement date.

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

export const AMEX_INSTITUTION = "American Express";

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_NAMES = MONTHS.join("|");
const ROW_DATE_RE = new RegExp(`^(${MONTH_NAMES})\\s+(\\d{1,2})$`, "i");
const LONG_DATE_RE = new RegExp(`(${MONTH_NAMES})\\s+(\\d{1,2})(?:,\\s*(\\d{4}))?`, "gi");
const FIGURE_RE = /^\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?$|^\d+(?:\.\d{1,2})?$/;
const SUMMARY_FIGURE_RE = /^(\d{1,3}(?:,\d{2,3})*\.\d{2}|\d+\.\d{2})\s*(CR)?$/i;
const NUMBER_RE = /X{2,}[-\s]?X{2,}[-\s]?\d{4,5}/i;
const CARD_LINE_RE = /^Card\s+Number\s+(\S+)/i;
/** The issuer's charge printed among the purchases: the mark-up on a foreign purchase, and the tax on a charge. */
const MARKUP_RE = /^(?:ISSUER\s+MARKUP\s+ASSESSMENT|FOREX\s+MARKUP|(?:GST|IGST|CGST|SGST)(?:\/(?:GST|IGST|CGST|SGST))*\s*@\s*[\d.]+\s*%)$/i;

/** Whether a PDF's first page is an American Express statement of account. */
export function isAmexStatementText(text: string): boolean {
  return /American\s+Express/i.test(text) && /Statement\s+of\s+Account/i.test(text) && /Membership\s+Number/i.test(text) && /Closing\s+Balance\s+Rs/i.test(text);
}

const iso = (y: number, m: number, d: number): IsoDate => `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** The day of a line dated without its year, in a statement made on `statement`: that year, or the one before for a later month. */
export function amexRowDate(month: string, day: number, statement: IsoDate): IsoDate | null {
  const m = MONTHS.indexOf(month.toLowerCase()) + 1;
  if (m === 0 || day < 1 || day > 31) return null;
  const year = Number(statement.slice(0, 4));
  return iso(m > Number(statement.slice(5, 7)) ? year - 1 : year, m, day);
}

interface Head {
  product: string;
  date: IsoDate | null;
  last4?: string;
  summary: CardSummary | null;
  period: { from: IsoDate; to: IsoDate } | null;
}

function owedOf(printed: string): Dec | null {
  const m = SUMMARY_FIGURE_RE.exec(printed.trim());
  const value = m ? parseAmount(m[1]!) : null;
  return value === null ? null : m![2] ? value.neg() : value;
}

function readHead(lines: readonly TextLine[]): Head {
  const head: Head = { product: "", date: null, summary: null, period: null };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.page !== 1) break;
    const strs = l.items.map((it) => it.str.trim());
    // the card's name is the first line's left part: "American Express® Platinum Reserve | SM | Credit Card", beside the issuer's address
    if (!head.product && /^American\s+Express®?\s+\S/i.test(strs[0] ?? "") && !/Banking/i.test(strs[0]!)) {
      head.product = strs
        .filter((s, k) => l.items[k]!.x < 400 && s !== "SM")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
    }
    if (!head.date && /Membership\s+Number/i.test(l.text) && lines[i + 1]) {
      for (const s of lines[i + 1]!.items.map((it) => it.str.trim())) {
        const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
        if (d) head.date = iso(Number(d[3]), Number(d[2]), Number(d[1]));
        if (NUMBER_RE.test(s)) {
          const tail = last4Of(s);
          if (tail) head.last4 = tail;
        }
      }
    }
    if (!head.summary && /Closing\s+Balance\s+Rs/i.test(l.text) && lines[i + 1]) {
      const figures = lines[i + 1]!.items.map((it) => owedOf(it.str)).filter((d): d is Dec => d !== null);
      // previous − credits + debits = closing; the fifth figure is what to pay
      if (figures.length >= 4) head.summary = { previous: figures[0]!, credits: figures[1]!.abs(), debits: figures[2]!.abs(), closing: figures[3]! };
    }
  }
  if (head.date) {
    // "Statement Period | From September 20 to October 19, 2023": the credit cards print it; a charge card's month ends on its statement date
    const printed = lines.find((l) => l.page === 1 && /^Statement\s+Period\b/i.test(l.text));
    const days = printed ? [...printed.text.matchAll(LONG_DATE_RE)].map((m) => amexRowDate(m[1]!, Number(m[2]), head.date!)) : [];
    const from = days.length === 2 && days[0] && days[1] && days[0] <= days[1] ? days[0] : addDays(addMonths(head.date, -1), 1);
    head.period = { from, to: head.date };
  }
  return head;
}

interface Columns {
  foreign: number;
  amount: number;
}

function columnsOf(l: TextLine): Columns | null {
  const at = (re: RegExp) => l.items.find((it) => re.test(it.str.trim()))?.x;
  const details = at(/^Details$/i);
  const foreign = at(/^Foreign\s+Spending$/i);
  const amount = at(/^Amount\s+Rs$/i);
  return details !== undefined && foreign !== undefined && amount !== undefined ? { foreign, amount } : null;
}

interface Pending {
  line: CardLine;
  page: number;
  /** The row's own line, then the last line read as part of it: a line about the row is printed close under it. */
  y: number;
}

/** How far under a row (or under the line before) a line about it is printed, at most, in points. */
const UNDER_ROW = 16;

/** The statement's lines, with the notes of any it could not read. */
function readLines(lines: readonly TextLine[], statement: IsoDate): { read: CardLine[]; warnings: string[] } {
  const read: CardLine[] = [];
  const warnings: string[] = [];
  let cols: Columns | null = null;
  let page = 0;
  let section = "";
  let member = "";
  let pending: Pending | null = null;
  const close = () => {
    if (pending) read.push(pending.line);
    pending = null;
  };
  for (const l of lines) {
    if (l.page !== page) {
      // each page prints the table's heading again; a row's "CR" may be the first line under it
      page = l.page;
      cols = null;
    }
    const heading = columnsOf(l);
    if (heading) {
      cols = heading;
      continue;
    }
    if (!cols) continue;
    const mid = (cols.foreign + cols.amount) / 2;
    const first = l.items[0]!;
    const text = l.text;
    const sectionHead = /^New\s+(domestic|overseas)\s+transactions\s+for\s+(.+?)(?:\s+[\d,]+\.\d{2})?$/i.exec(text);
    if (sectionHead) {
      close();
      section = sectionHead[1]!.toLowerCase();
      member = sectionHead[2]!.trim();
      continue;
    }
    if (/^OTHER\s+ACCOUNT\s+TRANSACTIONS\b/i.test(text)) {
      close();
      section = "other";
      member = "";
      continue;
    }
    if (/^Total\s+of\b|^TOTAL\s+OVERSEAS\s+SPEND\b/i.test(text)) {
      close();
      continue;
    }
    const dated = first.x < cols.foreign / 4 ? ROW_DATE_RE.exec(first.str.trim()) : null;
    if (dated) {
      close();
      const rest = l.items.slice(1);
      const amountItem = [...rest].reverse().find((it) => it.x >= mid && FIGURE_RE.test(it.str.trim()));
      const foreignItem = rest.find((it) => it !== amountItem && it.x >= cols!.foreign - 12 && it.x < mid && FIGURE_RE.test(it.str.trim()));
      const narration = rest
        .filter((it) => it !== amountItem && it !== foreignItem)
        .map((it) => it.str.trim())
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      const what = `Line "${text}"`;
      const date = amexRowDate(dated[1]!, Number(dated[2]), statement);
      const amount = amountItem ? parseAmount(amountItem.str) : null;
      if (!amountItem && rest.length === 0) continue; // a sentence that happens to start with a date
      if (!date || amount === null) {
        warnings.push(`${what}: could not read its ${!date ? "date" : "amount"}; skipped`);
        continue;
      }
      const raw: Record<string, string> = { Date: first.str.trim(), Details: narration, "Amount Rs": amountItem!.str.trim() };
      if (foreignItem) raw["Foreign Spending"] = foreignItem.str.trim();
      if (section) raw.Section = section;
      if (member) raw.Cardmember = member;
      pending = { page: l.page, y: l.y, line: { date, narration, amount, credit: false, fee: section === "other" || MARKUP_RE.test(narration), raw } };
      continue;
    }
    // a line close under a row says more about it; anything further down (the page's foot, an address) is not the row's
    if (!pending || l.page !== pending.page || l.y - pending.y > UNDER_ROW) continue;
    pending.y = l.y;
    for (const it of l.items as readonly PdfTextItem[]) {
      const s = it.str.trim();
      const card = CARD_LINE_RE.exec(s);
      if (s === "CR" && it.x >= mid) pending.line.credit = true;
      else if (card) {
        const tail = last4Of(card[1]!);
        if (tail) pending.line.raw.Card = tail;
      } else if (/^[A-Z][A-Z ]{2,}$/.test(s) && it.x >= cols.foreign - 40 && it.x < mid && pending.line.raw["Foreign Spending"] && !pending.line.raw.Currency) pending.line.raw.Currency = s;
    }
  }
  close();
  // a credit is never the issuer's charge: a fee reversed is money back
  for (const line of read) if (line.credit) delete line.fee;
  return { read, warnings };
}

/** The account a statement is of: the card by its number's tail, named as the statement names it ("Platinum Card"). */
export function amexHint(head: Pick<Head, "last4" | "product">): AccountHint {
  const name = head.product.replace(/^American\s+Express®?\s*/i, "").trim();
  return { institution: AMEX_INSTITUTION, accountType: "credit_card", currency: "INR", ...(head.last4 ? { last4: head.last4 } : {}), ...(name ? { name, part: name } : {}) };
}

export const amexCardStatement: BespokeParser = {
  id: "amex_card_pdf",
  label: "American Express card statement (PDF)",
  accountTypes: ["credit_card"],

  async detect(input: ParseInput): Promise<number> {
    if (!isPdfInput(input)) return 0;
    try {
      const pages = await pdfPagesFor(input);
      return isAmexStatementText(allLines(pages.slice(0, 1)).map((l) => l.text).join("\n")) ? 0.95 : 0;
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
    const hint = amexHint(head);
    const ids = identifiersOf(hint);
    const base: ParseResult = { rows: [], warnings: [], checkpoints: [], instrumentsSeen: [], accountHints: [hint], ...(Object.keys(ids).length > 0 ? { accountIdentifiers: ids } : {}), ...(head.period ? { covers: head.period } : {}) };
    if (!head.date || !head.summary) {
      base.warnings.push(`The statement's ${!head.date ? "date" : "summary of balances"} could not be read: nothing was read from it`);
      return base;
    }
    const s = head.summary;
    if (!s.previous.minus(s.credits!).plus(s.debits!).eq(s.closing)) {
      base.warnings.push(`The statement's summary could not be read: previous ${showMoney(s.previous, currency)} less credits ${showMoney(s.credits!, currency)} plus debits ${showMoney(s.debits!, currency)} is not its closing balance ${showMoney(s.closing, currency)}`);
      return base;
    }
    const { read, warnings } = readLines(lines, head.date);
    const { rows, warnings: sums } = cardRows(read, s, currency, head.period?.from);
    base.rows = rows;
    base.warnings.push(...warnings, ...sums);
    // what is owed on the statement's own day, whatever day its last line is
    base.checkpoints.push({ date: head.date, kind: "balance", value: s.closing, currency });
    return base;
  },
};
