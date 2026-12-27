// DBS Bank (Singapore) "Consolidated Statement", the monthly PDF of a customer's deposit accounts. Two printings of one layout,
// both read by position:
//   - the first page: the bank's name or registration line, "CONSOLIDATED STATEMENT", "ACCOUNT SUMMARY | As at 30 Jun 2024"
//     (later "Account Summary as at 30 Nov 2025"): the day the statement is made up to, the last of its month;
//   - from the second page, per account: the account's name beside "Account No. 000-00000-0", then a table headed
//     "Date | Description | Withdrawal | Deposit | Balance" (later "Withdrawal (-) | Deposit (+)"), a line "CURRENCY: SINGAPORE
//     DOLLAR", "Balance Brought Forward" and the entries. An entry starts on a line with its day in the Date column ("12 Nov",
//     no year; later "12/11/2025"), what kind of entry it is, its amount under Withdrawal or under Deposit (figures are set
//     against the right edge of their column) and, on the last entry of a day, the balance. The lines under it with no day
//     are its own detail (who was paid, a reference, a card number, "Value Date : …"): they are its narration;
//   - a page break inside the table prints "Balance Carried Forward" at the foot and, on the next page, the account line, the
//     heading, the currency line and "Balance Brought Forward" again. The table ends with "Total | withdrawals | deposits" and
//     a last "Balance Carried Forward" (later one line, "Total Balance Carried Forward in SGD: | withdrawals | deposits |
//     balance"): the last carried-forward figure is the closing balance, the first brought-forward one the opening balance;
//   - a month in which nothing happened prints the balance brought forward, a line with the statement's day and the balance,
//     and the carried-forward line: a statement of its month with a closing balance and no rows.
//
// Rules:
//   - An account is kept in one currency, so each currency of each account in the statement is a part of its own (AccountHint),
//     read in the currency its "CURRENCY:" line names; nothing is added across currencies. A part whose currency is not printed
//     or not known is not read, and the statement says so.
//   - A day printed without a year is the latest such day on or before the statement's day: a January statement's "31 Dec" is
//     the December before it.
//   - The statement closes on its day whatever is posted after: an entry dated before the statement's month (posted too late
//     for the month before) is booked on the first day of the statement's month, its own day kept in raw["Transaction date"],
//     so every statement's closing balance stands on its own day (the rule of card statements).
//   - A card entry's detail prints the card's whole number: the row keeps its last four digits only ("xxxx-xxxx-xxxx-1234"),
//     in the narration and in what is kept of the line as printed, so no card number is stored.
//   - Rows are typed as a bank's are (BANK_TYPE_RULES: "Interest Earned" is INTEREST, a charge a FEE, else WITHDRAWAL or
//     DEPOSIT). Every row carries the balance after it, running on from the balance brought forward.
//   - It must add up: each printed balance, each "Balance Brought Forward" after a page break, the totals and the closing
//     balance are reached by the lines read, or the reader says a line was missed or misread and the folder import leaves the
//     file for import by hand.

import type { IsoDate } from "@/core/model/dates";
import { ZERO, type Dec } from "@/core/model/decimal";
import { money as showMoney } from "@/strings/format";
import { identifiersOf, last4Of } from "../accountHints";
import { allLines, isPdfInput, pdfPagesFor, type TextLine } from "../bespoke/helpers";
import type { AccountHint, BespokeParser, ParsedCheckpoint, ParseInput, ParseOptions, ParseResult } from "../bespoke/types";
import { applyMapping, type ColumnMapping } from "../generic/mapping";
import { parseAmount } from "../generic/parse";
import { PdfPasswordError, type PdfTextItem } from "../pdf/extract";
import { BANK_TYPE_RULES } from "../presets/builtin";
import type { CanonicalRow, Grid } from "../types";

