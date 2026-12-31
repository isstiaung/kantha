// Axis Bank credit card statement, the monthly PDF the bank e-mails. One layout for its cards: the card's name is the
// first line ("MY ZONE CREDIT CARD STATEMENT", "Axis Bank Visa Privilege Credit Card Statement"); the positions drift between
// years, the order of things does not. Read by position:
//   - "PAYMENT SUMMARY": under "Total Payment Due | Minimum Payment Due | Statement Period | Payment Due Date | Statement
//     Generation Date" a line of figures and dates ("06/10/2023 - 04/11/2023", the due date, the day the statement was made);
//   - under "Credit Card Number | Credit Limit | …" the card's number, masked in its middle;
//   - under "Previous Balance - Payments - Credits + Purchase + Cash Advance + Other Debit&Charges = Total Payment Due" seven
//     figures; the first and last say which way they are owed ("Dr", or "Cr" when the bank owes the cardholder), printed
//     beside the figure or as a piece of their own, and not at all beside 0.00;
//   - "Account Summary", the lines under "DATE | TRANSACTION DETAILS | MERCHANT CATEGORY | AMOUNT (Rs.)": a "Card No: … Name …"
//     line heads each card's lines (a statement can carry two cards of one account, a replaced card beside its successor), then a
//     date, the merchant (with its city and country, as separate pieces or run together), the merchant's category, and the
//     amount ending in Dr or Cr. A cell too long for its column wraps: its other lines are printed close above and below the
//     line that carries the date and the amount. The table runs on over pages, each printing the heading again, to
//     "**** End of Statement ****".
// The bank's own lines (a fee, the mark-up on a foreign purchase, interest, the tax on them) print no merchant category: a
// debit with none whose words name a charge is a FEE. No foreign amount is printed. Rows, their balances and the checks come
// from cards/statement.ts.
//
// The seven figures do not always add up among themselves: the bank has been seen printing 0.00 for "Payments" in a month with
// a payment among its lines. The lines are held to the summary's credits and debits when the summary adds up; when it does
// not, they are held to what it says was owed before and after, which the statements either side bear out.
//
// The rewards are a box at the foot of the first page, kept as the statement's card facts (cards/facts.ts): a balance and
// its day, nothing earned or redeemed. Its three headings are printed over two lines, "eDGE REWARD | BALANCE AS | CUSTOMER"
// above "POINTS | ON DATE | ID" (or "CUSTOMER ID" in one piece on the first), and under them the points, the day
// ("12-07-2021", some days before the statement was made) and the customer's id; the bank's address runs on to the right of
// all three lines, so the points and the day are the two pieces left of the customer's column. A box with nothing under its
// headings gives no balance. The customer's id is not kept. Nothing is said of a box that is not there or does not read so.
//
// The printed period can start a day or two after the day the statement before was made, and end a day after the day its own
// statement was made. The closing balance stands on the day the statement was made; a line dated before the printed first day
// is booked on it (cards/statement.ts), its own day kept.

import type { IsoDate } from "@/core/model/dates";
import type { Dec } from "@/core/model/decimal";
import { PdfPasswordError } from "../pdf/extract";
import type { PdfTextItem } from "../pdf/extract";
import type { AccountHint, BespokeParser, ParseInput, ParseOptions, ParseResult } from "../bespoke/types";
import { allLines, isPdfInput, pdfPagesFor, type TextLine } from "../bespoke/helpers";
import { identifiersOf, last4Of } from "../accountHints";
import { parseAmount } from "../generic/parse";
import type { CardFacts, CardRewards } from "./facts";
import { cardRows, type CardLine, type CardSummary } from "./statement";

export const AXIS_CARD_INSTITUTION = "Axis Bank";

