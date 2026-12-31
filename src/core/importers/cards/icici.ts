// ICICI Bank credit card statement, the "CREDIT CARD STATEMENT" PDF the bank mails each month. One layout for the
// bank's cards, whatever the product. Read by position:
//   - the summary on the first page: "Total Amount due = Previous Balance + Purchases / Charges + Cash Advances − Payments /
//     Credits", the figures on the line under the signs, a credit balance printed with a trailing CR;
//   - the period at the foot of the first page ("Statement period : October 4, 2024 to November 3, 2024"), whose last day is the
//     "STATEMENT DATE" printed above the summary: what is owed stands on that day. A period can span months (the bank makes
//     up no statement for a month with nothing owed and nothing bought or paid);
//   - the lines under "Date | SerNo. | Transaction Details | Reward Points | Intl.# amount | Amount (in ₹)": the day in full,
//     the serial number, the merchant with its place and country, the points earned (0 on a payment or a charge, negative
//     on a refund; kept as printed in `raw["Reward Points"]`, with a comma or a "+" where one is printed), the amount in
//     the foreign currency where there is one, the rupee amount, with a trailing CR on a credit. A long merchant runs onto a
//     line of its own close under its row. A masked card number on a line of its own heads the lines of that card (the
//     primary card, an add-on, a card that replaced another): all of them are one account with one balance;
//   - the table ends at the note under its last line ("# International Spends"); a later page that prints the heading again
//     carries it on. The pie chart of spends printed left of the table, the offers, anything under that note and the pages
//     of worked examples ("SL. No | Transaction | ₹") are never rows: a row is a line of the table with a full date in its
//     Date column;
//   - the block headed "EARNINGS", left of the table's foot: "Earned" and "Earnings transfered to <a balance>", each with
//     its figure under it. Earned is the points beside the period's lines added up, a refund's taken off, whichever card
//     of the account they are under; the other is what the bank paid out of them. They are the card's rewards
//     (cards/facts.ts), counted in money where the statement's own note says so ("*Earnings will be in the form of … balance"),
//     in points otherwise. The block prints no balance before or after. A statement without the block has no rewards read
//     (a product whose rewards are printed another way is not read here), and nothing is said of it.
// The bank's own charges are FEE rows: a fee, interest or a charge it names without a place and country, and the tax on
// one ("IGST-CI@18%"). The mark-up on a foreign purchase is inside its rupee amount. Rows, their balances and the checks
// come from cards/statement.ts.

import { addDays, type IsoDate } from "@/core/model/dates";
import { D, type Dec } from "@/core/model/decimal";
import type { PdfPage, PdfTextItem } from "../pdf/extract";
import { PdfPasswordError } from "../pdf/extract";
import type { AccountHint, BespokeParser, ParseInput, ParseOptions, ParseResult } from "../bespoke/types";
import { addMonths, allLines, isPdfInput, pageLines, pdfPagesFor, type TextLine } from "../bespoke/helpers";
import { identifiersOf, last4Of } from "../accountHints";
import { parseAmount } from "../generic/parse";
import { cardRows, type CardLine, type CardSummary } from "./statement";
import type { CardFacts, CardRewards } from "./facts";
import { money as showMoney } from "@/strings/format";