/** The institution as the app's guide names it ("DBS · SGD savings"). */
export const DBS_INSTITUTION = "DBS";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const AS_AT_RE = /\bas\s+at\s+(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})\b/i;
/** "Account No. 000-00000-0" beside the account's name, above its table: never the summary's column heading "Account No." or "Account Number". */
const ACCOUNT_NO_RE = /^Account\s+No\b\.?\s*:?\s*(\S.*)?$/i;
const CURRENCY_RE = /^CURRENCY\s*:\s*(.*)$/i;
const BROUGHT_RE = /\bBalance\s+Brought\s+Forward\b/i;
const CARRIED_RE = /\bBalance\s+Carried\s+Forward\b/i;
const TOTAL_RE = /^Total\b/i;
/** A figure as the statement prints it, a balance sometimes with its currency in front ("SGD 120.50"). */
const FIGURE_RE = /^(?:[A-Z]{3}\s+)?(-?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})$/;
/** A card's number as an entry's detail prints it, in groups of four: all but its last group is not kept. */
const CARD_NUMBER_RE = /(?<!\d)\d{4}([- ])\d{4}\1\d{4}\1(\d{3,4})(?!\d)/g;
export const withoutCardNumber = (text: string): string => text.replace(CARD_NUMBER_RE, (_all, sep: string, last: string) => ["xxxx", "xxxx", "xxxx", last].join(sep));
/** How far from a column's left edge a piece of text may start and still be in it. */
const COLUMN_SLACK = 3;

/**
 * The currencies a DBS multi-currency account can hold, by the words their English names are told apart by; a three-letter
 * code printed in place of a name is taken as it is.
 */
const CURRENCY_NAMES: readonly [RegExp, string][] = [
  [/SINGAPORE\s+DOLLAR/i, "SGD"],
  [/(?:UNITED\s+STATES|\bU\.?S\.?A?\.?)\s*DOLLAR/i, "USD"],
  [/AUSTRALIAN\s+DOLLAR/i, "AUD"],
  [/CANADIAN\s+DOLLAR/i, "CAD"],
  [/HONG\s*KONG\s+DOLLAR/i, "HKD"],
  [/NEW\s+ZEALAND\s+DOLLAR/i, "NZD"],
  [/\bEURO\b/i, "EUR"],
  [/STERLING|\bPOUND\b/i, "GBP"],
  [/\bYEN\b/i, "JPY"],
  [/SWISS\s+FRANC/i, "CHF"],
  [/RENMINBI|\bYUAN\b/i, "CNY"],
  [/NORWEGIAN\s+KRON/i, "NOK"],
  [/SWEDISH\s+KRON/i, "SEK"],
  [/\bBAHT\b/i, "THB"],
];

/** The currency a "CURRENCY:" line names, or null when it is not one this reader knows. */
export function dbsCurrency(printed: string): string | null {
  const text = printed.replace(/\s+/g, " ").trim();
  if (/^[A-Z]{3}$/.test(text)) return text;
  return CURRENCY_NAMES.find(([re]) => re.test(text))?.[1] ?? null;
}

const iso = (y: number, m: number, d: number): IsoDate | null => {
  if (m < 1 || m > 12 || d < 1) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date.toISOString().slice(0, 10) : null;
};

/** The day the statement is made up to: "As at 30 Jun 2024". */
export function dbsStatementDay(lines: readonly string[]): IsoDate | null {
  for (const l of lines) {
    const m = AS_AT_RE.exec(l);
    if (!m) continue;
    const day = iso(Number(m[3]), MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1, Number(m[1]));
    if (day) return day;
  }
  return null;
}

/**
 * An entry's day as printed, "12/11/2025" or "12 Nov": without a year it is the latest such day on or before the statement's
 * day (within the four years a 29 February can be away). Null when the text is not a day.
 */
export function dbsEntryDay(printed: string, statementDay: IsoDate): IsoDate | null {
  const text = printed.replace(/\s+/g, " ").trim();
  const full = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (full) return iso(Number(full[3]), Number(full[2]), Number(full[1]));
  const short = /^(\d{1,2}) ([A-Za-z]{3,9})$/.exec(text);
  if (!short) return null;
  const month = MONTHS.indexOf(short[2]!.slice(0, 3).toLowerCase()) + 1;
  if (month === 0) return null;
  const year = Number(statementDay.slice(0, 4));
  for (let back = 0; back <= 4; back++) {
    const day = iso(year - back, month, Number(short[1]));
    if (day && day <= statementDay) return day;
  }
  return null;
}

