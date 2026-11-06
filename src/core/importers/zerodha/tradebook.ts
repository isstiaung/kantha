// Zerodha Console → Reports → Tradebook (CSV or XLSX). One row per fill:
//   symbol, isin, trade_date, exchange, segment, series, trade_type, quantity,
//   price, trade_id, order_id, order_execution_time
// Emits one BUY/SELL per fill with amount = quantity × price. Charges are not
// in the tradebook (they sit inside the ledger's settlement lines), so fees/taxes
// are zero here. The same layout is used for the MF segment (quantity = units,
// price = NAV); `raw.segment` lets instrument resolution pick the right kind.
// order_execution_time (IST wall clock) becomes tradeAt, so a day's fills keep the
// order they happened in; the MF segment prints midnight, which is no time.

import { ZERO } from "@/core/model/decimal";
import type { IsoDate, IsoTimestamp } from "@/core/model/dates";
import { IST_OFFSET_MINUTES, parseTimestamp } from "../readerKit";
import { parseDate } from "../generic/parse";
import type { CanonicalRow } from "../types";
import { cellAt, dec, emptyResult, finishResult, findColumn, gridFor, isBlankRow, isPdfInput, rawOf } from "../bespoke/helpers";
import type { BespokeParser, ParseInput } from "../bespoke/types";
import { withHints, zerodhaHints } from "../accountHints";

interface Cols {
  symbol: number;
  isin: number;
  tradeDate: number;
  exchange: number;
  segment: number;
  series: number;
  tradeType: number;
  quantity: number;
  price: number;
  tradeId: number;
  orderId: number;
  execTime: number;
}

// Zerodha's headers are snake_case and stable; match them strictly so that
// INDmoney ("Transaction Type") and the generic bank layouts never score here.
function columns(headers: readonly string[]): Cols {
  return {
    symbol: findColumn(headers, ["symbol", "tradingsymbol", "trading symbol"]),
    isin: findColumn(headers, ["isin"]),
    tradeDate: findColumn(headers, ["trade date"]),
    exchange: findColumn(headers, ["exchange"]),
    segment: findColumn(headers, ["segment"]),
    series: findColumn(headers, ["series"]),
    tradeType: findColumn(headers, ["trade type"]),
    quantity: findColumn(headers, ["quantity", "qty"]),
    price: findColumn(headers, ["price"]),
    tradeId: findColumn(headers, ["trade id"]),
    orderId: findColumn(headers, ["order id"]),
    execTime: findColumn(headers, ["order execution time", "execution time"]),
  };
}

const HEADERS = { required: ["symbol", "trade date", "trade type", "quantity", "price"] };

/**
 * A fill's execution time as a UTC instant, or null when the tradebook gives none: an empty cell, a date
 * alone, midnight (every MF row) or a time on another day than the trade date.
 */
export function tradebookTradeAt(execTime: string, tradeDate: IsoDate): IsoTimestamp | null {
  const t = execTime.trim();
  if (!/[T ]\d{1,2}:\d{2}/.test(t) || /[T ]0{1,2}:00(?::00(?:\.0+)?)?$/.test(t)) return null;
  const ts = parseTimestamp(t, IST_OFFSET_MINUTES);
  return ts && ts.tradeDate === tradeDate ? ts.tradeAt : null;
}

/** The same, from a stored row's raw cells (headers as the file wrote them), for rows imported before tradeAt was kept. */
export function tradebookTradeAtFromRaw(raw: Record<string, unknown> | null, tradeDate: IsoDate): IsoTimestamp | null {
  for (const [k, v] of Object.entries(raw ?? {})) {
    const name = k.toLowerCase().replace(/[_\s]+/g, " ").trim();
    if ((name === "order execution time" || name === "execution time") && typeof v === "string") return tradebookTradeAt(v, tradeDate);
  }
  return null;
}

function detectScore(input: ParseInput): number {
  if (isPdfInput(input)) return 0;
  const grid = gridFor(input, HEADERS);
  if (!grid) return 0;
  const c = columns(grid.headers);
  if ([c.symbol, c.tradeDate, c.tradeType, c.quantity, c.price].some((i) => i < 0)) return 0;
  let score = 0.75;
  if (c.isin >= 0) score += 0.1;
  if (c.tradeId >= 0 || c.orderId >= 0) score += 0.1;
  if (/tradebook/i.test(input.filename)) score += 0.05;
  return Math.min(1, score);
}

export const zerodhaTradebook: BespokeParser = {
  id: "zerodha_tradebook",
  label: "Zerodha Console tradebook",
  accountTypes: ["broker"],
  cashMovements: false,

  async detect(input) {
    return detectScore(input);
  },

  async parse(input, opts) {
    const result = emptyResult();
    const grid = gridFor(input, HEADERS);
    if (!grid) {
      result.warnings.push("Not a tabular file");
      return result;
    }
    const c = columns(grid.headers);
    const missing = (["symbol", "tradeDate", "tradeType", "quantity", "price"] as const).filter((k) => c[k] < 0);
    if (missing.length) {
      result.warnings.push(`Missing columns: ${missing.join(", ")}`);
      return result;
    }

    grid.rows.forEach((row, rowIndex) => {
      if (isBlankRow(row)) return;
      const sheetRow = grid.headerRow + 2 + rowIndex; // 1-based, for messages
      const tradeDate = parseDate(cellAt(row, c.tradeDate), "auto");
      const side = cellAt(row, c.tradeType).toLowerCase();
      const quantity = dec(cellAt(row, c.quantity));
      const price = dec(cellAt(row, c.price));
      const symbol = cellAt(row, c.symbol);
      if (!tradeDate || quantity === null || price === null || symbol === "") {
        // Totals / footer lines in XLSX exports land here; a dated row that fails is worth a note.
        if (tradeDate || quantity !== null) result.warnings.push(`Row ${sheetRow}: could not parse trade (date="${cellAt(row, c.tradeDate)}", qty="${cellAt(row, c.quantity)}", price="${cellAt(row, c.price)}")`);
        return;
      }
      let type: CanonicalRow["type"];
      if (side === "buy" || side === "b") type = "BUY";
      else if (side === "sell" || side === "s") type = "SELL";
      else {
        result.warnings.push(`Row ${sheetRow}: unknown trade_type "${side}"; skipped`);
        return;
      }
      const qty = quantity.abs();
      const exchange = cellAt(row, c.exchange);
      const tradeId = cellAt(row, c.tradeId);
      const isin = cellAt(row, c.isin);
      const segment = cellAt(row, c.segment);
      const tradeAt = c.execTime >= 0 ? tradebookTradeAt(cellAt(row, c.execTime), tradeDate) : null;
      const raw = rawOf(grid, row);
      if (segment) raw.segment = segment;
      const narrationBits = [type, qty.toFixed(), symbol, "@", price.toFixed()];
      if (exchange) narrationBits.push(`on ${exchange}`);
      if (tradeId) narrationBits.push(`#${tradeId}`); // keeps the dedupe hash unique per fill
      result.rows.push({
        tradeDate,
        ...(tradeAt ? { tradeAt } : {}),
        type,
        amount: qty.times(price),
        quantity: qty,
        price,
        fees: ZERO,
        taxes: ZERO,
        currency: opts.accountCurrency || "INR",
        narration: narrationBits.join(" "),
        instrumentRef: isin ? { symbol, isin: isin.toUpperCase() } : { symbol },
        rowIndex,
        raw,
      });
    });
    return withHints(finishResult(result), zerodhaHints(input));
  },
};