export const ICICI_INSTITUTION = "ICICI Bank";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const LONG_DATE = "([A-Za-z]{3,9})\\.?\\s+(\\d{1,2}),?\\s+(\\d{4})";
const LONG_DATE_RE = new RegExp(LONG_DATE);
const PERIOD_RE = new RegExp(`Statement\\s+period\\s*:?\\s*${LONG_DATE}\\s+to\\s+${LONG_DATE}`, "i");
const ROW_DATE_RE = /^(\d{2})\/(\d{2})\/(\d{4})$/;
/** A figure as the statement prints it: the rupee sign before it (a "`" in the statement's own font), "CR" after a credit. */
const FIGURE_RE = /^(?:[`₹]|Rs\.?)?\s*((?:\d{1,3}(?:,\d{2,3})*|\d+)\.\d{2})(?:\s*(CR))?$/i;
/** A card number with its middle masked, as it heads a card's lines and names the file: "4000XXXXXXXX1001". */
const CARD_NUMBER_RE = /^\d{4,6}[X*]{4,}\d{4}$/i;
const CARD_NUMBER_IN_TEXT_RE = /(?<!\d)\d{4,6}[X*]{4,}\d{4}(?!\d)/i;
/** The tax on one of the bank's charges: "IGST-CI@18%", "CGST-CI@9%". */
const TAX_RE = /^(?:[CSI]GST|GST)\b.*@\s*[\d.]+\s*%/i;
/** A charge of the bank's own, by its name. A merchant's line ends in its country ("… LUCKNOW IN"); the bank's own does not. */
const CHARGE_RE = /\b(?:fees?|charges?|interest|surcharge|mark-?up|penal(?:ty)?)\b/i;
const ENDS_IN_COUNTRY_RE = /\s[A-Z]{2}$/;
/** The note printed under the table's last line, on the "#" of its "Intl.# amount" column. */
const TABLE_END_RE = /^#?\s*International\s+Spends\b/i;
/** The points beside a line: a whole number, a comma in a long one, a sign before it. */
const POINTS_RE = /^[+-]?\s*(?:\d{1,3}(?:,\d{2,3})+|\d+)$/;
/** The block of what the card earned over the statement: its heading, and the labels its two figures stand under. */
const EARNINGS_RE = /^EARNINGS$/i;
const EARNED_RE = /^Earned$/i;
const PAID_OUT_RE = /^Earnings\s+transferr?ed\s+to\b\s*(.*)$/i;
/** The statement's note that what is earned is money in a balance, not points to redeem. */
const AS_BALANCE_RE = /Earnings\s+will\s+be\s+in\s+the\s+form\s+of\s+.*\bbalance\b/i;
/** A figure of that block: a count, with a comma in a long one, a sign, paise where it is money. */
const COUNT_RE = /^[+-]?(?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d+)?$/;

/** Whether a PDF's first page is an ICICI Bank credit card statement. */
export function isIciciCardStatementText(text: string): boolean {
  return /ICICI\s+Bank/i.test(text) && /CREDIT\s+CARD\s+STATEMENT/i.test(text) && /Total\s+Amount\s+due/i.test(text) && /Purchases\s*\/\s*Charges/i.test(text) && /Payments\s*\/\s*Credits/i.test(text);
}

/** Whether a line is one of the bank's own charges (a fee, interest, the tax on one) and not a purchase. */
export function isIciciCharge(narration: string): boolean {
  const s = narration.trim();
  return TAX_RE.test(s) || (CHARGE_RE.test(s) && !ENDS_IN_COUNTRY_RE.test(s));
}

const iso = (y: number, m: number, d: number): IsoDate => `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

function longDate(month: string, day: string, year: string): IsoDate | null {
  const m = MONTHS.indexOf(month.slice(0, 3).toLowerCase()) + 1;
  const d = Number(day);
  return m === 0 || d < 1 || d > 31 ? null : iso(Number(year), m, d);
}

/** A printed figure as an amount owed: negative with a trailing CR. */
function figureOf(printed: string): { value: Dec; credit: boolean } | null {
  const m = FIGURE_RE.exec(printed.trim());
  const value = m ? parseAmount(m[1]!) : null;
  return value === null ? null : { value, credit: Boolean(m![2]) };
}

interface Head {
  product: string;
  /** The "STATEMENT DATE", the last day of its period. */
  date: IsoDate | null;
  period: { from: IsoDate; to: IsoDate } | null;
  /** previous + purchases + cash advances − payments = total due, each as printed. */
  summary: CardSummary | null;
  /** Set when the five figures were read and do not add up. */
  unbalanced?: { previous: Dec; purchases: Dec; cash: Dec; credits: Dec; due: Dec };
}

function readSummary(lines: readonly TextLine[], head: Head): void {
  const at = lines.findIndex((l) => l.page === 1 && /Total\s+Amount\s+due/i.test(l.text) && /Previous\s+Balance/i.test(l.text) && /Payments\s*\/\s*Credits/i.test(l.text));
  if (at < 0) return;
  // the figures are the first line under the labels holding five of them (the signs = + + − are a line of their own between)
  for (const l of lines.slice(at + 1, at + 5)) {
    if (l.page !== 1) break;
    const figures = l.items.map((it) => figureOf(it.str)).filter((f): f is { value: Dec; credit: boolean } => f !== null);
    if (figures.length !== 5) continue;
    const [due, previous, purchases, cash, payments] = figures.map((f) => (f.credit ? f.value.neg() : f.value)) as [Dec, Dec, Dec, Dec, Dec];
    const debits = purchases.plus(cash);
    const credits = payments.abs();
    if (!previous.plus(debits).minus(credits).eq(due)) {
      head.unbalanced = { previous, purchases, cash, credits, due };
      return;
    }
    head.summary = { previous, closing: due, credits, debits };
    return;
  }
}

function readHead(lines: readonly TextLine[]): Head {
  const head: Head = { product: "", date: null, period: null, summary: null };
  readSummary(lines, head);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.page !== 1) break;
    const period = PERIOD_RE.exec(l.text);
    if (period && !head.period) {
      const from = longDate(period[1]!, period[2]!, period[3]!);
      const to = longDate(period[4]!, period[5]!, period[6]!);
      if (from && to && from <= to) head.period = { from, to };
    }
    // "STATEMENT DATE" with the day on the line under it (or beside it), in the same column
    const label = l.items.find((it) => /^Statement\s+Date\b/i.test(it.str.trim()));
    if (label && !head.date) {
      const near = [l, lines[i + 1], lines[i + 2]].filter((x): x is TextLine => x !== undefined && x.page === 1);
      for (const n of near) {
        const item = n.items.find((it) => Math.abs(it.x - label.x) < 60 && LONG_DATE_RE.test(it.str));
        const m = item ? LONG_DATE_RE.exec(item.str) : null;
        const day = m ? longDate(m[1]!, m[2]!, m[3]!) : null;
        if (day) {
          head.date = day;
          break;
        }
      }
    }
  }
  // the card's name, where the statement gives the way to its terms: "… Products > Credit Cards > <the card> > Quick links …"
  const crumb = /Credit\s+Cards?\s*>\s*([^>]{3,60}?)\s*>/i.exec(lines.map((l) => l.text).join(" "));
  if (crumb) head.product = crumb[1]!.replace(/\s+/g, " ").trim();
  // a statement that prints no period covers the month ending on its statement date
  if (!head.period && head.date) head.period = { from: addDays(addMonths(head.date, -1), 1), to: head.date };
  return head;
}

