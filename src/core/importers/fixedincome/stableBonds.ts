// Stable Bonds "Consolidated investment report" (XLSX, one per financial year): a header block (holder, demat account, period),
// then "Buy Transactions", "Sell Transactions" and a "PAYOUT SUMMARY", each a table under its own title row.
//
// A buy is the bond arriving in the demat in kind at what it cost: the money left the bank, whose statement shows it, so
// no cash moves in this account. The cost is the clean price × units ("Total Value"); the interest accrued since the last coupon
// and paid on top ("Accrued at Buy") comes back with the first coupon, and is kept in raw. The demat number goes onto the
// account, which links it to the broker whose demat holds the bonds. A sale is a SELL at its total value; its proceeds go to the
// bank, so the platform's SELL gets a WITHDRAWAL companion like any account that keeps no money. Coupons are left to that broker's reports while the bonds
// sit in a demat (the Zerodha Tax P&L reports each one and the bank statement has the credit); principal repayments are not read
// from here: the redemptions are booked from the bank credits.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { parseDate } from "../generic/parse";
import { sheetCells } from "../generic/parseFile";
import { parseTimestamp } from "../readerKit";
import type { CanonicalRow } from "../types";
import { dec, emptyResult, finishResult, isPdfInput } from "../bespoke/helpers";
import type { BespokeParser, ParseInput } from "../bespoke/types";

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** "19 Nov 2025", "23 July 2025", "2025-08-20", "20/08/2025". */
export function stableDate(s: string): IsoDate | null {
  const t = s.trim();
  if (!t) return null;
  return parseDate(t, "auto") ?? parseTimestamp(t)?.tradeDate ?? null;
}

function cellsOf(input: ParseInput): string[][] {
  return sheetCells(input.bytes, input.filename).cells.map((r) => r.map((c) => String(c ?? "").trim()));
}

function looksLikeReport(cells: readonly string[][]): boolean {
  const head = cells.slice(0, 15).map((r) => norm(r.join(" "))).join(" | ");
  return /stable bonds/.test(head) && /consolidated investment report/.test(head);
}

/** The table under a section title: its header row's columns by name, and its data rows up to the first blank or total row. */
function table(cells: readonly string[][], title: RegExp): { col: (name: RegExp) => number; rows: { cells: string[]; index: number }[] } | null {
  const at = cells.findIndex((r) => title.test(norm(r[0] ?? "")));
  if (at < 0) return null;
  const headerAt = cells.findIndex((r, i) => i > at && r.some((c) => c));
  if (headerAt < 0) return null;
  const header = cells[headerAt]!.map(norm);
  const rows: { cells: string[]; index: number }[] = [];
  for (let i = headerAt + 1; i < cells.length; i++) {
    const r = cells[i]!;
    if (!r.some((c) => c) || /^total$/i.test(r[0] ?? "") || /^no .* available/i.test(r[0] ?? "")) break;
    rows.push({ cells: r, index: i });
  }
  return { col: (name) => header.findIndex((h) => name.test(h)), rows };
}

