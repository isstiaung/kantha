// SBI Card credit card statement, the monthly PDF the issuer mails and its site gives. One layout, read by position:
//   - the first page's head: "GSTIN of SBI Card …", "Credit Card Number" over the masked number (only its last two digits are
//     printed: "XXXX XXXX XXXX XX12"), "Statement Date" over the date ("18 Jul 2024");
//   - "ACCOUNT SUMMARY": five figures on one line, previous balance, payments/reversals and other credits, purchases and other
//     debits, fees/taxes and interest charges, total outstanding. A credit balance ends in "CR". The total outstanding is printed
//     to the whole rupee; what is owed to the paisa is previous − credits + debits + charges, which the next statement prints as
//     its previous balance, so that is the closing balance here and the printed total only has to be within a rupee of it;
//   - the lines under "Date | Transaction Details | Amount": a date ("11 Jul 24"), the details (a merchant, its town and a
//     country code for a purchase), the amount, then "C" (a credit) or "D" (a debit). The account's own lines come first
//     (payments, waivers, fees); a cardholder's purchases follow "TRANSACTIONS FOR <name>". A line with no date is the tax on
//     the line above it ("IGST DB @ 18.00%") and takes its date;
//   - the period, where the statement prints it under the heading ("for Statement Period: 08 Aug 23 to 07 Sep 23"); an older
//     statement prints "for Statement dated 18 Jul 2024", and its period is the month ending on that day.
// The issuer's charges are FEE rows: a debit among the account's own lines that reads as a fee, a charge, interest or a tax,
// and the tax line under one. The statement prints no product name as text and no foreign-amount column. Rows, their balances
// and the checks come from cards/statement.ts.

import { addDays, type IsoDate } from "@/core/model/dates";
import { ZERO, type Dec } from "@/core/model/decimal";
import { PdfPasswordError } from "../pdf/extract";
import type { AccountHint, BespokeParser, ParseInput, ParseOptions, ParseResult } from "../bespoke/types";
import { addMonths, allLines, isPdfInput, pdfPagesFor, type TextLine } from "../bespoke/helpers";
import { identifiersOf, last4Of } from "../accountHints";
import { parseAmount } from "../generic/parse";
import { cardRows, type CardLine, type CardSummary } from "./statement";
import { money as showMoney } from "@/strings/format";

export const SBI_CARD_INSTITUTION = "SBI Card";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY = "\\d{1,2}[\\s-]+[A-Za-z]{3,9}[\\s-]+(?:\\d{4}|\\d{2})";
const DAY_RE = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s-]+(\d{4}|\d{2})$/;
const FIGURE = "(?:\\d{1,3}(?:,\\d{2,3})*|\\d+)\\.\\d{2}";
/** A line of the table: an optional date, the details, the amount, then C or D. */
const ROW_RE = new RegExp(`^(?:(${DAY})\\s+)?(.*?)\\s*(${FIGURE})\\s+([CD])$`);
const SUMMARY_RE = new RegExp(`^(?:${FIGURE}(?:\\s*CR)?\\s*){5}$`, "i");
const SUMMARY_FIGURE_RE = new RegExp(`(${FIGURE})(\\s*CR)?`, "gi");
const PERIOD_RE = new RegExp(`Statement\\s+Period\\s*:?\\s*(${DAY})\\s+to\\s+(${DAY})`, "i");
const DATED_RE = new RegExp(`Statement\\s+dated\\s*:?\\s*(${DAY})`, "i");
const NUMBER_RE = /[X*\d]{4}(?:[\s-]?[X*\d]{4}){2,3}/i;
/** A debit among the account's own lines that is the issuer's charge. */
const CHARGE_RE = /\bFEES?\b|\bCHARGE[SD]?\b|\bINTEREST\b|\bFINANCE\b|\bMARK[\s-]?UP\b|\bPENALTY\b/i;
const TAX_RE = /\b(?:[ICS]|UT)?GST\b|\bTAX\b|\bCESS\b/i;

/** Whether a PDF's first page is an SBI Card statement. */
export function isSbiCardStatementText(text: string): boolean {
  return /\bSBI\s+Card\b/i.test(text) && /Credit\s+Card\s+Number/i.test(text) && /ACCOUNT\s+SUMMARY/i.test(text) && /Total\s+Outstanding/i.test(text) && /Transaction\s+Details/i.test(text);
}

