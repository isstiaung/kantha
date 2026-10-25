// Shared, memoised plumbing for the analytics modules: engine indexes built once, transactions sorted
// once, valuations cached per date, and a single position-book sweep that yields a value series for
// many scopes at the same time. Pure TS: no DB, no Tauri, no DOM.

import type { Transaction } from "@/core/db/schema";
import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { PositionBook, sortTransactions } from "@/core/engine/positions";
import { earliestDate } from "@/core/engine/networth";
import {
  ValuationMemo,
  buildValuationContext,
  valuePositions,
  type EngineInput,
  type ValuationContext,
  type ValuedPosition,
} from "@/core/engine/valuation";
import { valuedInScope, type Scope } from "./scope";

export interface AnalyticsContext {
  readonly input: EngineInput;
  /** Engine indexes (prices, FX, valuations, account/instrument maps). */
  readonly ctx: ValuationContext;
  /** Ledger in canonical order (positions.ts `compareTransactions`). */
  readonly txns: readonly Transaction[];
  /** Earliest tradeDate in the ledger, or null when empty. */
  readonly earliest: IsoDate | null;
  /** Every position valued at end of `date`; memoised per date. */
  valuedAt(date: IsoDate): ValuedPosition[];
}

export function buildAnalytics(input: EngineInput): AnalyticsContext {
  const ctx = buildValuationContext(input);
  // Classification and price×quantity are cached per position key; valid for every sweep over this input.
  ctx.memo = new ValuationMemo();
  const txns = sortTransactions(input.transactions);
  const cache = new Map<IsoDate, ValuedPosition[]>();
  return {
    input,
    ctx,
    txns,
    earliest: earliestDate(input.transactions),
    valuedAt(date) {
      let v = cache.get(date);
      if (!v) {
        const book = new PositionBook();
        for (const t of txns) {
          if (t.tradeDate > date) break;
          book.apply(t);
        }
        v = valuePositions(book.positions(), date, ctx);
        cache.set(date, v);
      }
      return v;
    },
  };
}

export interface ScopeValue {
  valueInr: Dec;
  /** In-scope positions with no INR value; the total is understated by whatever they are worth. */
  unpriced: number;
}

/** INR value of the in-scope positions among `valued`. */
export function scopeValue(valued: readonly ValuedPosition[], scope: Scope): ScopeValue {
  let valueInr = ZERO;
  let unpriced = 0;
  for (const v of valued) {
    if (!valuedInScope(v, scope)) continue;
    if (v.valueInr === null) unpriced++;
    else valueInr = valueInr.plus(v.valueInr);
  }
  return { valueInr, unpriced };
}

export interface SeriesPoint {
  date: IsoDate;
  value: Dec;
}

/**
 * Value series for several scopes over `dates` (sorted ascending internally), from one incremental sweep
 * of the ledger. Returned in the same order as `scopes`.
 */
export function scopeSeries(a: AnalyticsContext, scopes: readonly Scope[], dates: readonly IsoDate[]): SeriesPoint[][] {
  const out: SeriesPoint[][] = scopes.map(() => []);
  const book = new PositionBook();
  let i = 0;
  for (const date of [...dates].sort()) {
    while (i < a.txns.length) {
      const t = a.txns[i];
      if (!t || t.tradeDate > date) break;
      book.apply(t);
      i++;
    }
    const valued = valuePositions(book.positions(), date, a.ctx);
    scopes.forEach((scope, k) => {
      out[k]?.push({ date, value: scopeValue(valued, scope).valueInr });
    });
  }
  return out;
}
