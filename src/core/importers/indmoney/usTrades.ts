// INDmoney US stocks "Trades Report" (XLSX): one sheet, "Trades Report". A summary block heads it:
//   Total Trades | n,  Total Buy Amount ($) | x,  Total Sell Amount ($) | x,  Total Commission ($) | x
// then the trades under the header
//   Trade Date | Ticker | Side | Quantity | ($) Price | ($) Amount | ($) Commission | Status | Broker
// newest first, and a disclaimer below them. Amounts are USD.
//
//   Side Buy / Sell    a BUY or SELL of the ticker (fractional quantities), amount = ($) Amount, fees = ($) Commission
//   Status FILLED      booked; CANCELLED / CANCELED / REJECTED / EXPIRED / FAILED: read and deliberately not booked (the
//                      order never happened); any other status is a line not read, so the file is imported by hand
//
// The summary block is checked against the trades read: the count and the three totals must agree, counting either the
// filled trades alone or every trade listed (the report does not say which it counts). Otherwise a note says the trades read
// are not the report's own total, and the folder import leaves the file to be imported by hand.
//
// Trades only: no wallet deposits, dividends, withholding or withdrawals. Like Zerodha's tradebook the reader does not
// list the account's cash movements (`cashMovements: false`), so it never counts as the account's statement for a date.

import type { Dec } from "@/core/model/decimal";
import { ZERO } from "@/core/model/decimal";
import { parseDate } from "../generic/parse";
import { cellAt, dec, emptyResult, finishResult, findColumn, gridFor, isBlankRow, isPdfInput, normHeader, rawOf } from "../bespoke/helpers";
import type { BespokeParser, ParseInput } from "../bespoke/types";
import { money as showMoney, quantity as showUnits } from "@/strings/format";

interface Cols {
  date: number;
  ticker: number;
  side: number;
  quantity: number;
  price: number;
  amount: number;
  commission: number;
  status: number;
  broker: number;
}

function columns(headers: readonly string[]): Cols {
  return {
    date: findColumn(headers, ["trade date"]),
    ticker: findColumn(headers, ["ticker"]),
    side: findColumn(headers, ["side"]),
    quantity: findColumn(headers, ["quantity"]),
    price: findColumn(headers, ["price"]),
    amount: findColumn(headers, ["amount"]),
    commission: findColumn(headers, ["commission"]),
    status: findColumn(headers, ["status"]),
    broker: findColumn(headers, ["broker"]),
  };
}

const HEADERS = { required: ["trade date", "ticker", "side", "quantity", "price", "amount"] };

/** The report's own dollar columns: "($) Price", "($) Amount". */
const USD_HEADER = /\(\s*\$\s*\)|\busd\b/i;
const INDMONEY = /ind\s*money|indstocks/i;

/** A status saying the order never happened: read, and deliberately not booked. */
const NOT_EXECUTED = /^(cancel+ed|rejected|expired|failed)$/i;
const FILLED = /^filled$/i;

/**
 * A spreadsheet number is a binary double: 9.999 × 3 is stored as 29.996999999999996. Twelve significant digits keep every
 * figure a statement prints (cents on millions, fractional shares to the millionth) and drop the binary rounding past them.
 */
function num(s: string): Dec | null {
  const d = dec(s);
  return d === null || d.isZero() ? d : d.toSignificantDigits(12);
}

interface Summary {
  count: Dec | null;
  buy: Dec | null;
  sell: Dec | null;
  commission: Dec | null;
  /** Labels the block has whose figure could not be read. */
  unreadable: string[];
}

const SUMMARY_LABELS: [key: "count" | "buy" | "sell" | "commission", re: RegExp][] = [
  ["count", /^total trades$/],
  ["buy", /^total buy amount\b/],
  ["sell", /^total sell amount\b/],
  ["commission", /^total commission\b/],
];

/** The summary block above the header, or null when the file has none. */
function summaryOf(preamble: readonly (readonly string[])[] | undefined): Summary | null {
  const s: Summary = { count: null, buy: null, sell: null, commission: null, unreadable: [] };
  let found = false;
  for (const row of preamble ?? []) {
    const label = normHeader(row[0] ?? "");
    const hit = SUMMARY_LABELS.find(([, re]) => re.test(label));
    if (!hit) continue;
    found = true;
    const value = row.slice(1).map((c) => c.trim()).find((c) => c !== "");
    const d = value === undefined ? null : num(value);
    if (d === null) s.unreadable.push((row[0] ?? "").trim());
    else s[hit[0]] = d;
  }
  return found ? s : null;
}

function detectScore(input: ParseInput): number {
  if (isPdfInput(input)) return 0;
  const grid = gridFor(input, HEADERS);
  if (!grid) return 0;
  const c = columns(grid.headers);
  if ([c.date, c.ticker, c.side, c.quantity, c.price, c.amount].some((i) => i < 0)) return 0;
  // the report's dollar columns, and something saying it is INDmoney's: its broker column, its summary block or the file's name
  if (!grid.headers.some((h) => USD_HEADER.test(h))) return 0;
  const byBroker = c.broker >= 0 && grid.rows.some((r) => INDMONEY.test(cellAt(r, c.broker)));
  const byName = INDMONEY.test(input.filename);
  const bySummary = (summaryOf(grid.preamble)?.count ?? null) !== null;
  if (!byBroker && !byName && !bySummary) return 0;
  let score = 0.8;
  if (byBroker) score += 0.1;
  if (bySummary) score += 0.05;
  if (c.commission >= 0 && c.status >= 0) score += 0.05;
  return Math.min(1, score);
}