/** Whether a PDF's text is this statement: the bank, its title and summary on the first page, and the table's heading. */
export function isDbsConsolidatedText(firstPage: string, everyPage: string): boolean {
  return (
    /\bDBS\s+Bank\b|\bDBS\s+Co\.?\s*Reg|\bPOSB\b/i.test(firstPage) &&
    /\bCONSOLIDATED\s+STATEMENT\b/i.test(firstPage) &&
    /\bACCOUNT\s+SUMMARY\b/i.test(firstPage) &&
    AS_AT_RE.test(firstPage) &&
    /\bDate\s+Description\s+Withdrawal\b.*\bDeposit\b.*\bBalance\b/i.test(everyPage)
  );
}

// -- The table ----------------------------------------------------------------------------------------------------------------

/** The table's columns: where the description starts, where the figures start, and the right edge of each figure column. */
interface Columns {
  description: number;
  figures: number;
  withdrawal: number;
  deposit: number;
  balance: number;
}

type Side = "withdrawal" | "deposit" | "balance";

const rightOf = (it: PdfTextItem) => it.x + it.width;

function columnsOf(l: TextLine): Columns | null {
  const at = (re: RegExp) => l.items.find((it) => re.test(it.str.trim()));
  const date = at(/^Date$/i);
  const description = at(/^Description$/i);
  const withdrawal = at(/^Withdrawal\b/i);
  const deposit = at(/^Deposit\b/i);
  const balance = at(/^Balance$/i);
  if (!date || !description || !withdrawal || !deposit || !balance) return null;
  return { description: description.x, figures: withdrawal.x, withdrawal: rightOf(withdrawal), deposit: rightOf(deposit), balance: rightOf(balance) };
}

interface Figure {
  side: Side;
  value: Dec;
  printed: string;
}

/** The figures a line prints under the table's figure columns, each in the column whose right edge its own is nearest. */
function figuresOf(l: TextLine, cols: Columns): { figures: Figure[]; items: Set<PdfTextItem> } {
  const figures: Figure[] = [];
  const items = new Set<PdfTextItem>();
  const edges: [Side, number][] = [["withdrawal", cols.withdrawal], ["deposit", cols.deposit], ["balance", cols.balance]];
  for (const it of l.items) {
    const m = rightOf(it) >= cols.figures ? FIGURE_RE.exec(it.str.trim()) : null;
    const value = m ? parseAmount(m[1]!) : null;
    if (!m || value === null) continue;
    const side = [...edges].sort((a, b) => Math.abs(a[1] - rightOf(it)) - Math.abs(b[1] - rightOf(it)))[0]![0];
    figures.push({ side, value, printed: m[1]! });
    items.add(it);
  }
  return { figures, items };
}

interface Entry {
  /** Its day as printed. */
  printed: string;
  date: IsoDate;
  /** What kind of entry it is, then its detail lines. */
  text: string[];
  amount: Figure;
  balance?: Figure;
}

type Event =
  | { kind: "brought"; value: Dec }
  | { kind: "carried"; value: Dec }
  | { kind: "entry"; entry: Entry }
  /** A line with a day and a balance and nothing else: the balance on that day. */
  | { kind: "balance"; value: Dec; date: IsoDate };

/** One currency of one account, as the statement prints it. */
export interface DbsSection {
  /** The account's name as printed ("DBS Savings Account") and its number. */
  account: string;
  number: string;
  /** The "CURRENCY:" line's words, and the currency they name; null when none is printed or it is not known. */
  currencyName: string;
  currency: string | null;
  events: Event[];
  /** The totals of the withdrawals and the deposits, where the statement prints them. */
  withdrawals?: Dec;
  deposits?: Dec;
  /** Lines of the part that could not be read. */
  warnings: string[];
}

