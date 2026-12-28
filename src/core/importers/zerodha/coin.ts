// Zerodha Coin mutual-fund order book (CSV/XLSX). Coin's export vocabulary is
// not fixed across years, so columns are matched loosely: a scheme name, an ISIN,
// a folio, an order type, a date, units and a NAV; amount is optional (units × NAV
// when absent). Emits BUY/SELL with quantity = units, price = NAV.
// The CAMS CAS is the source of record for mutual funds; this parser exists for the
// case where Coin demat-mode folios are missing from the CAS.

import { ZERO } from "@/core/model/decimal";
import { parseDate } from "../generic/parse";
import type { CanonicalRow } from "../types";
import { cellAt, dec, emptyResult, finishResult, findColumn, gridFor, isBlankRow, isPdfInput, rawOf } from "../bespoke/helpers";
import type { BespokeParser, ParseInput } from "../bespoke/types";
import { withHints, zerodhaHints } from "../accountHints";

interface Cols {
  name: number;
  isin: number;
  folio: number;
  type: number;
  date: number;
  units: number;
  nav: number;
  amount: number;
  status: number;
}

function columns(headers: readonly string[]): Cols {
  return {
    name: findColumn(headers, ["scheme name", "scheme", "fund name", "fund", "name", /scheme|fund/]),
    isin: findColumn(headers, ["isin"]),
    folio: findColumn(headers, [/folio/]),
    type: findColumn(headers, ["order type", "transaction type", "txn type", "type", /order type|txn type|transaction type|^type$/]),
    date: findColumn(headers, ["order date", "trade date", "transaction date", "date", /order date|trade date|transaction date|^date$|date/]),
    units: findColumn(headers, ["units", "quantity", "qty", /units/]),
    nav: findColumn(headers, ["nav", "price", "allotted nav", "purchase nav", /nav/]),
    amount: findColumn(headers, ["amount", "order amount", "value", /amount/]),
    status: findColumn(headers, [/status/]),
  };
}

const HEADERS = { required: ["isin", /units/, /nav/] };

function detectScore(input: ParseInput): number {
  if (isPdfInput(input)) return 0;
  const grid = gridFor(input, HEADERS);
  if (!grid) return 0;
  // The Console tradebook (also ISIN-bearing) uses trade_type/quantity/price; leave it alone.
  if (findColumn(grid.headers, ["trade type"]) >= 0) return 0;
  const c = columns(grid.headers);
  if (c.isin < 0 || c.units < 0 || c.nav < 0 || c.date < 0) return 0;
  // "units" and "nav" must be literal MF vocabulary, not the generic quantity/price fallbacks.
  if (findColumn(grid.headers, ["units", /units/]) < 0 || findColumn(grid.headers, ["nav", /nav/]) < 0) return 0;
  let score = 0.8;
  if (c.folio >= 0) score += 0.1;
  if (/coin/i.test(input.filename)) score += 0.05;
  return Math.min(1, score);
}

const COMPLETED_RE = /complete|success|allot|executed|done|confirmed/i;

export const zerodhaCoin: BespokeParser = {
  id: "zerodha_coin",
  cashMovements: false,
  label: "Zerodha Coin mutual-fund orders",
  accountTypes: ["mf_folio_set", "broker"],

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
    if (c.isin < 0 || c.units < 0 || c.nav < 0 || c.date < 0) {
      result.warnings.push("Missing one of ISIN / units / NAV / date");
      return result;
    }
    const currency = opts.accountCurrency || "INR";

    grid.rows.forEach((row, rowIndex) => {
      if (isBlankRow(row)) return;
      const sheetRow = grid.headerRow + 2 + rowIndex;
      const date = parseDate(cellAt(row, c.date), "auto");
      const units = dec(cellAt(row, c.units));
      const nav = dec(cellAt(row, c.nav));
      if (!date || units === null || nav === null) {
        if (date || units !== null) result.warnings.push(`Row ${sheetRow}: could not parse order (date/units/NAV)`);
        return;
      }
      const status = cellAt(row, c.status);
      if (status && !COMPLETED_RE.test(status)) {
        result.warnings.push(`Row ${sheetRow}: status "${status}"; skipped`);
        return;
      }
      const side = cellAt(row, c.type).toLowerCase();
      let type: CanonicalRow["type"];
      if (/sell|redeem|redemption|swp|withdraw/.test(side) || (side === "" && units.isNegative())) type = "SELL";
      else if (/buy|purchase|sip|invest|subscri/.test(side) || side === "" || units.gt(0)) type = "BUY";
      else {
        result.warnings.push(`Row ${sheetRow}: unknown order type "${side}"; skipped`);
        return;
      }
      const qty = units.abs();
      const amount = (dec(cellAt(row, c.amount)) ?? qty.times(nav)).abs();
      const isin = cellAt(row, c.isin).toUpperCase();
      const name = cellAt(row, c.name);
      const folio = cellAt(row, c.folio);
      const raw = rawOf(grid, row);
      if (folio) raw.folio = folio;
      result.rows.push({
        tradeDate: date,
        type,
        amount,
        quantity: qty,
        price: nav,
        fees: ZERO,
        taxes: ZERO,
        currency,
        narration: `${type} ${qty.toFixed()} units ${name || isin} @ ${nav.toFixed()}${folio ? ` (folio ${folio})` : ""}`,
        instrumentRef: name ? { isin, name } : { isin },
        rowIndex,
        raw,
      });
    });
    return withHints(finishResult(result), zerodhaHints(input));
  },
};
