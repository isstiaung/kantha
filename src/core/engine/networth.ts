// Net-worth time series: one position book swept across dates, valued and sliced at each date.
// Pure TS: no DB, no Tauri, no DOM.

import type { Transaction } from "@/core/db/schema";
import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { PositionBook, buildPositionBook, sortTransactions, type LedgerWarning } from "./positions";
import { ValuationMemo, buildValuationContext, valuePositions, type EngineInput, type ValuedPosition } from "./valuation";

export type NetWorthInput = EngineInput;

export interface NetWorthPoint {
  date: IsoDate;
  /** Everything except `projected`; liabilities are negative and included. */
  totalInr: Dec;
  /** Positions in PORTFOLIO_ACCOUNT_TYPES accounts, excluding `projected`. */
  portfolioInr: Dec;
  /** Sum of `liability`-class values (≤ 0 when money is owed). */
  liabilitiesInr: Dec;
  /** Positions that could not be valued in INR; they are absent from every breakdown. */
  unpricedCount: number;
  byAssetClass: Record<string, Dec>;
  bySubClass: Record<string, Dec>;
  byAccount: Record<string, Dec>;
  byCurrency: Record<string, Dec>;
  byGeography: Record<string, Dec>;
  byLiquidity: Record<string, Dec>;
}

function add(map: Record<string, Dec>, key: string, v: Dec): void {
  const cur = map[key];
  map[key] = cur === undefined ? v : cur.plus(v);
}

interface Bucket {
  sample: ValuedPosition;
  value: Dec;
}

/**
 * Roll a set of valued positions up into one series point. Positions that share every slicing key are
 * summed first, so the six breakdowns cost one Decimal add per distinct bucket rather than per position.
 */
export function aggregateValued(date: IsoDate, valued: readonly ValuedPosition[]): NetWorthPoint {
  const buckets = new Map<string, Bucket>();
  let unpricedCount = 0;
  for (const v of valued) {
    const value = v.valueInr;
    if (v.unpriced) unpricedCount++;
    if (value === null) continue;
    const key = v.assetClass + "|" + (v.subClass ?? "") + "|" + v.position.accountId + "|" + v.currency + "|" + v.geography + "|" + v.liquidity;
    const b = buckets.get(key);
    if (b === undefined) buckets.set(key, { sample: v, value });
    else b.value = b.value.plus(value);
  }

  const byAssetClass: Record<string, Dec> = {};
  const bySubClass: Record<string, Dec> = {};
  const byAccount: Record<string, Dec> = {};
  const byCurrency: Record<string, Dec> = {};
  const byGeography: Record<string, Dec> = {};
  const byLiquidity: Record<string, Dec> = {};
  let portfolioInr = ZERO;
  for (const { sample: v, value } of buckets.values()) {
    add(byAssetClass, v.assetClass, value);
    add(bySubClass, v.subClass ?? v.assetClass, value);
    add(byAccount, v.position.accountId, value);
    add(byCurrency, v.currency, value);
    add(byGeography, v.geography, value);
    add(byLiquidity, v.liquidity, value);
    if (v.isPortfolio && v.assetClass !== "projected") portfolioInr = portfolioInr.plus(value);
  }

  let totalInr = ZERO;
  for (const [cls, value] of Object.entries(byAssetClass)) {
    if (cls !== "projected") totalInr = totalInr.plus(value);
  }

  return {
    date,
    totalInr,
    portfolioInr,
    liabilitiesInr: byAssetClass["liability"] ?? ZERO,
    unpricedCount,
    byAssetClass,
    bySubClass,
    byAccount,
    byCurrency,
    byGeography,
    byLiquidity,
  };
}

/**
 * Net worth at each of `dates` (sorted ascending internally). Transactions are sorted once and applied
 * incrementally to a single PositionBook; prices/FX/valuations are indexed once.
 */
export function netWorthSeries(input: NetWorthInput, dates: readonly IsoDate[]): NetWorthPoint[] {
  const ctx = buildValuationContext(input);
  ctx.memo = new ValuationMemo();
  const txns = sortTransactions(input.transactions);
  const book = new PositionBook(ctx.fx);
  const points: NetWorthPoint[] = [];
  let i = 0;
  for (const date of [...dates].sort()) {
    while (i < txns.length) {
      const t = txns[i];
      if (!t || t.tradeDate > date) break;
      book.apply(t);
      i++;
    }
    points.push(aggregateValued(date, valuePositions(book.positions(), date, ctx)));
  }
  return points;
}

/** Net worth on one date plus the valued holdings behind it (for the holdings table). */
export function netWorthAt(
  input: NetWorthInput,
  date: IsoDate,
): { point: NetWorthPoint; valued: ValuedPosition[]; warnings: LedgerWarning[] } {
  const ctx = buildValuationContext(input);
  const book = buildPositionBook(input.transactions, date, ctx.fx);
  const valued = valuePositions(book.positions(), date, ctx);
  return { point: aggregateValued(date, valued), valued, warnings: book.warnings };
}

/** Earliest tradeDate in the ledger, or null when empty. */
export function earliestDate(transactions: readonly Transaction[]): IsoDate | null {
  let min: IsoDate | null = null;
  for (const t of transactions) if (min === null || t.tradeDate < min) min = t.tradeDate;
  return min;
}