function textOf(items: readonly PdfTextItem[]): string {
  return items
    .map((it) => it.str.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ");
}

/** Every account and currency the statement's tables print, with their lines in the order printed. */
export function readDbsSections(lines: readonly TextLine[], statementDay: IsoDate): DbsSection[] {
  const sections: DbsSection[] = [];
  let account = { name: "", number: "" };
  let cols: Columns | null = null;
  let page = -1;
  // a table is read from its heading to the foot of its page; lines are a part's from its currency line (or, with none
  // printed, from its balance brought forward) to its "Balance Carried Forward"
  let inTable = false;
  let section: DbsSection | null = null;
  let open: Entry | null = null;
  const sectionFor = (currencyName: string): DbsSection => {
    let s = sections.find((x) => x.number === account.number && x.account === account.name && x.currencyName === currencyName);
    if (!s) {
      s = { account: account.name, number: account.number, currencyName, currency: currencyName ? dbsCurrency(currencyName) : null, events: [], warnings: [] };
      sections.push(s);
    }
    return s;
  };
  for (const l of lines) {
    if (l.page !== page) {
      page = l.page;
      inTable = false;
      section = null;
      open = null;
    }
    const numbered = l.items.find((it) => ACCOUNT_NO_RE.test(it.str.trim()));
    // the number is printed with its label, or as the next piece of the line
    const number = numbered ? (ACCOUNT_NO_RE.exec(numbered.str.trim())![1] ?? textOf(l.items.filter((it) => it.x > numbered.x))).trim() : "";
    if (numbered && /\d/.test(number)) {
      account = { name: textOf(l.items.filter((it) => it.x < numbered.x)), number };
      inTable = false;
      section = null;
      open = null;
      continue;
    }
    const heading = columnsOf(l);
    if (heading) {
      cols = heading;
      inTable = true;
      section = null;
      open = null;
      continue;
    }
    if (!inTable || !cols) continue;
    const currency = CURRENCY_RE.exec(l.text);
    if (currency) {
      section = sectionFor(currency[1]!.replace(/\s+/g, " ").trim());
      open = null;
      continue;
    }
    const { figures, items: figureItems } = figuresOf(l, cols);
    const rest = l.items.filter((it) => !figureItems.has(it));
    const lead = textOf(rest.filter((it) => it.x < cols!.description - COLUMN_SLACK));
    const bodyItems = rest.filter((it) => it.x >= cols!.description - COLUMN_SLACK);
    const body = textOf(bodyItems);
    const balance = figures.find((f) => f.side === "balance");
    const moved = figures.filter((f) => f.side !== "balance" && !f.value.isZero());
    if (BROUGHT_RE.test(body)) {
      // a table with no currency line is a part all the same: its lines are read, and the statement is told it names no currency
      section ??= sectionFor("");
      open = null;
      if (balance) section.events.push({ kind: "brought", value: balance.value });
      else section.warnings.push(`Line "${l.text}": could not read the balance brought forward`);
      continue;
    }
    if (!section) continue;
    if (CARRIED_RE.test(body)) {
      open = null;
      if (balance) section.events.push({ kind: "carried", value: balance.value });
      else section.warnings.push(`Line "${l.text}": could not read the balance carried forward`);
      // the one line that carries the totals too ("Total Balance Carried Forward in SGD:")
      if (TOTAL_RE.test(body)) totalsOf(section, figures);
      section = null;
      continue;
    }
    if (TOTAL_RE.test(body) && lead === "" && figures.length > 0) {
      open = null;
      totalsOf(section, figures);
      continue;
    }
    if (lead !== "") {
      const date = dbsEntryDay(lead, statementDay);
      open = null;
      if (!date) {
        if (moved.length > 0) section.warnings.push(`Line "${l.text}": could not read its date; skipped`);
        continue;
      }
      if (moved.length === 0 && body === "" && balance) {
        section.events.push({ kind: "balance", value: balance.value, date });
        continue;
      }
      if (moved.length !== 1) {
        section.warnings.push(`Line "${l.text}": could not read its amount (${moved.length === 0 ? "none is printed under Withdrawal or Deposit" : "one is printed under each of Withdrawal and Deposit"}); skipped`);
        continue;
      }
      open = { printed: lead, date, text: body ? [body] : [], amount: moved[0]!, ...(balance ? { balance } : {}) };
      section.events.push({ kind: "entry", entry: open });
      continue;
    }
    if (figures.length > 0) {
      section.warnings.push(`Line "${l.text}": could not tell which entry its figures belong to; skipped`);
      continue;
    }
    // an entry's own detail: a line with no day, starting where the descriptions start
    if (open && bodyItems.length > 0 && Math.abs(bodyItems[0]!.x - cols.description) <= COLUMN_SLACK) open.text.push(body);
  }
  return sections;
}

function totalsOf(section: DbsSection, figures: readonly Figure[]): void {
  const withdrawals = figures.find((f) => f.side === "withdrawal");
  const deposits = figures.find((f) => f.side === "deposit");
  if (withdrawals) section.withdrawals = withdrawals.value;
  if (deposits) section.deposits = deposits.value;
}

// -- A part's rows ------------------------------------------------------------------------------------------------------------

const HEADERS = ["Date", "Description", "Withdrawal", "Deposit", "Balance", "Transaction date"];

export interface DbsPart {
  section: DbsSection;
  opening: Dec | null;
  closing: Dec | null;
  rows: CanonicalRow[];
  warnings: string[];
}

/**
 * A part's rows in the order printed, each with the balance after it, and what does not add up. `from` is the first day of the
 * statement's month: an entry dated before it is booked on it.
 */
export function dbsPartRows(section: DbsSection, currency: string, from: IsoDate): DbsPart {
  const warnings = [...section.warnings];
  const entries = section.events.filter((e): e is Extract<Event, { kind: "entry" }> => e.kind === "entry").map((e) => e.entry);
  const signed = (e: Entry) => (e.amount.side === "deposit" ? e.amount.value : e.amount.value.neg());
  const net = entries.reduce((a, e) => a.plus(signed(e)), ZERO);
  const carried = section.events.filter((e): e is Extract<Event, { kind: "carried" }> => e.kind === "carried");
  const closing = carried.length > 0 ? carried[carried.length - 1]!.value : null;
  // the balance before the first line: the first "Balance Brought Forward" when it comes before any entry, else what the
  // closing balance and the lines read leave
  const firstBrought = section.events.findIndex((e) => e.kind === "brought");
  const firstEntry = section.events.findIndex((e) => e.kind === "entry");
  const printedOpening = firstBrought >= 0 && (firstEntry < 0 || firstBrought < firstEntry) ? (section.events[firstBrought] as Extract<Event, { kind: "brought" }>).value : null;
  const opening = printedOpening ?? (closing ? closing.minus(net) : null);
  const show = (d: Dec) => showMoney(d, currency);
  if (closing === null || opening === null) {
    warnings.push("The statement's balance carried forward could not be read: nothing was read from this account");
    return { section, opening, closing, rows: [], warnings };
  }

  // every figure the statement prints is reached by the lines read, in the order printed
  let running = opening;
  let seenOpening = false;
  for (const e of section.events) {
    if (e.kind === "brought") {
      if (seenOpening && !e.value.eq(running)) warnings.push(`A balance brought forward is ${show(e.value)}, the lines read before it give ${show(running)}: a line was missed or misread`);
      seenOpening = true;
      running = e.value;
    } else if (e.kind === "carried") {
      if (!e.value.eq(running)) warnings.push(`${e === carried[carried.length - 1] ? "The statement's closing balance" : "A balance carried forward"} is ${show(e.value)}, the balance brought forward and the lines read give ${show(running)}: a line was missed or misread`);
      running = e.value;
    } else if (e.kind === "balance") {
      if (!e.value.eq(running)) warnings.push(`The balance printed for ${e.date} is ${show(e.value)}, the lines read give ${show(running)}: a line was missed or misread`);
      running = e.value;
    } else {
      running = running.plus(signed(e.entry));
      if (e.entry.balance && !e.entry.balance.value.eq(running)) {
        warnings.push(`The balance printed after a line dated ${e.entry.date} is ${show(e.entry.balance.value)}, the lines read give ${show(running)}: a line was missed or misread`);
        running = e.entry.balance.value;
      }
    }
  }
  const sum = (side: Side) => entries.reduce((a, e) => (e.amount.side === side ? a.plus(e.amount.value) : a), ZERO);
  if (section.withdrawals !== undefined && !section.withdrawals.eq(sum("withdrawal"))) warnings.push(`The statement's withdrawals come to ${show(section.withdrawals)}, the withdrawal lines read add up to ${show(sum("withdrawal"))}: a line was missed or misread`);
  if (section.deposits !== undefined && !section.deposits.eq(sum("deposit"))) warnings.push(`The statement's deposits come to ${show(section.deposits)}, the deposit lines read add up to ${show(sum("deposit"))}: a line was missed or misread`);

  // an entry posted too late for the month before is booked on this statement's first day; lines keep the order printed
  // within a day
  const placed = entries.map((e, i) => ({ e, i, date: e.date < from ? from : e.date }));
  placed.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.i - b.i));
  const grid: Grid = {
    headers: HEADERS,
    headerRow: 0,
    rows: placed.map(({ e, date }) => [date, withoutCardNumber(e.text.join(" ").replace(/\s+/g, " ").trim()), e.amount.side === "withdrawal" ? e.amount.printed : "", e.amount.side === "deposit" ? e.amount.printed : "", e.balance?.printed ?? "", date === e.date ? "" : e.date]),
  };
  const mapping: ColumnMapping = { version: 1, headerRow: 0, date: "Date", dateFormat: "YYYY-MM-DD", amount: { mode: "debit_credit", debit: "Withdrawal", credit: "Deposit" }, narration: "Description", currency, typeRules: BANK_TYPE_RULES };
  const mapped = applyMapping(grid, mapping, { accountType: "bank" });
  for (const err of mapped.errors) warnings.push(`A line dated ${placed[err.rowIndex]?.e.date ?? "?"} could not be read (${err.message}); skipped`);
  let after = opening;
  const balances = placed.map(({ e }) => (after = after.plus(signed(e))));
  const rows = mapped.rows.map((r): CanonicalRow => {
    const at = placed[r.rowIndex]!;
    const raw: Record<string, string> = { ...r.raw, Date: at.e.printed };
    if (raw["Transaction date"] === "") delete raw["Transaction date"];
    return { ...r, balance: balances[r.rowIndex]!, raw };
  });
  return { section, opening, closing, rows, warnings };
}