export const stableBondsReport: BespokeParser = {
  id: "stable_bonds_report",
  label: "Stable Bonds investment report",
  accountTypes: ["bond_platform", "fd_platform", "broker"],
  cashMovements: false,

  async detect(input) {
    if (isPdfInput(input) || !/\.xlsx?$/i.test(input.filename)) return 0;
    try {
      return looksLikeReport(cellsOf(input)) ? 0.95 : 0;
    } catch {
      return 0;
    }
  },

  async parse(input, opts) {
    const result = emptyResult();
    const cells = cellsOf(input);
    if (!looksLikeReport(cells)) {
      result.warnings.push("Not a Stable Bonds investment report");
      return result;
    }
    const currency = opts.accountCurrency || "INR";
    const period = cells.find((r) => norm(r[0] ?? "") === "period")?.[1]?.match(/(\d{4}-\d{2}-\d{2})\s*to\s*(\d{4}-\d{2}-\d{2})/);
    if (period) result.period = { from: period[1]!, to: period[2]! };

    const buys = table(cells, /^buy transactions$/);
    const demats = new Set<string>();
    if (buys) {
      const c = {
        date: buys.col(/^date$/),
        isin: buys.col(/^isin$/),
        name: buys.col(/^bond name$/),
        demat: buys.col(/^demat account/),
        units: buys.col(/^quantity/),
        invested: buys.col(/^invested amount/),
        accrued: buys.col(/^accrued at buy/),
        total: buys.col(/^total value/),
        price: buys.col(/^price \/ unit/),
        face: buys.col(/^face value/),
        ytm: buys.col(/^ytm/),
      };
      for (const { cells: r, index } of buys.rows) {
        const at = (i: number) => (i >= 0 ? (r[i] ?? "") : "");
        const date = stableDate(at(c.date));
        const units = dec(at(c.units));
        const total = dec(at(c.total)) ?? dec(at(c.invested));
        const isin = at(c.isin).toUpperCase();
        if (!date || !units || units.isZero() || !total || !isin) {
          result.warnings.push(`Row ${index + 1}: could not read the buy (date "${at(c.date)}", units "${at(c.units)}", value "${at(c.total)}"); skipped`);
          continue;
        }
        const demat = at(c.demat).replace(/\D/g, "");
        if (demat.length >= 12) demats.add(demat);
        const name = at(c.name);
        const price = dec(at(c.price)) ?? total.div(units);
        result.rows.push({
          tradeDate: date,
          type: "DEPOSIT",
          amount: total,
          quantity: units,
          price,
          fees: ZERO,
          taxes: ZERO,
          currency,
          narration: `Bought on Stable Bonds: ${units.toFixed()} × ${name || isin} at ${price.toFixed()}`,
          instrumentRef: { isin, symbol: isin, ...(name ? { name } : {}) },
          rowIndex: index,
          raw: { source: "stable_bonds", invested: at(c.invested), accruedAtBuy: at(c.accrued), faceValue: at(c.face), ytm: at(c.ytm) },
        } satisfies CanonicalRow);
      }
    }

    // a sale: the units leave at the price Stable paid; the proceeds go to the bank (the platform keeps no money: its SELL gets
    // the WITHDRAWAL that pairs with the bank's credit), and the sale realises its gain against the buy's cost
    const sells = table(cells, /^sell transactions$/);
    if (sells) {
      const c = {
        date: sells.col(/^date$/),
        isin: sells.col(/^isin/),
        name: sells.col(/^bond name$/),
        type: sells.col(/^transaction type$/),
        units: sells.col(/^quantity/),
        price: sells.col(/^price \/ unit/),
        total: sells.col(/^total value/),
        face: sells.col(/^face value/),
      };
      for (const { cells: r, index } of sells.rows) {
        const at = (i: number) => (i >= 0 ? (r[i] ?? "") : "");
        const date = stableDate(at(c.date));
        const units = dec(at(c.units))?.abs();
        const price = dec(at(c.price))?.abs() ?? null;
        const total = dec(at(c.total))?.abs() ?? (units && price ? units.times(price) : null);
        const isin = at(c.isin).toUpperCase();
        if (!date || !units || units.isZero() || !total || !isin) {
          result.warnings.push(`Row ${index + 1}: could not read the sale (date "${at(c.date)}", units "${at(c.units)}", value "${at(c.total)}"); skipped`);
          continue;
        }
        const name = at(c.name);
        const unitPrice = price ?? total.div(units);
        result.rows.push({
          tradeDate: date,
          type: "SELL",
          amount: total,
          quantity: units,
          price: unitPrice,
          fees: ZERO,
          taxes: ZERO,
          currency,
          narration: `Sold on Stable Bonds: ${units.toFixed()} × ${name || isin} at ${unitPrice.toFixed()}`,
          instrumentRef: { isin, symbol: isin, ...(name ? { name } : {}) },
          rowIndex: index,
          raw: { source: "stable_bonds", transactionType: at(c.type), faceValue: at(c.face) },
        } satisfies CanonicalRow);
      }
    }

    const payouts = table(cells, /^payout summary$/);
    if (payouts && payouts.rows.length > 0) {
      const principal = payouts.col(/^principal repaid/);
      let repaid: Dec = ZERO;
      for (const { cells: r } of payouts.rows) repaid = repaid.plus(dec(r[principal] ?? "") ?? ZERO);
      result.warnings.push(`${payouts.rows.length} coupon payouts left to the broker's own reports and the bank statement: the bonds sit in a demat, whose broker reports each coupon`);
      if (repaid.gt(0)) result.warnings.push(`Principal repaid in the payouts (${repaid.toFixed(2)}) is booked from the bank credits, as for any bond held here`);
    }

    if (demats.size === 1) result.accountIdentifiers = { demat: [...demats][0]! };
    else if (demats.size > 1) result.warnings.push("The buys name more than one demat account; none was linked");
    // the bond platform's own account; its demat is the broker's it shares
    result.accountHints = [{ institution: "Stable Money", accountType: "bond_platform", ...(demats.size === 1 ? { demat: [...demats][0]! } : {}) }];
    if (!buys) result.warnings.push("No Buy Transactions table found");
    return finishResult(result);
  },
};
