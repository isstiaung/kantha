// Your own record, in the app's CSV template: for any account and any asset, what no export can be had for
// (trades from before a broker's reports start, an account that gives no statement). It lives in the statements folder and is read like
// any statement file: detected by its header, imported by the folder, replayed by Start over and Rebuild; a changed file is a
// new version of it: the latest version (its day on disk, then its fingerprint) replaces the earlier ones whole
// (statementImport `templateVersion`).
//
//   date,account,type,asset,quantity,price,amount,currency,fee,fee_in,note,time,reference
//
// Header case-insensitive, columns in any order, other columns ignored; fee, fee_in, note, time and reference may be left out. A row whose
// date starts with "#" is a comment, a blank row nothing.
//   date      YYYY-MM-DD, or DD/MM/YYYY (DD-MM-YYYY)
//   account   "Institution · Name" (or "Institution | Name"), or the institution alone. Several accounts in one file are fine: each
//             is its own part (AccountHint.part = the label as written), placed by folder.ts (placeTemplateHint)
//   type      buy, sell, deposit, withdraw, fee, income (interest, dividend, reward), transfer_in, transfer_out
//   asset     a symbol (INFY, AAPL), or empty / a money code (INR, USD) for money
//   quantity, price, amount   a buy or sell needs the quantity and the price or the amount; the other is worked out
//   currency  the trade's money (default the account's): INR, USD. A code that is no money's is not guessed at: the row is not booked
//   fee, fee_in   a fee, and what it was taken in: money (default the trade's), or the asset itself (a charge met by cancelling units)
//   note      kept with the row (its narration)
//   time      HH:MM or HH:MM:SS, the time in India: orders a day's rows (a purchase before the sale of what it bought) and
//             is kept as the row's instant (tradeAt, UTC)
//   reference the transaction's own (an order number, a UPI reference, a demat transfer's), kept with the row
//             (model/reference.ts): a row repeating another of the same account with the same reference, type, asset and quantity
//             is read once (the import says which), and a row another file lists with the same one is held once (hash.ts
//             `identity`); units moved out of one account and into another with the same reference pair as one move
//             (positions.ts), money moved so is one transfer (match.ts)
//
// What it books, by the reader kit's conventions (importers/readerKit.ts) and the ledger's sign rules (enums.ts), so the same trade
// reads the same from this file as from the institution's own report:
//   - buy / sell: BUY / SELL of the asset in the currency; a fee in the currency is the row's fees, any other a FEE
//     row of its own
//   - deposit / withdraw: money (no asset, or a money code) is a cash DEPOSIT / WITHDRAWAL, paired with the bank's row on
//     Transfers like any statement's; a holding moves in kind, at the amount when one is given, else at no cost
//   - transfer_in / transfer_out: units moved in kind from / to another account (the engine carries its lots)
//   - fee: cash FEE, or an in-kind FEE of a holding; income: units (a share a broker gives for joining) are a REWARD, at the amount's
//     cost if given; money is INTEREST, or a DIVIDEND of the asset it names
// A row that lacks what it needs (a buy with no price or amount, an unreadable date or number, a type outside the list) is not
// booked and does not hold the other rows back: the import says which row and what to fill, the import records the list
// (`params.toFill`) and To settle shows it until a later version of the file has it filled. Nothing here is a statement: no
// opening balance, no running balance, no closing check; what it covers is its rows' first and last days (`span`).