/** The day a statement prints as "18 Jul 2024" or "11 Jul 24". */
export function sbiCardDay(printed: string): IsoDate | null {
  const m = DAY_RE.exec(printed.trim());
  if (!m) return null;
  const month = MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1;
  const day = Number(m[1]);
  if (month === 0 || day < 1 || day > 31) return null;
  const year = m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

interface Summary extends CardSummary {
  credits: Dec;
  debits: Dec;
  /** The part of the debits the statement counts as fees, taxes and interest. */
  charges: Dec;
  /** The total outstanding as printed, to the whole rupee. */
  printed: Dec;
}

interface Head {
  date: IsoDate | null;
  /** The card's number as printed, masked. */
  number: string;
  summary: Summary | null;
  period: { from: IsoDate; to: IsoDate } | null;
}

/** How many lines under a label its value is printed, at most. */
const UNDER_LABEL = 3;

function summaryOf(text: string): Summary | null {
  if (!SUMMARY_RE.test(text)) return null;
  const figures = [...text.matchAll(SUMMARY_FIGURE_RE)].map((m) => {
    const value = parseAmount(m[1]!);
    return value === null ? null : m[2] ? value.neg() : value;
  });
  if (figures.length !== 5 || figures.some((f) => f === null)) return null;
  const [previous, credits, purchases, charges, printed] = figures as Dec[];
  const debits = purchases!.abs().plus(charges!.abs());
  // to the paisa: the total outstanding is printed to the whole rupee
  return { previous: previous!, credits: credits!.abs(), debits, charges: charges!.abs(), printed: printed!, closing: previous!.minus(credits!.abs()).plus(debits) };
}

function readHead(lines: readonly TextLine[]): Head {
  const head: Head = { date: null, number: "", summary: null, period: null };
  let from: IsoDate | null = null;
  let dated: IsoDate | null = null;
  let inSummary = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.page === 1) {
      const under = lines.slice(i + 1, i + 1 + UNDER_LABEL).filter((n) => n.page === 1);
      if (!head.number && /Credit\s+Card\s+Number/i.test(l.text)) {
        const after = l.text.replace(/^.*Credit\s+Card\s+Number/i, "");
        for (const text of [after, ...under.map((n) => n.text)]) {
          const m = NUMBER_RE.exec(text);
          if (m && /\d/.test(m[0])) {
            head.number = m[0].replace(/\s+/g, " ").trim();
            break;
          }
        }
      }
      const label = head.date ? undefined : l.items.find((it) => /^Statement\s+Date$/i.test(it.str.trim()));
      if (label) {
        // the first day printed under the label: the payment due date is printed further down, under its own
        for (const n of under) {
          const values = n.items.filter((it) => sbiCardDay(it.str) !== null && /\d{4}\s*$/.test(it.str));
          const nearest = values.sort((a, b) => Math.abs(a.x - label.x) - Math.abs(b.x - label.x))[0];
          if (!nearest) continue;
          head.date = sbiCardDay(nearest.str);
          break;
        }
      }
      if (/\bACCOUNT\s+SUMMARY\b/i.test(l.text)) inSummary = true;
      else if (/Transaction\s+Details/i.test(l.text)) inSummary = false;
      else if (inSummary && !head.summary) head.summary = summaryOf(l.text);
    }
    const period = from ? null : PERIOD_RE.exec(l.text);
    if (period) {
      from = sbiCardDay(period[1]!);
      dated = dated ?? sbiCardDay(period[2]!);
    }
    const on = dated ? null : DATED_RE.exec(l.text);
    if (on) dated = sbiCardDay(on[1]!);
  }
  head.date = head.date ?? dated;
  if (head.date) head.period = { from: from && from <= head.date ? from : addDays(addMonths(head.date, -1), 1), to: head.date };
  return head;
}

interface Columns {
  details: number;
  amount: number;
}

function columnsOf(l: TextLine): Columns | null {
  const at = (re: RegExp) => l.items.find((it) => re.test(it.str.trim()))?.x;
  const date = at(/^Date$/i);
  const details = at(/^Transaction\s+Details$/i);
  const amount = at(/^Amount\b/i);
  return date !== undefined && details !== undefined && amount !== undefined ? { details, amount } : null;
}

