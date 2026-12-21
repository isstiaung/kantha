// Shared, memoised plumbing for the analytics modules: engine indexes built once, transactions sorted
// once, valuations cached per date, and a single position-book sweep that yields a value series for
// many scopes at the same time. Pure TS: no DB, no Tauri, no DOM.

import type { Transaction } from "@/core/db/schema";
import { ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, type IsoDate } from "@/core/model/dates";
import { cashKey, PositionBook, sortTransactions } from "@/core/engine/positions";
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
        const book = new PositionBook(ctx.fx);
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
  /**
   * Of those, the ones that have a value in their own currency but no exchange rate to INR for the date, and their keys
   * sorted and joined ("" when none): `valueInr` leaves out something it knows is there. A holding nothing values at all (a
   * free entitlement no feed prices) is worth nothing to the valuation on every day alike and is not among them.
   */
  noRate: number;
  noRateKeys: string;
  /** In-scope holdings counted at what was paid for them, no price or valuation existing yet on the date, and their sum. */
  atCost: number;
  atCostInr: Dec;
  /** In-scope holdings counted at a price or valuation older than the staleness window allows on the date, and their sum. */
  stale: number;
  staleInr: Dec;
  /** Of `stale`, those converted at an exchange rate older than the window allows (their price may be current), and their sum. */
  oldRate: number;
  oldRateInr: Dec;
}

/** INR value of the in-scope positions among `valued`. */
export function scopeValue(valued: readonly ValuedPosition[], scope: Scope): ScopeValue {
  let valueInr = ZERO;
  let unpriced = 0;
  const missing: string[] = [];
  let oldRate = 0;
  let oldRateInr = ZERO;
  let atCost = 0;
  let atCostInr = ZERO;
  let stale = 0;
  let staleInr = ZERO;
  for (const v of valued) {
    if (!valuedInScope(v, scope)) continue;
    if (v.valueInr === null) {
      unpriced++;
      if (v.valueNative !== null) missing.push(v.position.key);
      continue;
    }
    if (v.fxStale) {
      oldRate++;
      oldRateInr = oldRateInr.plus(v.valueInr);
    }
    valueInr = valueInr.plus(v.valueInr);
    if (v.atCost) {
      atCost++;
      atCostInr = atCostInr.plus(v.valueInr);
    } else if (v.stale) {
      stale++;
      staleInr = staleInr.plus(v.valueInr);
    }
  }
  return { valueInr, unpriced, noRate: missing.length, noRateKeys: missing.sort().join("\n"), atCost, atCostInr, stale, staleInr, oldRate, oldRateInr };
}

export interface SeriesPoint {
  date: IsoDate;
  /** Scope value at the end of `date`. */
  value: Dec;
  /**
   * Only on a day with external flows into or out of the scope: what the scope held at the end of the
   * previous day, valued at this date's prices, i.e. the scope immediately before the day's flows (twr.ts).
   */
  before?: Dec;
  /**
   * In-scope positions that have a value in their own currency but no exchange rate to INR at this point (`ScopeValue.noRate`):
   * `value` leaves them out, so it is not the scope's value and a return measured to or from it is not a return. A holding
   * nothing values on any day is worth nothing alike at both ends and is not counted here.
   */
  unpriced?: number;
  /**
   * Which positions `value` leaves out (sorted keys, joined), and on a flow day which ones `before` leaves out. A sub-period
   * whose two ends leave out different holdings (a rate missing on one day only, a holding that has none selling) is not a
   * return; one that leaves out the same holding at both ends (a free entitlement nothing prices) measures the rest (twr.ts).
   */
  unpricedKeys?: string;
  unpricedBeforeKeys?: string;
}

/**
 * The book as it stood before `date`'s transactions, valued on `date`. An account valued as a whole is
 * rolled forward by its external cash through `date` (valuation.ts), so that day's own cash is taken back
 * out here; a valuation dated `date` is an end-of-day figure and already holds it.
 */
function valueBeforeFlows(a: AnalyticsContext, book: PositionBook, date: IsoDate): ValuedPosition[] {
  const valued = valuePositions(book.positions(), date, a.ctx);
  const dayBefore = addDays(date, -1);
  return valued.map((v) => {
    if (!v.accountLevel || v.valueNative === null) return v;
    const sameDay = a.ctx.cashFlows.netBetween(v.position.accountId, v.currency, dayBefore, date);
    if (sameDay.isZero()) return v;
    const valueNative = v.valueNative.minus(sameDay);
    const rate = v.currency === a.ctx.baseCurrency ? ONE : a.ctx.fx.rate(v.currency, a.ctx.baseCurrency, date);
    return { ...v, valueNative, valueInr: rate === null ? null : valueNative.times(rate) };
  });
}