import { Decimal, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { AccountType } from "@/core/model/enums";
import { t } from "@/strings";
import type { CanonicalRow } from "@/core/importers/types";
import { parseAmount } from "@/core/importers/generic/parse";
import { sheetCells } from "@/core/importers/generic/parseFile";
import { isPdf } from "@/core/importers/loadGrid";
import type { AccountHint, BespokeParser, InstrumentSeen, ParseInput, ParseOptions, ParseResult } from "../bespoke/types";
import { IST_OFFSET_MINUTES, MONEY_CODES, cashRow, derivedPrice, inKindFeeRow, inKindRow, sortRows, tradeRow, type RowBase } from "../readerKit";
import { TEMPLATE_SOURCE_ID, momentOf, timeCell, withReference } from "../interop/shared";

export const TEMPLATE_SOURCE = TEMPLATE_SOURCE_ID;

/** The template's columns, in the order the downloaded template has them. */
export const TEMPLATE_COLUMNS = ["date", "account", "type", "asset", "quantity", "price", "amount", "currency", "fee", "fee_in", "note", "time", "reference"] as const;
const REQUIRED = ["date", "account", "type", "asset", "quantity", "price", "amount", "currency"] as const;
type Column = (typeof TEMPLATE_COLUMNS)[number];
/** What a row's currency and fee can be in besides the codes of money: an add-on's. */
export const TEMPLATE_CURRENCIES: ReadonlySet<string> = new Set();
/** The header each column has in the downloaded template; a file may use the column's own name too. */
export const COLUMN_HEADERS: Readonly<Record<Column, string>> = Object.fromEntries(TEMPLATE_COLUMNS.map((c) => [c, c])) as Record<Column, string>;

/** The blank template the Import page saves: the header and example rows, commented out (a date starting "#" is skipped). */
export function templateCsv(): string {
  return [
    TEMPLATE_COLUMNS.map((c) => COLUMN_HEADERS[c]).join(","),
    `# Example rows: copy the shape, then delete these lines. Dates YYYY-MM-DD; account as Institution · Name; time (HH:MM, India) and ${COLUMN_HEADERS.reference} may be left empty.`,
    t("imports.template.exampleRows"),
    "",
  ].join("\n");
}

const norm = (s: string) => s.trim().toLowerCase().replace(/[\s-]+/g, "_");

/** Where each column is, from the first row that names every required one; null when no row does. */
function headerOf(cells: readonly string[][]): { at: number; col: Partial<Record<Column, number>> } | null {
  for (let i = 0; i < Math.min(cells.length, 20); i++) {
    const names = cells[i]!.map(norm);
    if (!REQUIRED.every((c) => names.includes(c))) continue;
    const col: Partial<Record<Column, number>> = {};
    for (const c of TEMPLATE_COLUMNS) {
      const j = names.findIndex((name) => name === COLUMN_HEADERS[c] || name === c);
      if (j >= 0) col[c] = j;
    }
    return { at: i, col };
  }
  return null;
}

function cellsOf(input: ParseInput): string[][] {
  if (isPdf(input.bytes, input.filename)) return [];
  try {
    return sheetCells(input.bytes, input.filename).cells;
  } catch {
    return [];
  }
}

/** An account label, as the file writes it and as matching reads it. */
export interface TemplateAccount {
  /** As written (trimmed, spaces collapsed): the part's key. */
  label: string;
  institution: string;
  name?: string;
}

export function parseAccountLabel(text: string): TemplateAccount | null {
  const label = text.replace(/\s+/g, " ").trim();
  if (!label) return null;
  const m = label.match(/^(.+?)\s*[·|]\s*(.+)$/);
  return m ? { label, institution: m[1]!.trim(), name: m[2]!.trim() } : { label, institution: label };
}

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Whether a label names this account: its institution and name, or its institution alone. */
export function labelNames(l: TemplateAccount, a: { institution: string; name: string }): boolean {
  return sameText(l.institution, a.institution) && (l.name === undefined || sameText(l.name, a.name));
}

function dateOf(s: string): IsoDate | null {
  const t = s.trim();
  let y: number, m: number, d: number;
  let x = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/);
  if (x) [y, m, d] = [+x[1]!, +x[2]!, +x[3]!];
  else if ((x = t.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/))) [d, m, y] = [+x[1]!, +x[2]!, +x[3]!];
  // a spreadsheet app saving the file shortens the year (Numbers, Excel in an Indian locale): 27/06/21 is 2021, 01/01/70 is 1970
  else if ((x = t.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2})$/))) [d, m, y] = [+x[1]!, +x[2]!, +x[3]! + (+x[3]! < 70 ? 2000 : 1900)];
  else return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** A number cell: null when blank, "bad" when it is not a number; a magnitude otherwise. */
function numOf(s: string): Dec | null | "bad" {
  const t = s.trim();
  if (t === "") return null;
  const plain = t.replace(/,/g, "");
  if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(plain)) return new Decimal(plain).abs();
  const v = parseAmount(t);
  return v === null ? "bad" : v.abs();
}