interface Columns {
  date: number;
  details: number;
  reward: number;
  intl: number;
  amount: number;
}

function columnsOf(l: TextLine): Columns | null {
  const at = (re: RegExp) => l.items.find((it) => re.test(it.str.trim()))?.x;
  const date = at(/^Date$/i);
  const details = at(/^Transaction\s+Details$/i);
  const reward = at(/^Reward\b/i);
  const intl = at(/^Intl\b/i);
  const amount = at(/^Amount\b/i);
  return date !== undefined && details !== undefined && reward !== undefined && intl !== undefined && amount !== undefined && date < details && details < reward && reward < intl && intl < amount ? { date, details, reward, intl, amount } : null;
}

interface Pending {
  line: CardLine;
  /** The baseline of the row, then of the last line read as part of it. */
  y: number;
}

/** How far a piece may stand left of its column's heading and still be in the column, in points. */
const LEFT = 6;
/** How far under a row (or under the line before) the rest of a long merchant is printed, at most, in points. */
const UNDER_ROW = 10;

/** The statement's lines, the cards they are under (as printed, in order), and the notes of any line it could not read. */
function readLines(pages: readonly PdfPage[]): { read: CardLine[]; cards: string[]; warnings: string[] } {
  const read: CardLine[] = [];
  const cards: string[] = [];
  const warnings: string[] = [];
  let cols: Columns | null = null;
  let open = false;
  let card = "";
  for (const page of pages) {
    // a page that prints the table's heading places its columns afresh; one that does not carries on in the same columns,
    // unless the table has ended
    const heading = pageLines(page).find((l) => columnsOf(l) !== null);
    if (heading) {
      cols = columnsOf(heading);
      open = true;
    }
    if (!cols || !open) continue;
    const c: Columns = cols;
    const top = heading ? Math.max(...heading.items.map((it) => it.y)) : -Infinity;
    // only what is printed in the table's own width, under its heading: the chart and its labels left of it are not the table's
    const table = pageLines({ ...page, items: page.items.filter((it) => it.x >= c.date - LEFT && it.y > top + 1) });
    let pending: Pending | null = null;
    const close = () => {
      if (pending) {
        pending.line.raw["Transaction Details"] = pending.line.narration;
        pending.line.fee = !pending.line.credit && isIciciCharge(pending.line.narration);
        if (!pending.line.fee) delete pending.line.fee;
        read.push(pending.line);
      }
      pending = null;
    };
    for (const l of table) {
      const items = l.items.filter((it) => it.str.trim() !== "");
      const first = items[0];
      if (!first) continue;
      if (TABLE_END_RE.test(l.text)) {
        open = false;
        break;
      }
      const inDateColumn = Math.abs(first.x - c.date) <= LEFT;
      if (inDateColumn && items.length === 1 && CARD_NUMBER_RE.test(first.str.replace(/\s+/g, ""))) {
        close();
        card = first.str.replace(/\s+/g, "");
        if (!cards.includes(card)) cards.push(card);
        continue;
      }
      const dated = inDateColumn ? ROW_DATE_RE.exec(first.str.trim()) : null;
      if (dated) {
        close();
        const rest = items.slice(1);
        if (rest.length === 0) continue; // a date on its own is not a row
        const row = readRow(first, rest, c);
        if (typeof row === "string") {
          warnings.push(`Line "${l.text}": could not read its ${row}; skipped`);
          continue;
        }
        if (card) row.raw.Card = last4Of(card) ?? card;
        pending = { line: row, y: first.y };
        continue;
      }
      // the rest of a long merchant: a line close under its row, in the details column alone
      const p: Pending | null = pending;
      if (p && items.every((it) => it.x >= c.details - LEFT && it.x < c.reward - LEFT) && first.y - p.y <= UNDER_ROW && first.y > p.y) {
        p.line.narration = `${p.line.narration} ${items.map((it) => it.str.trim()).join(" ")}`.replace(/\s+/g, " ").trim();
        p.y = first.y;
        continue;
      }
      close();
    }
    close();
  }
  return { read, cards, warnings };
}