// -- Accounts -----------------------------------------------------------------------------------------------------------------

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** A part's name for the account it goes into: the account's name as printed, without the bank's own name in front. */
function labelsOf(sections: readonly DbsSection[]): Map<DbsSection, string> {
  const base = (s: DbsSection) => s.account.replace(/^(?:DBS|POSB)\s+(?=\S)/i, "").trim() || "Account";
  const out = new Map<DbsSection, string>();
  for (const s of sections) {
    // two accounts of one name in one currency are told apart by their numbers
    const twin = sections.some((o) => o !== s && o.currency === s.currency && o.number !== s.number && sameText(base(o), base(s)));
    out.set(s, twin ? `${base(s)} ${last4Of(s.number) ?? s.number}`.trim() : base(s));
  }
  return out;
}

/** The account a part belongs to: the bank, the part's currency, the account number's last four digits, the account's name. */
export function dbsHint(section: DbsSection, label: string): AccountHint | null {
  if (!section.currency) return null;
  const last4 = last4Of(section.number);
  return { institution: DBS_INSTITUTION, accountType: "bank", currency: section.currency, part: `${label} ${section.currency}`, name: label, ...(last4 ? { last4 } : {}) };
}

/** The parts read for this call: the one named, the account's own, or (the folder's first reading, with no account) all of them. */
function partsFor(sections: readonly DbsSection[], labels: ReadonlyMap<DbsSection, string>, opts: ParseOptions, notes: string[]): DbsSection[] {
  const known = sections.filter((s) => s.currency !== null);
  if (opts.part !== undefined) return known.filter((s) => dbsHint(s, labels.get(s)!)?.part === opts.part);
  if (!opts.account) return known;
  const fit = known.filter((s) => s.currency === opts.accountCurrency);
  if (fit.length === 0 && known.length > 0) notes.push(`Nothing in this statement is in ${opts.accountCurrency}: it is in ${[...new Set(known.map((s) => s.currency))].join(", ")}`);
  if (fit.length <= 1) return fit;
  const named = fit.filter((s) => sameText(labels.get(s)!, opts.account!.name));
  if (named.length === 1) return named;
  notes.push(`This statement covers ${fit.length} accounts in ${opts.accountCurrency} (${fit.map((s) => labels.get(s)).join(", ")}) and the reader could not tell which is ${opts.account.institution} · ${opts.account.name}: nothing was read from it`);
  return [];
}