export type Kind = "buy" | "sell" | "deposit" | "withdraw" | "fee" | "income" | "interest" | "dividend" | "reward" | "transfer_in" | "transfer_out";
/** The words the type column can have, and what each means. */
export const TEMPLATE_WORDS: Readonly<Record<string, Kind>> = {
  buy: "buy",
  sell: "sell",
  deposit: "deposit",
  withdraw: "withdraw",
  withdrawal: "withdraw",
  fee: "fee",
  income: "income",
  interest: "interest",
  dividend: "dividend",
  reward: "reward",
  transfer_in: "transfer_in",
  transfer_out: "transfer_out",
};

/** One line of the file, as read. */
export interface TemplateLine {
  /** Line number in the file (the header is line 1 in a template as downloaded). */
  line: number;
  account: TemplateAccount | null;
  cells: Record<Column, string>;
  raw: Record<string, string>;
}

/** Money, not a holding: no asset, or a money code (INR, USD). */
const isMoney = (asset: string) => asset === "" || MONEY_CODES.has(asset);

/** What a new account of these lines is made as (nothing is asked): the first answer stands, and an add-on can answer before the app does. The folder prefers the type of a known institution. */
export const ACCOUNT_GUESSES: readonly ((lines: readonly TemplateLine[]) => AccountType | null)[] = [() => "broker"];
const guessType = (lines: readonly TemplateLine[]): AccountType => ACCOUNT_GUESSES.map((guess) => guess(lines)).find((type) => type !== null) ?? "broker";

interface Ctx {
  rows: CanonicalRow[];
  toFill: string[];
  accountCurrency: string;
  seen: Map<string, InstrumentSeen>;
}

function what(l: TemplateLine): string {
  const c = l.cells;
  return [c.date, c.type, c.quantity, c.asset].map((x) => x.trim()).filter(Boolean).join(" ");
}

