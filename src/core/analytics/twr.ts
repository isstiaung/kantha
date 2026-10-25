// Time-weighted return: chain-linked sub-period returns from a value series, with external flows timed
// at the END of the sub-period they fall in:  r_i = (V_i - C_i) / V_{i-1} - 1, where C_i is the net
// contribution in (d_{i-1}, d_i]. Flows arrive in the investor convention of xirr.ts (contribution
// negative), so C_i = -sum(flows). Pure TS; numbers inside, Decimal at the boundary.

import { D, type Dec } from "@/core/model/decimal";
import { daysBetween, type IsoDate } from "@/core/model/dates";
import type { SeriesPoint } from "./context";
import type { CashFlow } from "./xirr";

export { periodRange, sampleDates, PERIOD_KINDS, type PeriodKind, type PeriodRange } from "./periods";

export interface TwrResult {
  /** Growth factor minus one over the whole series, null when no sub-period could be measured. */
  cumulative: Dec | null;
  /** (1 + cumulative)^(365/days) - 1; null when cumulative is null or the series spans no days. */
  annualised: Dec | null;
  days: number;
  subPeriods: number;
  /** Sub-periods skipped because the opening value was zero or negative (nothing to earn a return on). */
  skipped: number;
  /** Growth-of-one index at each series point, for charting. */
  growth: { date: IsoDate; index: Dec }[];
  reason: string | null;
}

export function twr(series: readonly SeriesPoint[], flows: readonly CashFlow[]): TwrResult {
  const pts = [...series].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  const empty = (reason: string): TwrResult => ({ cumulative: null, annualised: null, days: 0, subPeriods: 0, skipped: 0, growth: [], reason });
  if (pts.length < 2) return empty("need at least two valuation points");

  // Net contribution per sub-period, portfolio perspective (+ = money added).
  const sorted = [...flows].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  let fi = 0;
  while (fi < sorted.length && sorted[fi]!.date <= pts[0]!.date) fi++; // flows on/before the first point are in its value

  let index = 1;
  let skipped = 0;
  let measured = 0;
  const growth: { date: IsoDate; index: Dec }[] = [{ date: pts[0]!.date, index: D(1) }];
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1]!;
    const cur = pts[i]!;
    let contribution = 0;
    while (fi < sorted.length && sorted[fi]!.date <= cur.date) {
      contribution -= sorted[fi]!.amount.toNumber();
      fi++;
    }
    const v0 = prev.value.toNumber();
    if (v0 > 0) {
      // A loss bigger than the opening value (possible with end-of-day timing) floors the factor at zero.
      const factor = Math.max(0, (cur.value.toNumber() - contribution) / v0);
      index *= factor;
      measured++;
    } else {
      skipped++;
    }
    growth.push({ date: cur.date, index: D(index) });
  }

  const days = daysBetween(pts[0]!.date, pts[pts.length - 1]!.date);
  if (measured === 0) return { ...empty("no sub-period had a positive opening value"), days, skipped, growth };
  const cumulative = index - 1;
  const annualised = days > 0 && index > 0 ? Math.pow(index, 365 / days) - 1 : days > 0 && index === 0 ? -1 : null;
  return {
    cumulative: D(cumulative),
    annualised: annualised === null ? null : D(annualised),
    days,
    subPeriods: measured,
    skipped,
    growth,
    reason: null,
  };
}