/**
 * Value series for several scopes over `dates` (sorted ascending internally), from one incremental sweep
 * of the ledger. Returned in the same order as `scopes`.
 *
 * With `flowDays` (one set per scope, the days that scope has external flows), each scope's series also
 * gets a point on every one of its flow days carrying `before`, which a time-weighted return needs to cut
 * the window at the flow (twr.ts). The extra points are valued by the same engine call as the others.
 */
export function scopeSeries(
  a: AnalyticsContext,
  scopes: readonly Scope[],
  dates: readonly IsoDate[],
  flowDays?: readonly ReadonlySet<IsoDate>[],
  /** Per scope, the rows that are its own external flows: `before` holds every other row of the day (a split, a dividend, a transfer inside the scope). */
  flowTxns?: readonly ReadonlySet<string>[],
): SeriesPoint[][] {
  const out: SeriesPoint[][] = scopes.map(() => []);
  const sample = new Set(dates);
  const all = new Set(dates);
  for (const days of flowDays ?? []) for (const d of days) all.add(d);
  const book = new PositionBook(a.ctx.fx);
  let i = 0;
  const applyThrough = (date: IsoDate, inclusive: boolean): void => {
    while (i < a.txns.length) {
      const t = a.txns[i];
      if (!t || t.tradeDate > date || (!inclusive && t.tradeDate === date)) break;
      book.apply(t);
      i++;
    }
  };
  for (const date of [...all].sort()) {
    const flowing = scopes.map((_, k) => flowDays?.[k]?.has(date) ?? false);
    // `before` of a scope: the day with every row applied except that scope's own external flows (a split, a bonus, a
    // demerger's arrival, a dividend, a sale or a transfer inside the scope is not money arriving from outside it). A purchase
    // goes in when its account's own cash could pay for it without the day's incoming money; one only that money pays for
    // stays with the flows
    const beforeOf = new Map<number, ValuedPosition[]>();
    if (flowing.includes(true)) {
      applyThrough(date, false);
      const day: Transaction[] = [];
      for (let j = i; j < a.txns.length && a.txns[j]!.tradeDate === date; j++) day.push(a.txns[j]!);
      const applyBefore = (b: PositionBook, t: Transaction): void => {
        if (t.type === "BUY") {
          const cash = b.get(cashKey(t.accountId, t.currency))?.quantity ?? ZERO;
          if (cash.lt(t.amount.plus(t.fees).plus(t.taxes))) return;
        }
        b.apply(t);
      };
      const own = (k: number) => flowTxns?.[k] ?? new Set<string>();
      const anyFlow = new Set<string>();
      scopes.forEach((_, k) => {
        if (flowing[k]) for (const id of own(k)) anyFlow.add(id);
      });
      // rows that are nobody's flow, applied once; then each scope adds the day's other scopes' flows that are not its own
      const common = book.clone();
      for (const t of day) if (!anyFlow.has(t.id)) applyBefore(common, t);
      const commonValued = valueBeforeFlows(a, common, date);
      scopes.forEach((_, k) => {
        if (!flowing[k]) return;
        const extra = day.filter((t) => anyFlow.has(t.id) && !own(k).has(t.id));
        if (extra.length === 0) {
          beforeOf.set(k, commonValued);
          return;
        }
        const mine = common.clone();
        for (const t of extra) applyBefore(mine, t);
        beforeOf.set(k, valueBeforeFlows(a, mine, date));
      });
    }
    applyThrough(date, true);
    const valued = valuePositions(book.positions(), date, a.ctx);
    scopes.forEach((scope, k) => {
      const flows = flowing[k] === true;
      if (!flows && !sample.has(date)) return;
      const at = scopeValue(valued, scope);
      const point: SeriesPoint = { date, value: at.valueInr };
      const before = beforeOf.get(k);
      const carried = flows && before ? scopeValue(before, scope) : null;
      if (carried) point.before = carried.valueInr;
      if (at.noRate + (carried?.noRate ?? 0) > 0) point.unpriced = at.noRate + (carried?.noRate ?? 0);
      if (at.noRateKeys !== "") point.unpricedKeys = at.noRateKeys;
      if (carried && carried.noRateKeys !== "") point.unpricedBeforeKeys = carried.noRateKeys;
      out[k]?.push(point);
    });
  }
  return out;
}