/** Read one line into rows; a message of what to fill when it lacks something. */
function readLine(l: TemplateLine, c: Ctx): string | null {
  const cells = l.cells;
  const at = `row ${l.line} (${what(l)})`;
  const date = dateOf(cells.date);
  if (!date) return `${at}: the date "${cells.date.trim()}" is not YYYY-MM-DD or DD/MM/YYYY: write the date`;
  const word = norm(cells.type);
  const kind = Object.hasOwn(TEMPLATE_WORDS, word) ? TEMPLATE_WORDS[word] : undefined;
  if (!kind) return `${at}: the type "${cells.type.trim()}" is not one of ${t("imports.template.types")}: write one of them`;
  const time = cells.time.trim() === "" ? null : timeCell(cells.time);
  if (cells.time.trim() !== "" && !time) return `${at}: the time "${cells.time.trim()}" is not HH:MM: write the time as HH:MM, or leave it empty`;
  const at_ = time ? momentOf(`${date} ${time}`, "auto", IST_OFFSET_MINUTES) : null;
  const tradeAt = at_ && at_ !== "ambiguous" ? at_.tradeAt : undefined;
  const asset = cells.asset.trim().toUpperCase();
  const currency = (cells.currency.trim() || c.accountCurrency).toUpperCase();
  const nums = { quantity: numOf(cells.quantity), price: numOf(cells.price), amount: numOf(cells.amount), fee: numOf(cells.fee) };
  for (const [k, v] of Object.entries(nums)) if (v === "bad") return `${at}: the ${k} "${cells[k as Column].trim()}" is not a number: write a number`;
  const qty = nums.quantity as Dec | null;
  const price = nums.price as Dec | null;
  const amountCell = nums.amount as Dec | null;
  const fee = (nums.fee as Dec | null) ?? ZERO;
  const feeIn = (cells.fee_in.trim() || currency).toUpperCase();
  const known = (code: string): boolean => code === c.accountCurrency || MONEY_CODES.has(code) || TEMPLATE_CURRENCIES.has(code);
  if (!known(currency)) return `${at}: the currency "${currency}" is not one the app knows: write a currency such as INR or USD`;
  if (!fee.isZero() && !known(feeIn) && feeIn !== asset) return `${at}: the fee is in "${feeIn}", which is not a currency the app knows: write a currency such as INR or USD`;
  const note = cells.note.replace(/\s+/g, " ").trim();
  const narrate = (s: string) => (note ? `${s} · ${note}` : s);
  const b = (narration: string, ccy: string): RowBase => ({ tradeDate: date, ...(tradeAt ? { tradeAt } : {}), currency: ccy, narration: narrate(narration), rowIndex: l.line - 1, raw: { ...l.raw, line: String(l.line), ...(note ? { note } : {}) } });
  const see = (sym: string, ccy: string) => {
    if (!c.seen.has(sym)) c.seen.set(sym, { symbol: sym, kind: "equity", currency: ccy });
  };
  const feeRows = (base: RowBase, onWhat: string) => {
    if (fee.isZero() || feeIn === base.currency) return;
    if (MONEY_CODES.has(feeIn)) c.rows.push(cashRow("FEE", { ...base, currency: feeIn, narration: narrate(`Fee ${fee.toFixed()} ${feeIn} on ${onWhat}`) }, fee));
    else {
      see(feeIn, currency);
      c.rows.push(inKindFeeRow({ ...base, currency: c.accountCurrency, narration: narrate(`Fee ${fee.toFixed()} ${feeIn} on ${onWhat}`) }, feeIn, fee, null));
    }
  };

  if (kind === "buy" || kind === "sell") {
    if (isMoney(asset)) return `${at}: a ${kind} needs the asset bought or sold (${t("imports.template.exampleAssets")}): write the asset`;
    // any two of quantity, price and amount give the third
    const units = qty && !qty.isZero() ? qty : price && amountCell && !price.isZero() ? amountCell.div(price).toSignificantDigits(15) : null;
    if (!units) return `${at}: quantity missing: write how many ${asset} were ${kind === "buy" ? "bought" : "sold"}, or the price per ${asset} in ${currency} beside the amount`;
    if (!price && !amountCell) return `${at}: price missing: write the price per ${asset} or the amount ${kind === "buy" ? "paid" : "received"}, in ${currency}`;
    const amount = amountCell ?? price!.times(units);
    const side = kind === "buy" ? "BUY" : "SELL";
    const p = price ?? derivedPrice(amount, units);
    const base = b(`${side} ${units.toFixed()} ${asset} @ ${p.toFixed()} ${currency}`, currency);
    see(asset, currency);
    c.rows.push(tradeRow(side, base, asset, units, price, amount, feeIn === currency ? fee : ZERO));
    feeRows(base, `${side} ${units.toFixed()} ${asset}`);
    return null;
  }

  if (kind === "deposit" || kind === "withdraw" || kind === "transfer_in" || kind === "transfer_out") {
    const dir = kind === "deposit" || kind === "transfer_in" ? "in" : "out";
    const type = dir === "in" ? "DEPOSIT" : "WITHDRAWAL";
    if (isMoney(asset)) {
      const money = asset || currency;
      const amount = amountCell ?? qty;
      if (!amount || amount.isZero()) return `${at}: amount missing: write how much ${money} ${dir === "in" ? "came in" : "went out"}`;
      const base = b(`${money} ${dir === "in" ? "deposit" : "withdrawal"} ${amount.toFixed()}`, money);
      c.rows.push(cashRow(type, base, amount, dir === "out" && feeIn === money ? fee : ZERO));
      if (dir === "in" && feeIn === money && fee.gt(0)) c.rows.push(cashRow("FEE", { ...base, narration: narrate(`Deposit fee ${fee.toFixed()} ${money}`) }, fee));
      if (feeIn !== money) feeRows(base, `${money} ${dir === "in" ? "deposit" : "withdrawal"}`);
      return null;
    }
    if (!qty || qty.isZero()) return `${at}: quantity missing: write how many ${asset} ${dir === "in" ? "came in" : "went out"}`;
    const value = amountCell ?? (price ? price.times(qty) : null);
    const moved = kind.startsWith("transfer") ? (dir === "in" ? "Moved in" : "Moved out") : dir === "in" ? "Received" : "Sent";
    const base = b(`${moved} ${qty.toFixed()} ${asset}`, value ? currency : c.accountCurrency);
    c.rows.push(inKindRow(type, base, asset, qty, value, kind.startsWith("transfer") ? { transfer: dir } : {}));
    see(asset, currency);
    feeRows({ ...base, currency: "" }, `${moved.toLowerCase()} ${asset}`);
    return null;
  }

  if (kind === "fee") {
    if (isMoney(asset)) {
      const money = asset || currency;
      const amount = amountCell ?? (fee.gt(0) ? fee : qty);
      if (!amount || amount.isZero()) return `${at}: amount missing: write the fee paid`;
      c.rows.push(cashRow("FEE", b(`Fee ${amount.toFixed()} ${money}`, money), amount));
      return null;
    }
    const units = qty ?? (fee.gt(0) ? fee : null);
    if (!units || units.isZero()) return `${at}: quantity missing: write how many ${asset} the fee took`;
    see(asset, currency);
    c.rows.push(inKindFeeRow(b(`Fee ${units.toFixed()} ${asset}`, c.accountCurrency), asset, units, price));
    return null;
  }

  // income: units received (a reward) or money paid (interest, a dividend)
  if (!isMoney(asset) && (kind === "reward" || ((kind === "income" || kind === "interest") && qty && !qty.isZero()))) {
    if (!qty || qty.isZero()) return `${at}: quantity missing: write how many ${asset} came in`;
    const value = amountCell ?? (price ? price.times(qty) : null);
    see(asset, currency);
    c.rows.push(inKindRow("REWARD", b(`Reward ${qty.toFixed()} ${asset}`, value ? currency : c.accountCurrency), asset, qty, value));
    return null;
  }
  const money = isMoney(asset) ? asset || currency : currency;
  const amount = amountCell;
  if (!amount || amount.isZero()) return `${at}: amount missing: write the ${kind === "dividend" ? "dividend" : "income"} received`;
  const dividend = kind === "dividend" || (kind === "income" && !isMoney(asset));
  const row = cashRow(dividend ? "DIVIDEND" : "INTEREST", b(`${dividend ? "Dividend" : "Interest"} ${amount.toFixed()} ${money}${isMoney(asset) ? "" : ` from ${asset}`}`, money), amount);
  if (!isMoney(asset)) {
    row.instrumentRef = { symbol: asset };
    see(asset, money);
  }
  c.rows.push(row);
  return null;
}