interface Tally {
  count: number;
  buy: Dec;
  sell: Dec;
  commission: Dec;
}
const emptyTally = (): Tally => ({ count: 0, buy: ZERO, sell: ZERO, commission: ZERO });
function add(t: Tally, side: "BUY" | "SELL", amount: Dec, commission: Dec): void {
  t.count++;
  if (side === "BUY") t.buy = t.buy.plus(amount);
  else t.sell = t.sell.plus(amount);
  t.commission = t.commission.plus(commission);
}

const CENT = "0.01";
function agrees(s: Summary, t: Tally): boolean {
  const near = (a: Dec | null, b: Dec) => a === null || a.minus(b).abs().lt(CENT);
  return (s.count === null || s.count.eq(t.count)) && near(s.buy, t.buy) && near(s.sell, t.sell) && near(s.commission, t.commission);
}
const tallyText = (t: Tally) => `${t.count} trades, buys ${showMoney(t.buy, "USD")}, sells ${showMoney(t.sell, "USD")}, commission ${showMoney(t.commission, "USD")}`;
const printed = (s: Summary) =>
  `${s.count?.toFixed() ?? "?"} trades, buys ${s.buy ? showMoney(s.buy, "USD") : "?"}, sells ${s.sell ? showMoney(s.sell, "USD") : "?"}, commission ${s.commission ? showMoney(s.commission, "USD") : "?"}`;

export const indmoneyUsTrades: BespokeParser = {
  id: "indmoney_us_trades",
  label: "INDmoney US stocks trades report",
  accountTypes: ["broker"],
  // trades only: the wallet's deposits, dividends and withdrawals are not in it
  cashMovements: false,

  async detect(input) {
    return detectScore(input);
  },

  async parse(input) {
    const result = emptyResult();
    const grid = gridFor(input, HEADERS);
    if (!grid) {
      result.warnings.push("Not a tabular file");
      return result;
    }
    const c = columns(grid.headers);
    const missing = (["date", "ticker", "side", "quantity", "price", "amount"] as const).filter((k) => c[k] < 0);
    if (missing.length) {
      result.warnings.push(`Missing columns: ${missing.join(", ")}`);
      return result;
    }
    const filled = emptyTally();
    const listed = emptyTally();

    grid.rows.forEach((row, rowIndex) => {
      if (isBlankRow(row)) return;
      const sheetRow = grid.headerRow + 2 + rowIndex;
      const dateCell = cellAt(row, c.date);
      const ticker = cellAt(row, c.ticker).toUpperCase();
      const sideCell = cellAt(row, c.side);
      const date = parseDate(dateCell, "auto");
      if (!date) {
        // the disclaimer below the trades fills the first column alone; a line with a ticker or a side is a trade not read
        if (ticker || sideCell) result.warnings.push(`Row ${sheetRow}: unparsable date "${dateCell}"; skipped`);
        return;
      }
      const side = /^buy$/i.test(sideCell) ? "BUY" : /^sell$/i.test(sideCell) ? "SELL" : null;
      if (!side) {
        result.warnings.push(`Row ${sheetRow}: unknown side "${sideCell}"; skipped`);
        return;
      }
      const quantity = num(cellAt(row, c.quantity))?.abs() ?? null;
      const price = num(cellAt(row, c.price))?.abs() ?? null;
      const printedAmount = num(cellAt(row, c.amount))?.abs() ?? null;
      const commissionCell = cellAt(row, c.commission);
      const commission = commissionCell === "" ? ZERO : (num(commissionCell)?.abs() ?? null);
      const amount = printedAmount ?? (quantity !== null && price !== null ? quantity.times(price) : null);
      if (!ticker || quantity === null || quantity.isZero() || amount === null || commission === null) {
        result.warnings.push(`Row ${sheetRow}: could not read the trade (ticker "${ticker}", quantity "${cellAt(row, c.quantity)}", amount "${cellAt(row, c.amount)}", commission "${commissionCell}"); skipped`);
        return;
      }
      add(listed, side, amount, commission);
      const status = cellAt(row, c.status);
      // a file without a Status column lists what was traded; with one, only FILLED is a trade
      if (c.status >= 0 && !FILLED.test(status)) {
        // the wording the folder import knows as a line read and deliberately not booked (isUnreadNote)
        if (NOT_EXECUTED.test(status)) result.warnings.push(`Row ${sheetRow}: status "${status}"; skipped (${side} ${showUnits(quantity)} ${ticker} on ${date} was not executed)`);
        else result.warnings.push(`Row ${sheetRow}: status "${status}" not understood; skipped`);
        return;
      }
      add(filled, side, amount, commission);
      const unitPrice = price ?? amount.div(quantity);
      result.rows.push({
        tradeDate: date,
        type: side,
        amount,
        quantity,
        price: unitPrice,
        fees: commission,
        taxes: ZERO,
        currency: "USD",
        narration: `${side} ${quantity.toFixed()} ${ticker} @ ${unitPrice.toFixed()} USD`,
        instrumentRef: { symbol: ticker },
        rowIndex,
        raw: rawOf(grid, row),
      });
    });

    const summary = summaryOf(grid.preamble);
    if (summary) {
      for (const label of summary.unreadable) result.warnings.push(`The summary's "${label}" could not be read, so the trades read cannot be checked against it`);
      if (summary.unreadable.length === 0 && !agrees(summary, filled) && !agrees(summary, listed)) {
        result.warnings.push(`The trades read (${tallyText(filled)}; ${tallyText(listed)} with those not executed) are not the report's own total (${printed(summary)}): a row was not read`);
      }
    }
    result.accountHints = [{ institution: "INDmoney", accountType: "broker", currency: "USD" }];
    return finishResult(result);
  },
};