/** One row's pieces after its date, by column; or what of it could not be read. */
function readRow(dateItem: PdfTextItem, rest: readonly PdfTextItem[], c: Columns): CardLine | string {
  const m = ROW_DATE_RE.exec(dateItem.str.trim())!;
  const day = Number(m[1]);
  const month = Number(m[2]);
  if (day < 1 || day > 31 || month < 1 || month > 12) return "date";
  const right = rest.filter((it) => it.x >= c.reward - LEFT);
  const amountItem = [...right].reverse().find((it) => figureOf(it.str) !== null);
  const figure = amountItem ? figureOf(amountItem.str) : null;
  if (!amountItem || !figure) return "amount";
  const text = (list: readonly PdfTextItem[]) =>
    list
      .map((it) => it.str.trim())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  const serial = text(rest.filter((it) => it.x < c.details - LEFT));
  const narration = text(rest.filter((it) => it.x >= c.details - LEFT && it.x < c.reward - LEFT));
  const between = right.filter((it) => it !== amountItem && it.x < amountItem.x);
  const points = between.find((it) => POINTS_RE.test(it.str.trim()) && it.x < (c.reward + c.intl) / 2);
  const foreign = text(between.filter((it) => it !== points));
  const credit = figure.credit || right.some((it) => it.x > amountItem.x && /^CR$/i.test(it.str.trim()));
  const raw: Record<string, string> = { Date: dateItem.str.trim() };
  if (serial) raw["SerNo."] = serial;
  raw["Transaction Details"] = narration;
  if (points) raw["Reward Points"] = points.str.trim();
  if (foreign) {
    raw["Intl. amount"] = foreign;
    const currency = /\b([A-Z]{3})\b/.exec(foreign);
    if (currency) raw.Currency = currency[1]!;
  }
  raw.Amount = amountItem.str.trim();
  return { date: iso(Number(m[3]), month, day), narration, amount: figure.value, credit, raw };
}

/** How far left or right of a label of the earnings block its figure, or the rest of the label, may reach, in points. */
const BESIDE = 10;
/** How far under the block's heading its labels are printed, and how far under a label its figure, at most, in points. */
const UNDER_HEADING = 40;
const UNDER_LABEL = 40;

/**
 * What the statement's "EARNINGS" block says the card earned and the bank paid out of it; nothing where the block is not
 * printed or prints no figure. A figure is the count printed under its label, in the label's own width.
 */