/** A number cell as a key: its value, or its text when it is none. */
function numKey(s: string): string {
  const v = numOf(s);
  return v === null ? "" : v === "bad" ? s.trim() : v.toFixed();
}

interface Read {
  lines: TemplateLine[];
  labels: TemplateAccount[];
  /** Lines with no account, in a file naming several. */
  orphans: TemplateLine[];
}

function readFile(input: ParseInput): Read | null {
  const cells = cellsOf(input);
  const header = headerOf(cells);
  if (!header) return null;
  const headers = cells[header.at]!;
  const lines: TemplateLine[] = [];
  for (let i = header.at + 1; i < cells.length; i++) {
    const r = cells[i]!;
    const get = (c: Column) => (header.col[c] !== undefined ? (r[header.col[c]!] ?? "") : "");
    if (r.every((x) => x.trim() === "") || get("date").trim().startsWith("#")) continue;
    const row = Object.fromEntries(TEMPLATE_COLUMNS.map((c) => [c, get(c)])) as Record<Column, string>;
    const raw: Record<string, string> = {};
    headers.forEach((h, j) => {
      if (h.trim()) raw[h.trim()] = r[j] ?? "";
    });
    lines.push({ line: i + 1, account: parseAccountLabel(row.account), cells: row, raw });
  }
  const labels = new Map<string, TemplateAccount>();
  for (const l of lines) if (l.account && !labels.has(l.account.label.toLowerCase())) labels.set(l.account.label.toLowerCase(), l.account);
  const list = [...labels.values()];
  // a file of one account needs it written once
  if (list.length === 1) for (const l of lines) l.account ??= list[0]!;
  return { lines, labels: list, orphans: lines.filter((l) => !l.account) };
}