export const dbsConsolidated: BespokeParser = {
  id: "dbs_consolidated_pdf",
  label: "DBS Bank (Singapore) consolidated statement (PDF)",
  accountTypes: ["bank"],

  async detect(input: ParseInput): Promise<number> {
    if (!isPdfInput(input)) return 0;
    try {
      const pages = await pdfPagesFor(input);
      const text = (from: number, to?: number) =>
        allLines(pages.slice(from, to))
          .map((l) => l.text)
          .join("\n");
      return isDbsConsolidatedText(text(0, 1), text(0)) ? 0.95 : 0;
    } catch (e) {
      // a protected PDF asks for its password; a file pdf.js cannot open is not this statement
      if (e instanceof PdfPasswordError) throw e;
      return 0;
    }
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const lines = allLines(await pdfPagesFor(input));
    const base: ParseResult = { rows: [], warnings: [], checkpoints: [], instrumentsSeen: [] };
    const day = dbsStatementDay(lines.map((l) => l.text));
    if (!day) {
      base.warnings.push("The statement's date could not be read: nothing was read from it");
      return base;
    }
    const from = `${day.slice(0, 8)}01`;
    base.covers = { from, to: day };
    const sections = readDbsSections(lines, day);
    if (sections.length === 0) {
      base.warnings.push("The statement's account table could not be read: nothing was read from it");
      return base;
    }
    const labels = labelsOf(sections);
    base.accountHints = sections.map((s) => dbsHint(s, labels.get(s)!)).filter((h): h is AccountHint => h !== null);
    for (const s of sections) {
      if (s.currency !== null) continue;
      const which = s.account || "an account";
      base.warnings.push(s.currencyName ? `The currency "${s.currencyName}" of ${which} was not recognised: its lines were not read` : `The statement prints no currency for ${which}: its lines were not read`);
    }
    const mine = partsFor(sections, labels, opts, base.warnings);
    const checkpoints: ParsedCheckpoint[] = [];
    for (const s of mine) {
      const part = dbsPartRows(s, s.currency!, from);
      const prefix = sections.length > 1 ? `${labels.get(s)} ${s.currency}: ` : "";
      base.warnings.push(...part.warnings.map((w) => `${prefix}${w}`));
      const at = base.rows.length;
      base.rows.push(...part.rows.map((r) => ({ ...r, rowIndex: at + r.rowIndex })));
      // the balance on the statement's own day, whatever day its last line is
      if (part.closing) checkpoints.push({ date: day, kind: "balance", value: part.closing, currency: s.currency! });
    }
    base.checkpoints = checkpoints;
    if (mine.length === 1) {
      const hint = dbsHint(mine[0]!, labels.get(mine[0]!)!);
      const ids = hint ? identifiersOf(hint) : {};
      if (Object.keys(ids).length > 0) base.accountIdentifiers = ids;
    }
    return base;
  },
};