const DATE_RE = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const PERIOD_RE = /(\d{2}\/\d{2}\/\d{4})\s*-\s*(\d{2}\/\d{2}\/\d{4})/;
const FIGURE = String.raw`(?:\d{1,3}(?:,\d{2,3})*|\d+)\.\d{2}`;
/** A figure, with which way it is owed where that is printed beside it: "1,234.50 Dr", "31.20 Cr", "0.00". */
const AMOUNT_RE = new RegExp(`^(${FIGURE})\\s*(Dr|Cr)?\\.?$`, "i");
const MARK_RE = /^(Dr|Cr)\.?$/i;
/** A card number masked in its middle, its last four digits left: "400000******1007", "40000000****1007", "4000 00XX XXXX 1007". */
const NUMBER_RE = /^(?=.*[X#*])[\dX#* -]{4,}\d{4}$/i;
const SUMMARY_LABEL_RE = /Previous\s+Balance\s*-\s*Payments\s*-\s*Credits\s*\+\s*Purchase/i;
const END_RE = /\*+\s*End\s+of\s+Statement\s*\*+/i;
/** What the bank calls its own charges: a fee, a mark-up, interest, a surcharge, a penalty, and the tax on any of them. */
const CHARGE_RE = /\b(?:FEES?|CHARGES?|CHGS?|GST|IGST|CGST|SGST|UTGST|CESS|TAX|MARK\s?-?\s?UP|INTEREST|FINANCE|SURCHARGE|PENALTY|PENAL)\b/i;

/** Whether a PDF's first page is an Axis Bank credit card statement. */
export function isAxisCardStatementText(text: string): boolean {
  return /axis\s*bank/i.test(text) && /Credit\s+Card\s+Statement/i.test(text) && /Statement\s+Generation\s+Date/i.test(text) && SUMMARY_LABEL_RE.test(text);
}

function isoOf(printed: string): IsoDate | null {
  const m = DATE_RE.exec(printed.trim());
  if (!m) return null;
  const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const real = new Date(Date.UTC(y, mo - 1, d));
  return real.getUTCFullYear() === y && real.getUTCMonth() === mo - 1 && real.getUTCDate() === d ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

interface Head {
  /** The card as the statement's first line names it, without the bank's name and the word "Statement". */
  product: string;
  /** The day the statement was made: what its total was owed on. */
  date: IsoDate | null;
  period: { from: IsoDate; to: IsoDate } | null;
  last4?: string;
  /** Previous, payments, credits, purchases, cash advances, other debits, total due: as amounts owed. */
  figures: Dec[] | null;
}

/** The figures of a line from its left, each with the Dr or Cr printed beside or after it (Cr: the bank owes it, so negative), up to the first piece that is neither. */
function owedFigures(items: readonly PdfTextItem[]): Dec[] {
  const out: Dec[] = [];
  let marked = true; // a mark needs a figure before it that has none yet
  for (const it of items) {
    const s = it.str.trim();
    const fig = AMOUNT_RE.exec(s);
    if (fig) {
      const value = parseAmount(fig[1]!);
      if (value === null) break;
      out.push(fig[2]?.toLowerCase() === "cr" ? value.neg() : value);
      marked = fig[2] !== undefined;
    } else if (MARK_RE.test(s) && !marked) {
      if (/^cr/i.test(s)) out[out.length - 1] = out[out.length - 1]!.neg();
      marked = true;
    } else break;
  }
  return out;
}

function readHead(lines: readonly TextLine[]): Head {
  const head: Head = { product: "", date: null, period: null, figures: null };
  const first = lines.filter((l) => l.page === 1);
  for (let i = 0; i < first.length; i++) {
    const l = first[i]!;
    const under = first.slice(i + 1, i + 5);
    if (!head.product && /Credit\s+Card\s+Statement\s*$/i.test(l.text)) {
      head.product = l.text
        .replace(/\s*Statement\s*$/i, "")
        .replace(/^Axis\s+Bank\s+/i, "")
        .trim();
    }
    if (!head.date && /Statement\s+Period/i.test(l.text) && /Statement\s+Generation\s+Date/i.test(l.text)) {
      // the figures and dates under the headings: the period, then the due date, then the day it was made (the last heading)
      const values = under.find((u) => PERIOD_RE.test(u.text));
      const period = values ? PERIOD_RE.exec(values.text) : null;
      const days = values ? values.items.map((it) => isoOf(it.str)).filter((d): d is IsoDate => d !== null) : [];
      const from = period ? isoOf(period[1]!) : null;
      const made = days[days.length - 1] ?? null;
      if (from && made && from <= made) {
        head.date = made;
        head.period = { from, to: made };
      }
    }
    if (!head.last4 && /^Credit\s+Card\s+Number\b/i.test(l.text)) {
      const limit = l.items[1]?.x ?? Infinity;
      for (const u of under) {
        const number = u.items.find((it) => it.x < limit && NUMBER_RE.test(it.str.trim()));
        const tail = number ? last4Of(number.str.trim()) : undefined;
        if (tail) {
          head.last4 = tail;
          break;
        }
      }
    }
    if (!head.figures && SUMMARY_LABEL_RE.test(l.text)) {
      // a note runs down the right of the summary; the figures are the line under the label that starts with one
      const values = under.find((u) => u.items[0]!.x <= l.items[0]!.x + 40 && AMOUNT_RE.test(u.items[0]!.str.trim()));
      const figures = values ? owedFigures(values.items) : [];
      if (figures.length === 7) head.figures = figures;
    }
  }
  return head;
}

/** A heading printed in capitals, as a name ("eDGE REWARD POINTS" is "eDGE Reward Points"); a word not all in capitals stays as printed. */
const asName = (heading: string): string =>
  heading
    .split(/\s+/)
    .map((w) => (/^[A-Z]{2,}$/.test(w) ? w[0]! + w.slice(1).toLowerCase() : w))
    .join(" ");

/** How far under the first line of the rewards box's headings its second line and its figures are printed, at most. */
const BOX_REACH = 30;
/** A count of points: a whole number, with commas or without. */
const WHOLE_RE = /^(?:\d{1,3}(?:,\d{2,3})+|\d+)$/;
const BOX_DAY_RE = /^(\d{2})-(\d{2})-(\d{4})$/;

/** The one name a heading's cell prints: its piece, or the first of pieces printed over one another; null for pieces side by side. */
function cellName(pieces: readonly PdfTextItem[]): string | null {
  const [first, ...others] = [...pieces].sort((a, b) => a.x - b.x);
  if (!first || others.some((o) => o.x >= first.x + first.width)) return null;
  return first.str.trim();
}

/** The rewards box: the programme its first column names, the balance under it and the day under "BALANCE AS ON DATE". */
function readRewards(lines: readonly TextLine[]): CardRewards | null {
  for (let i = 0; i < lines.length; i++) {
    const top = lines[i]!;
    const as = top.items.find((it) => /^BALANCE\s+AS$/i.test(it.str.trim()));
    if (!as) continue;
    const customer = top.items.find((it) => it.x > as.x && /^CUSTOMER\b/i.test(it.str.trim()));
    const under = lines.slice(i + 1).filter((l) => l.page === top.page && l.y > top.y && l.y - top.y <= BOX_REACH);
    const second = under.find((l) => l.items.some((it) => /^ON\s+DATE$/i.test(it.str.trim())));
    const on = second?.items.find((it) => /^ON\s+DATE$/i.test(it.str.trim()));
    // not the box's headings: another line that happens to say the same
    if (!customer || !second || !on) continue;
    const names = [cellName(top.items.filter((it) => it.x < as.x)), cellName(second.items.filter((it) => it.x < on.x))];
    if (!names[0] || !names[1]) return null;
    // the customer's id and the bank's address are printed on the same line, to the right
    const cut = (as.x + as.width + customer.x) / 2;
    for (const l of under) {
      if (l.y <= second.y) continue;
      const cells = l.items.filter((it) => it.x < cut).map((it) => it.str.trim());
      if (cells.length === 0) continue;
      const day = cells.length === 2 ? BOX_DAY_RE.exec(cells[1]!) : null;
      const balanceOn = day ? isoOf(`${day[1]}/${day[2]}/${day[3]}`) : null;
      const closing = day && WHOLE_RE.test(cells[0]!) ? parseAmount(cells[0]!) : null;
      if (!balanceOn || !closing) return null;
      return { programme: asName(`${names[0]} ${names[1]}`), unit: "points", closing, balanceOn };
    }
    return null;
  }
  return null;
}

/** What the statement prints of the card beside its lines: its name, and its points on the day the box says. */
export function axisCardFacts(date: IsoDate, product: string, lines: readonly TextLine[]): CardFacts {
  const rewards = readRewards(lines);
  return { date, ...(product ? { product } : {}), ...(rewards ? { rewards: [rewards] } : {}) };
}

interface Columns {
  details: number;
  /** Where the merchant's category starts: its heading is centred over it, so a little left of the heading. */
  category: number;
}

function columnsOf(l: TextLine): Columns | null {
  const at = (re: RegExp) => l.items.find((it) => re.test(it.str.trim()))?.x;
  const date = at(/^DATE$/i);
  const details = at(/^TRANSACTION\s+DETAILS$/i);
  const category = at(/^MERCHANT\s+CATEGORY$/i);
  const amount = at(/^AMOUNT\b/i);
  return date !== undefined && details !== undefined && category !== undefined && amount !== undefined ? { details, category: category - 35 } : null;
}

interface Piece {
  y: number;
  x: number;
  str: string;
}

interface Found {
  page: number;
  y: number;
  what: string;
  date: IsoDate | null;
  printedDate: string;
  amount: Dec | null;
  printedAmount: string;
  credit: boolean;
  card?: string;
  category: number;
  pieces: Piece[];
}

/** How far above or below its dated line a wrapped cell's other lines are printed, at most: less than the step between two rows. */
const WRAP_REACH = 9;

/** The amount at a line's right end, "1,234.00 Dr" in one piece or two; null when the line ends in something else. */
function amountAtEnd(items: readonly PdfTextItem[]): { amount: Dec; credit: boolean; printed: string; pieces: number } | null {
  const last = items[items.length - 1];
  if (!last) return null;
  const s = last.str.trim();
  const whole = AMOUNT_RE.exec(s);
  if (whole?.[2]) {
    const amount = parseAmount(whole[1]!);
    return amount === null ? null : { amount, credit: /^cr/i.test(whole[2]), printed: s, pieces: 1 };
  }
  const before = items[items.length - 2]?.str.trim() ?? "";
  const fig = MARK_RE.test(s) ? AMOUNT_RE.exec(before) : null;
  if (!fig || fig[2]) return null;
  const amount = parseAmount(fig[1]!);
  return amount === null ? null : { amount, credit: /^cr/i.test(s), printed: `${before} ${s}`, pieces: 2 };
}

/** The statement's lines, with the notes of any it could not read. */
function readLines(lines: readonly TextLine[]): { read: CardLine[]; warnings: string[] } {
  const warnings: string[] = [];
  const found: Found[] = [];
  /** Lines in the table that carry no date: a wrapped cell's other lines, or the page's furniture. */
  const loose: TextLine[] = [];
  let cols: Columns | null = null;
  let page = 0;
  let card: string | undefined;
  for (const l of lines) {
    if (l.page !== page) {
      // the table runs on only under its heading, printed again on each page it reaches
      page = l.page;
      cols = null;
    }
    const heading = columnsOf(l);
    if (heading) {
      cols = heading;
      continue;
    }
    if (!cols) continue;
    if (END_RE.test(l.text)) break;
    if (/^Card\s+No\b/i.test(l.text)) {
      const number = l.items.find((it) => NUMBER_RE.test(it.str.trim()));
      card = number ? last4Of(number.str.trim()) : undefined;
      continue;
    }
    const first = l.items[0]!;
    if (first.x >= cols.details || !DATE_RE.test(first.str.trim())) {
      loose.push(l);
      continue;
    }
    const end = amountAtEnd(l.items);
    const middle = l.items.slice(1, end ? l.items.length - end.pieces : l.items.length);
    found.push({
      page: l.page,
      y: l.y,
      what: `Line "${l.text}"`,
      date: isoOf(first.str),
      printedDate: first.str.trim(),
      amount: end?.amount ?? null,
      printedAmount: end?.printed ?? "",
      credit: end?.credit ?? false,
      ...(card ? { card } : {}),
      category: cols.category,
      pieces: middle.map((it) => ({ y: l.y, x: it.x, str: it.str.trim() })),
    });
  }
  // a wrapped cell's other lines sit close above and below the dated line, in its columns; the page's furniture does neither
  const left = Math.min(...found.flatMap((f) => f.pieces.map((p) => p.x)), Infinity);
  for (const l of loose) {
    const near = found.filter((f) => f.page === l.page && Math.abs(f.y - l.y) <= WRAP_REACH).sort((a, b) => Math.abs(a.y - l.y) - Math.abs(b.y - l.y))[0];
    if (near && l.items[0]!.x >= left - 2 && !amountAtEnd(l.items)) near.pieces.push(...l.items.map((it) => ({ y: l.y, x: it.x, str: it.str.trim() })));
    else if (amountAtEnd(l.items)) warnings.push(`Line "${l.text}": an amount with no date; skipped`);
  }
  const read: CardLine[] = [];
  for (const f of found) {
    if (!f.date || f.amount === null) {
      warnings.push(`${f.what}: could not read its ${!f.date ? "date" : "amount"}; skipped`);
      continue;
    }
    const inOrder = [...f.pieces].sort((a, b) => a.y - b.y || a.x - b.x);
    const details = inOrder.filter((p) => p.x < f.category).map((p) => p.str);
    const category = inOrder
      .filter((p) => p.x >= f.category)
      .map((p) => p.str)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const narration = details.join(" ").replace(/\s+/g, " ").trim();
    const raw: Record<string, string> = { Date: f.printedDate, "Transaction Details": narration, "Amount (Rs.)": f.printedAmount };
    if (category) raw["Merchant Category"] = category;
    if (f.card) raw.Card = f.card;
    // "MERCHANT | CITY | IN": where the merchant's country is a piece of its own, it is kept
    const country = details.length >= 2 && f.pieces.every((p) => p.y === f.y) ? details[details.length - 1]! : "";
    if (/^[A-Z]{2}$/.test(country)) raw.Country = country;
    const fee = !f.credit && !category && CHARGE_RE.test(narration);
    read.push({ date: f.date, narration, amount: f.amount, credit: f.credit, ...(fee ? { fee } : {}), raw });
  }
  return { read, warnings };
}

/** The account a statement is of: the card by its number's tail, named as the statement names it ("MY ZONE CREDIT CARD"). */
export function axisCardHint(head: { last4?: string; product: string }): AccountHint {
  return { institution: AXIS_CARD_INSTITUTION, accountType: "credit_card", currency: "INR", ...(head.last4 ? { last4: head.last4 } : {}), ...(head.product ? { name: head.product, part: head.product } : {}) };
}

/** What the lines are held to: the balances always, the period's credits and debits when the seven figures add up among themselves. */
function summaryOf(figures: readonly Dec[]): CardSummary {
  const [previous, payments, credits, purchases, cash, other, closing] = figures as [Dec, Dec, Dec, Dec, Dec, Dec, Dec];
  const allCredits = payments.plus(credits);
  const allDebits = purchases.plus(cash).plus(other);
  return previous.minus(allCredits).plus(allDebits).eq(closing) ? { previous, closing, credits: allCredits, debits: allDebits } : { previous, closing };
}

export const axisCardStatement: BespokeParser = {
  id: "axis_card_pdf",
  label: "Axis Bank card statement (PDF)",
  accountTypes: ["credit_card"],

  async detect(input: ParseInput): Promise<number> {
    if (!isPdfInput(input)) return 0;
    try {
      const pages = await pdfPagesFor(input);
      return isAxisCardStatementText(allLines(pages.slice(0, 1)).map((l) => l.text).join("\n")) ? 0.95 : 0;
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
    const hint = axisCardHint(head);
    const ids = identifiersOf(hint);
    const base: ParseResult = { rows: [], warnings: [], checkpoints: [], instrumentsSeen: [], accountHints: [hint], ...(Object.keys(ids).length > 0 ? { accountIdentifiers: ids } : {}), ...(head.period ? { covers: head.period } : {}) };
    if (!head.date || !head.figures) {
      base.warnings.push(`The statement's ${!head.date ? "date" : "summary of balances"} could not be read: nothing was read from it`);
      return base;
    }
    const summary = summaryOf(head.figures);
    const { read, warnings } = readLines(lines);
    const { rows, warnings: sums } = cardRows(read, summary, currency, head.period?.from);
    base.rows = rows;
    base.card = axisCardFacts(head.date, head.product, lines);
    base.warnings.push(...warnings, ...sums);
    // what is owed on the day the statement was made, whatever day its last line is
    base.checkpoints.push({ date: head.date, kind: "balance", value: summary.closing, currency });
    return base;
  },
};
