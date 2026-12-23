// Time-weighted return: the window is cut into sub-periods at every day with an external flow, each
// sub-period's return is measured on the money that was actually in the scope, and the returns are
// chain-linked. The size and timing of the money moved in and out do not change the result.
//
// VALUATION POINTS come from the engine: `value` is the scope at the end of the point's date (the same
// valuation net worth uses, at cost before a first price). On a day with flows the caller also
// supplies `before`: the holdings the scope carried into that day, valued at that day's prices, i.e. the
// scope immediately before the day's flows (context.ts `scopeSeries` with flow days). Flows are placed at
// the close of their day, after the market has moved the holdings already there:
//
//   up to the flows   a = before / V_prev
//   the flows         b = (V + out) / (before + in)
//
// `in` / `out` are the day's gross money into / out of the scope (portfolio perspective; flows arrive in
// the investor convention of xirr.ts, contribution negative). `b` is exactly 1 when the money is worth at
// the close what it cost (cash, a fund bought at that day's NAV, a sale at the close); otherwise it holds
// what the flow itself made or lost: a trade away from the close, fees, income paid out.
//
// A point with flows but no `before` (a caller that did not value the flow day) is read as if the money
// moved right after the previous point (before = V_prev). That is coarser; the Returns page never uses it.
//
// Nothing in the scope means nothing to earn on: a sub-period that starts at zero is not measured, so a
// holding sold to zero and bought again skips the empty stretch. Income that arrives once the scope is
// empty (a dividend paid after the sale) is added to the close of the last measured sub-period. A value
// that turns negative (a ledger gap, not a return) skips that sub-period and is counted; nothing is
// floored. Decimal throughout.

import { ONE, ZERO, D, type Dec } from "@/core/model/decimal";
import { daysBetween, type IsoDate } from "@/core/model/dates";
import { t } from "@/strings";
import type { SeriesPoint } from "./context";
import type { CashFlow } from "./xirr";

export { periodRange, sampleDates, PERIOD_KINDS, type PeriodKind, type PeriodRange } from "./periods";

export interface TwrResult {
  /** Growth factor minus one over the whole series, null when no sub-period could be measured. */
  cumulative: Dec | null;
  /**
   * (1 + cumulative)^(365/measuredDays) - 1; null when cumulative is null or no day was measured. Over the days the scope
   * held something, not the whole window: ten weeks' gain spread over a three-year window would read as less than was earned.
   */
  annualised: Dec | null;
  days: number;
  /** Days inside the sub-periods that were chain-linked: the stretch the return was earned over. */
  measuredDays: number;
  /** Sub-periods chain-linked (a flow day counts two: up to its flows, and the flows to the close). */
  subPeriods: number;
  /**
   * Sub-periods with something in them that could not be measured: value that appeared with nothing at
   * the start (no flow behind it), a negative value, or income with no earlier sub-period to belong to.
   * Stretches where the scope is simply empty are neither measured nor skipped.
   */
  skipped: number;
  /** Growth-of-one index at each series point, for charting. */
  growth: { date: IsoDate; index: Dec }[];
  reason: string | null;
}

const byDate = <T extends { date: IsoDate }>(x: T, y: T): number => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0);

/**
 * Whether two consecutive points (and the second's value before its flows) leave out different holdings. Points without the
 * keys (built by hand) fall back to the count: any left out is a difference.
 */
function leavesOutOtherHoldings(prev: SeriesPoint, cur: SeriesPoint): boolean {
  const keyed = (p: SeriesPoint): boolean => p.unpricedKeys !== undefined || p.unpricedBeforeKeys !== undefined || (p.unpriced ?? 0) === 0;
  if (!keyed(prev) || !keyed(cur)) return (prev.unpriced ?? 0) > 0 || (cur.unpriced ?? 0) > 0;
  const at = (k: string | undefined): string => k ?? "";
  const end = at(cur.unpricedKeys);
  const before = cur.unpricedBeforeKeys !== undefined || cur.before !== undefined ? at(cur.unpricedBeforeKeys) : end;
  return at(prev.unpricedKeys) !== before || before !== end;
}