/** The statement's lines, with the notes of any it could not read. */
function readLines(lines: readonly TextLine[]): { read: CardLine[]; warnings: string[] } {
  const read: CardLine[] = [];
  const warnings: string[] = [];
  let cols: Columns | null = null;
  let member = "";
  let above: CardLine | null = null;
  for (const l of lines) {
    const heading = columnsOf(l);
    if (heading) {
      cols = heading;
      continue;
    }
    if (!cols) continue;
    const text = l.text;
    const section = /^TRANSACTIONS\s+FOR\s+(.+)$/i.exec(text);
    if (section) {
      member = section[1]!.trim();
      above = null;
      continue;
    }
    const first = l.items[0]!;
    const last = l.items[l.items.length - 1]!;
    // a line of the table ends in the amount's column, its C or D printed apart; a sentence on a later page does not
    const row = last.x > cols.details && l.items.length > 1 ? ROW_RE.exec(text) : null;
    if (!row) {
      // a date standing alone in the date column starts a line of the table, whatever follows it
      if (first.x < cols.details && sbiCardDay(first.str) !== null) warnings.push(`Line "${text}": could not read its amount or whether it is a credit or a debit; skipped`);
      continue;
    }
    const narration = row[2]!.replace(/\s+/g, " ").trim();
    const amount = parseAmount(row[3]!);
    const credit = row[4] === "C";
    // a line with no date is the tax on the line above it
    const date: IsoDate | null = row[1] ? sbiCardDay(row[1]) : (above?.date ?? null);
    if (!date || amount === null) {
      warnings.push(`Line "${text}": could not read its ${!date ? "date" : "amount"}; skipped`);
      continue;
    }
    const raw: Record<string, string> = { ...(row[1] ? { Date: row[1] } : {}), "Transaction Details": narration, Amount: row[3]!, "C/D": row[4]! };
    if (member) {
      raw.Cardmember = member;
      const country = /\s([A-Z]{2})$/.exec(narration);
      if (country) raw.Country = country[1]!;
    }
    const fee = !credit && (row[1] ? !member && (CHARGE_RE.test(narration) || TAX_RE.test(narration)) : above?.fee === true || TAX_RE.test(narration));
    const line: CardLine = { date, narration, amount, credit, ...(fee ? { fee: true } : {}), raw };
    read.push(line);
    if (row[1]) above = line;
  }
  return { read, warnings };
}

/** The account a statement is of: the card by its number's tail, where the statement prints four digits of it. */
export function sbiCardHint(number: string): AccountHint {
  const last4 = last4Of(number);
  return { institution: SBI_CARD_INSTITUTION, accountType: "credit_card", currency: "INR", ...(last4 ? { last4 } : {}) };
}

export const sbiCardStatement: BespokeParser = {
  id: "sbi_card_pdf",
  label: "SBI Card card statement (PDF)",
  accountTypes: ["credit_card"],

  async detect(input: ParseInput): Promise<number> {
    if (!isPdfInput(input)) return 0;
    try {
      const pages = await pdfPagesFor(input);
      return isSbiCardStatementText(allLines(pages.slice(0, 1)).map((l) => l.text).join("\n")) ? 0.95 : 0;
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
    const hint = sbiCardHint(head.number);
    const ids = identifiersOf(hint);
    const base: ParseResult = { rows: [], warnings: [], checkpoints: [], instrumentsSeen: [], accountHints: [hint], ...(Object.keys(ids).length > 0 ? { accountIdentifiers: ids } : {}), ...(head.period ? { covers: head.period } : {}) };
    if (!head.date || !head.summary) {
      base.warnings.push(`The statement's ${!head.date ? "date" : "summary of balances"} could not be read: nothing was read from it`);
      return base;
    }
    const s = head.summary;
    if (!s.closing.minus(s.printed).abs().lt(1)) {
      base.warnings.push(`The statement's summary could not be read: previous ${showMoney(s.previous, currency)} less credits ${showMoney(s.credits, currency)} plus debits and charges ${showMoney(s.debits, currency)} is not its total outstanding ${showMoney(s.printed, currency)}`);
      return base;
    }
    const { read, warnings } = readLines(lines);
    const { rows, warnings: sums } = cardRows(read, { previous: s.previous, closing: s.closing, credits: s.credits, debits: s.debits }, currency, head.period?.from);
    base.rows = rows;
    base.warnings.push(...warnings, ...sums);
    // every line is in: the statement also says how much of its debits are the issuer's charges
    const charges = read.reduce((a, line) => (line.fee ? a.plus(line.amount) : a), ZERO);
    if (warnings.length === 0 && sums.length === 0 && !charges.eq(s.charges)) {
      base.warnings.push(`The statement's fees, taxes and interest come to ${showMoney(s.charges, currency)}, the lines taken as the issuer's charges add up to ${showMoney(charges, currency)}: a charge may be booked as a purchase, or a purchase as a charge`);
    }
    // what is owed on the statement's own day, whatever day its last line is
    base.checkpoints.push({ date: head.date, kind: "balance", value: s.closing, currency });
    return base;
  },
};
