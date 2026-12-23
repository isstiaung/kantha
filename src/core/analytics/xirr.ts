// Money-weighted return: the annualised rate at which the cash flows discount to zero (spreadsheet XIRR).
// Day count ACT/365, compounding (1+r)^(days/365). Pure TS.
//
// Sign convention (investor perspective, same as Excel/Sheets XIRR): money the investor pays in is
// NEGATIVE, money the investor receives (and the terminal value) is POSITIVE. flows.ts produces flows
// in this convention, so results can be checked against a spreadsheet row-for-row.
//
// The solver works in JS numbers (a root-finder on a smooth function does not need 40 digits) and
// returns a Decimal at the boundary. Degenerate inputs return `{ rate: null, reason }` rather than NaN.

import { D, type Dec } from "@/core/model/decimal";
import { daysBetween, type IsoDate } from "@/core/model/dates";
import { t } from "@/strings";

export interface CashFlow {
  date: IsoDate;
  /** Investor perspective: contributions negative, receipts positive. */
  amount: Dec;
  /** Income paid out of the scope (a dividend, interest): the TWR gives it to the period that held the holding. */
  income?: boolean;
}

export type XirrResult = { rate: Dec; iterations: number } | { rate: null; reason: string };

export interface XirrOptions {
  /** Starting rate for Newton, default 0.1 (10%/yr). */
  guess?: number;
  /** Convergence on |NPV| relative to the sum of absolute flows, default 1e-10. */
  tolerance?: number;
  maxIterations?: number;
}

/** Sum flows that fall on the same date, drop zeros, sort ascending. */
export function collapseByDate(flows: readonly CashFlow[]): CashFlow[] {
  const byDate = new Map<IsoDate, Dec>();
  for (const f of flows) {
    if (f.amount.isZero()) continue;
    const cur = byDate.get(f.date);
    byDate.set(f.date, cur ? cur.plus(f.amount) : f.amount);
  }
  return [...byDate.entries()]
    .filter(([, a]) => !a.isZero())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, amount]) => ({ date, amount }));
}

/** Rates to probe for a sign change in NPV, from -99.99%/yr to 100,000,000%/yr. */
// down to −99.999999…%: a month-old holding down 60% annualises to about −99.9986%
const BRACKET_GRID = [-0.99999999999, -0.999999999, -0.9999999, -0.99999, -0.9999, -0.999, -0.99, -0.9, -0.7, -0.5, -0.3, -0.1, 0, 0.1, 0.25, 0.5, 1, 2, 5, 10, 100, 1e3, 1e4, 1e6];

/** Why no rate could be had, as a page says it. */
const WHY = {
  noMoney: (): string => t("returns.reasons.noMoney"),
  oneDay: (): string => t("returns.reasons.oneDay"),
  oneWay: (): string => t("returns.reasons.oneWay"),
  noRateFits: (): string => t("returns.reasons.noRateFits"),
  notWorkedOut: (): string => t("returns.reasons.notWorkedOut"),
};

export function xirr(flows: readonly CashFlow[], opts: XirrOptions = {}): XirrResult {
  const pts = collapseByDate(flows);
  if (pts.length === 0) return { rate: null, reason: WHY.noMoney() };
  if (pts.length === 1) return { rate: null, reason: WHY.oneDay() };
  const first = pts[0]!;
  const t = pts.map((p) => daysBetween(first.date, p.date) / 365);
  const a = pts.map((p) => p.amount.toNumber());
  const hasPos = a.some((x) => x > 0);
  const hasNeg = a.some((x) => x < 0);
  if (!hasPos || !hasNeg) return { rate: null, reason: WHY.oneWay() };

  const scale = a.reduce((acc, x) => acc + Math.abs(x), 0);
  const tol = (opts.tolerance ?? 1e-10) * scale;
  const maxIter = opts.maxIterations ?? 200;

  const npv = (r: number): number => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i]! * Math.pow(1 + r, -t[i]!);
    return s;
  };
  const dnpv = (r: number): number => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += -t[i]! * a[i]! * Math.pow(1 + r, -t[i]! - 1);
    return s;
  };

  // Bracket: walk the grid, keep the sign change nearest the guess (NPV may have several roots when
  // flows alternate sign; the one nearest a sane rate is the meaningful one).
  const guess = opts.guess ?? 0.1;
  let lo = NaN;
  let hi = NaN;
  let flo = NaN;
  let best = Infinity;
  let prevR = NaN;
  let prevF = NaN;
  for (const r of BRACKET_GRID) {
    const f = npv(r);
    if (!Number.isFinite(f)) continue;
    if (f === 0) return { rate: D(r), iterations: 0 };
    if (Number.isFinite(prevF) && Math.sign(prevF) !== Math.sign(f)) {
      const dist = Math.min(Math.abs(prevR - guess), Math.abs(r - guess));
      if (dist < best) {
        best = dist;
        lo = prevR;
        hi = r;
        flo = prevF;
      }
    }
    prevR = r;
    prevF = f;
  }
  if (!Number.isFinite(lo)) return { rate: null, reason: WHY.noRateFits() };

  // Hybrid: Newton steps while they stay inside the bracket and shrink it, bisection otherwise.
  let r = guess > lo && guess < hi ? guess : (lo + hi) / 2;
  for (let i = 1; i <= maxIter; i++) {
    const f = npv(r);
    if (Math.abs(f) <= tol) return { rate: D(r), iterations: i };
    if (Math.sign(f) === Math.sign(flo)) {
      lo = r;
      flo = f;
    } else {
      hi = r;
    }
    if (hi - lo <= 1e-14 * Math.max(1, Math.abs(r))) return { rate: D(r), iterations: i };
    const d = dnpv(r);
    const newton = d !== 0 ? r - f / d : NaN;
    r = Number.isFinite(newton) && newton > lo && newton < hi ? newton : (lo + hi) / 2;
  }
  return { rate: null, reason: WHY.notWorkedOut() };
}