export function twr(series: readonly SeriesPoint[], flows: readonly CashFlow[]): TwrResult {
  const pts = [...series].sort(byDate);
  const empty = (reason: string): TwrResult => ({ cumulative: null, annualised: null, days: 0, measuredDays: 0, subPeriods: 0, skipped: 0, growth: [], reason });
  if (pts.length < 2) return empty(t("returns.reasons.oneValue"));

  const sorted = flows.filter((f) => !f.amount.isZero()).sort(byDate);
  let fi = 0;
  while (fi < sorted.length && sorted[fi]!.date <= pts[0]!.date) fi++; // flows on/before the first point are in its value

  const st = {
    index: ONE,
    measured: 0,
    measuredDays: 0,
    skipped: 0,
    /** Money at the close of the last measured sub-period (its numerator); late income is added to it. */
    lastClose: null as Dec | null,
  };
  /** `days`: the days this sub-period runs over (none for the flows at a day's close). */
  const link = (start: Dec, end: Dec, days = 0): void => {
    if (start.gt(0) && !end.isNeg()) {
      st.index = st.index.times(end).div(start);
      st.measured++;
      st.measuredDays += days;
      st.lastClose = end;
    } else if (!start.isZero() || !end.isZero()) {
      st.skipped++;
      st.lastClose = null;
    }
  };

  const growth: { date: IsoDate; index: Dec }[] = [{ date: pts[0]!.date, index: ONE }];
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1]!;
    const cur = pts[i]!;
    let inflow = ZERO;
    let outflow = ZERO;
    let income = ZERO;
    while (fi < sorted.length && sorted[fi]!.date <= cur.date) {
      const a = sorted[fi]!.amount;
      if (a.isNeg()) inflow = inflow.minus(a);
      else {
        outflow = outflow.plus(a);
        if (sorted[fi]!.income) income = income.plus(a);
      }
      fi++;
    }
    // a point that leaves out a holding it could not value (no exchange rate that day) is not the scope's value: a sub-period
    // whose ends leave out different holdings is not measured, and is counted, where linking it would read the missing holding
    // as lost or found. The same holding left out at both ends (a free entitlement no feed prices) leaves the rest measurable.
    if (leavesOutOtherHoldings(prev, cur)) {
      st.skipped++;
      st.lastClose = null;
      growth.push({ date: cur.date, index: st.index });
      continue;
    }
    const span = daysBetween(prev.date, cur.date);
    // income paid out of a scope that held nothing at the start of the day belongs to the last period that held the holding,
    // even when the holding is bought again the same day: give it to that period first, then measure the rest of the day
    if (income.gt(0) && (cur.before ?? prev.value).isZero() && st.lastClose !== null && st.lastClose.gt(0)) {
      const grown = st.lastClose.plus(income);
      st.index = st.index.times(grown).div(st.lastClose);
      st.lastClose = grown;
      outflow = outflow.minus(income);
      if (inflow.isZero() && outflow.isZero()) {
        if (!cur.value.isZero()) st.skipped++;
        growth.push({ date: cur.date, index: st.index });
        continue;
      }
    }

    if (inflow.isZero() && outflow.isZero()) {
      link(prev.value, cur.value, span);
    } else {
      const before = cur.before ?? prev.value;
      if (cur.before !== undefined) link(prev.value, before, span);
      const base = before.plus(inflow);
      if (base.gt(0)) {
        link(base, cur.value.plus(outflow), cur.before !== undefined ? 0 : span);
      } else if (before.isZero() && inflow.isZero()) {
        // Money out of an empty scope: income paid after the holding was sold. It belongs to the last
        // sub-period that held something; with none in the window it cannot be measured.
        const close = st.lastClose;
        if (close !== null && close.gt(0)) {
          const grown = close.plus(outflow);
          st.index = st.index.times(grown).div(close);
          st.lastClose = grown;
        } else {
          st.skipped++;
        }
        if (!cur.value.isZero()) st.skipped++; // value that appeared with nothing behind it
      } else {
        link(base, cur.value.plus(outflow)); // a negative scope: counted as skipped
      }
    }
    growth.push({ date: cur.date, index: st.index });
  }

  const { index, measured, measuredDays, skipped } = st;
  const days = daysBetween(pts[0]!.date, pts[pts.length - 1]!.date);
  if (measured === 0) return { ...empty(t("returns.reasons.nothingInvested")), days, skipped, growth };
  const annualised = measuredDays <= 0 ? null : index.isZero() ? D(-1) : index.pow(D(365).div(measuredDays)).minus(1);
  return {
    cumulative: index.minus(1),
    annualised,
    days,
    measuredDays,
    subPeriods: measured,
    skipped,
    growth,
    reason: null,
  };
}