function readRewards(pages: readonly PdfPage[]): CardRewards[] {
  for (const page of pages) {
    const items = page.items.filter((it) => it.str.trim() !== "");
    const heading = items.find((it) => EARNINGS_RE.test(it.str.trim()));
    if (!heading) continue;
    const block = items.filter((it) => it.y > heading.y && it.y - heading.y <= UNDER_HEADING);
    const within = (label: PdfTextItem, x: number) => x >= label.x - BESIDE && x <= label.x + label.width + BESIDE;
    const figureUnder = (label: PdfTextItem | undefined): PdfTextItem | undefined =>
      label &&
      items
        .filter((it) => it.y > label.y && it.y - label.y <= UNDER_LABEL && COUNT_RE.test(it.str.trim()) && within(label, it.x + it.width / 2))
        .sort((a, b) => a.y - b.y)[0];
    const count = (it: PdfTextItem | undefined): Dec | undefined => (it ? D(it.str.trim().replace(/[,+]/g, "")) : undefined);
    const earnedLabel = block.find((it) => EARNED_RE.test(it.str.trim()));
    const paidLabel = block.find((it) => PAID_OUT_RE.test(it.str.trim()));
    const earnedFigure = figureUnder(earnedLabel);
    const paidFigure = figureUnder(paidLabel);
    if (!earnedFigure && !paidFigure) return [];
    // where the earnings go: the rest of the label's own line, and its further lines above its figure
    let programme = "";
    if (paidLabel) {
      const until = paidFigure ? paidFigure.y : paidLabel.y + UNDER_LABEL;
      const more = items.filter((it) => it.y > paidLabel.y && it.y < until - 1 && within(paidLabel, it.x) && !COUNT_RE.test(it.str.trim())).sort((a, b) => a.y - b.y || a.x - b.x);
      programme = [PAID_OUT_RE.exec(paidLabel.str.trim())![1]!, ...more.map((it) => it.str.trim())]
        .join(" ")
        .replace(/\*+$/, "")
        .replace(/\s+/g, " ")
        .trim();
    }
    const asBalance = pageLines(page).some((l) => AS_BALANCE_RE.test(l.text));
    const earned = count(earnedFigure);
    const redeemed = count(paidFigure);
    return [{ ...(programme ? { programme } : {}), unit: asBalance ? "money" : "points", ...(earned !== undefined ? { earned } : {}), ...(redeemed !== undefined ? { redeemed } : {}) }];
  }
  return [];
}

/** The card a statement is of: the number its file is named by, else the last card its lines are under (a card that replaced another is printed after it). */
function statementCard(filename: string, cards: readonly string[]): string | undefined {
  const named = CARD_NUMBER_IN_TEXT_RE.exec(filename.split(/[\\/]/).pop() ?? "");
  return last4Of(named ? named[0] : (cards[cards.length - 1] ?? ""));
}

/** The account a statement is of: the card by its number's tail, named as the statement names it. */
export function iciciHint(card: { last4?: string | undefined; product: string }): AccountHint {
  return { institution: ICICI_INSTITUTION, accountType: "credit_card", currency: "INR", ...(card.last4 ? { last4: card.last4 } : {}), ...(card.product ? { name: card.product, part: card.product } : {}) };
}

export const iciciCardStatement: BespokeParser = {
  id: "icici_card_pdf",
  label: "ICICI Bank card statement (PDF)",
  accountTypes: ["credit_card"],

  async detect(input: ParseInput): Promise<number> {
    if (!isPdfInput(input)) return 0;
    try {
      const pages = await pdfPagesFor(input);
      return isIciciCardStatementText(allLines(pages.slice(0, 1)).map((l) => l.text).join("\n")) ? 0.95 : 0;
    } catch (e) {
      // a protected PDF asks for its password; a file pdf.js cannot open is not this statement
      if (e instanceof PdfPasswordError) throw e;
      return 0;
    }
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const currency = opts.accountCurrency || "INR";
    const pages = await pdfPagesFor(input);
    const head = readHead(allLines(pages));
    const { read, cards, warnings } = readLines(pages);
    const hint = iciciHint({ last4: statementCard(input.filename, cards), product: head.product });
    const ids = identifiersOf(hint);
    const base: ParseResult = { rows: [], warnings: [], checkpoints: [], instrumentsSeen: [], accountHints: [hint], ...(Object.keys(ids).length > 0 ? { accountIdentifiers: ids } : {}), ...(head.period ? { covers: head.period } : {}) };
    // the card as this statement names it, and what it says the card earned: of the statement's own day, the last of its period
    if (head.period) {
      const rewards = readRewards(pages);
      const card: CardFacts = { date: head.period.to, ...(head.product ? { product: head.product } : {}), ...(rewards.length > 0 ? { rewards } : {}) };
      base.card = card;
    }
    if (head.unbalanced) {
      const u = head.unbalanced;
      base.warnings.push(`The statement's summary could not be read: previous ${showMoney(u.previous, currency)} plus purchases ${showMoney(u.purchases, currency)} and cash advances ${showMoney(u.cash, currency)} less payments ${showMoney(u.credits, currency)} is not its total amount due ${showMoney(u.due, currency)}`);
      return base;
    }
    if (!head.period || !head.summary) {
      base.warnings.push(`The statement's ${!head.period ? "period" : "summary of balances"} could not be read: nothing was read from it`);
      return base;
    }
    const { rows, warnings: sums } = cardRows(read, head.summary, currency, head.period.from);
    base.rows = rows;
    base.warnings.push(...warnings, ...sums);
    // what is owed on the statement's own day, the last of its period, whatever day its last line is
    base.checkpoints.push({ date: head.period.to, kind: "balance", value: head.summary.closing, currency });
    return base;
  },
};