export const manualTemplate: BespokeParser = {
  id: TEMPLATE_SOURCE,
  label: "Your own record (the app's CSV template)",
  accountTypes: ["broker", "bank", "esop_plan", "bond_platform", "fd_platform", "physical"],
  // your own list of what happened, not a statement: it does not say every movement of the account's money is in it
  cashMovements: false,

  async detect(input: ParseInput): Promise<number> {
    return headerOf(cellsOf(input)) ? 0.97 : 0;
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const file = readFile(input);
    if (!file) return { rows: [], warnings: [`Not the app's template: its header must have ${REQUIRED.join(", ")}`], checkpoints: [], instrumentsSeen: [] };
    const warnings: string[] = [];
    // the part being read: the label the folder placed (`opts.part`), else the account's own label, else its institution's
    const forAccount = (l: TemplateLine): boolean => {
      if (!l.account) return false;
      if (opts.part !== undefined) return sameText(l.account.label, opts.part);
      if (!opts.account) return true;
      return labelNames(l.account, opts.account);
    };
    const mine = opts.part === undefined && !opts.account ? file.lines : file.lines.filter(forAccount);
    if (opts.account && mine.length === 0 && file.lines.length > 0) {
      warnings.push(`None of its rows is for ${opts.account.institution} · ${opts.account.name}: the accounts it names are ${file.labels.map((l) => l.label).join(", ") || "none"}`);
    }
    const c: Ctx = { rows: [], toFill: [], accountCurrency: opts.accountCurrency.toUpperCase(), seen: new Map() };
    // in date order, then by the time a row gives (untimed first), then the file's order
    const timeKey = (l: TemplateLine) => timeCell(l.cells.time) ?? "";
    const ordered = [...mine].sort((a, b) => (dateOf(a.cells.date) ?? "").localeCompare(dateOf(b.cells.date) ?? "") || timeKey(a).localeCompare(timeKey(b)) || a.line - b.line);
    // a row repeating an earlier one of its account with the same reference, type, asset and quantity is the same transaction: read once
    const firstOf = new Map<string, number>();
    for (const l of ordered) {
      const reference = l.cells.reference.trim();
      if (reference) {
        const key = [l.account?.label.toLowerCase() ?? "", reference.toLowerCase(), norm(l.cells.type), l.cells.asset.trim().toUpperCase(), numKey(l.cells.quantity), numKey(l.cells.amount)].join("|");
        const first = firstOf.get(key);
        if (first !== undefined) {
          warnings.push(`row ${l.line} (${what(l)}) repeats row ${first} (the same ${COLUMN_HEADERS.reference} ${reference}, type, asset and quantity): read once`);
          continue;
        }
        firstOf.set(key, l.line);
      }
      const from = c.rows.length;
      const fill = readLine(l, c);
      if (fill) c.toFill.push(fill);
      else if (reference) for (let i = from; i < c.rows.length; i++) c.rows[i] = withReference(c.rows[i]!, reference);
    }
    // rows naming no account, in a file naming several: said with the first account's part
    const first = file.labels.map((l) => l.label).sort()[0];
    if (file.orphans.length > 0 && (opts.part === undefined || (first !== undefined && sameText(opts.part, first)))) {
      for (const l of file.orphans) c.toFill.push(`row ${l.line} (${what(l)}): account missing: write the account, as Institution · Name`);
    }
    const toFill = c.toFill.sort((a, b) => Number(a.match(/^row (\d+)/)?.[1] ?? 0) - Number(b.match(/^row (\d+)/)?.[1] ?? 0));
    if (toFill.length > 0) warnings.push(`${toFill.length} row${toFill.length === 1 ? "" : "s"} not booked until filled in (To settle lists them): ${toFill.join("; ")}`);
    const rows = sortRows(c.rows);
    // money codes are cash, never holdings
    const instrumentsSeen = [...c.seen.values()].filter((s) => !MONEY_CODES.has(s.symbol!)).sort((a, b) => a.symbol!.localeCompare(b.symbol!));
    const accountHints: AccountHint[] = opts.account
      ? []
      : file.labels.map((l) => {
          const lines = file.lines.filter((x) => x.account && sameText(x.account.label, l.label));
          return { institution: l.institution, ...(l.name ? { name: l.name } : {}), accountType: guessType(lines), part: l.label };
        });
    return { rows, warnings, checkpoints: [], instrumentsSeen, ...(accountHints.length > 0 ? { accountHints } : {}), ...(toFill.length > 0 ? { toFill } : {}) };
  },
};
