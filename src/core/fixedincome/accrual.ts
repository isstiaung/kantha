// Accrual engine for FDs and bonds.
// Pure functions over FixedIncomeTerms; day counts are actual/365, the Indian bank
// convention for broken periods. Compounding FDs compound once per completed period
// at rate/n and earn simple interest for the stub to the valuation date.
//
// Unit model (price series feeds the engine's PriceIndex):
//   FD    quantity 1, price = value of the whole deposit on the date.
//   Bond  quantity = units held, price per unit = face value + accrued coupon per unit
//         (no market quote is available; a VALUATION row overrides when a statement has one).

import type { Instrument, Price } from "@/core/db/schema";
import { D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, maxDate, minDate, type IsoDate } from "@/core/model/dates";
import type { Compounding, CouponFrequency, FixedIncomeTerms, Payout } from "./terms";
import { termsOf } from "./terms";

const DAYS_IN_YEAR = 365;
const HUNDRED = D(100);

type PeriodFrequency = Exclude<Compounding, "simple"> | Exclude<Payout, "cumulative" | "at_maturity"> | Exclude<CouponFrequency, "at_maturity">;

export function monthsPerPeriod(freq: PeriodFrequency): number {
  switch (freq) {
    case "monthly":
      return 1;
    case "quarterly":
      return 3;
    case "half_yearly":
      return 6;
    case "yearly":
      return 12;
  }
}

export function periodsPerYear(freq: PeriodFrequency): number {
  return 12 / monthsPerPeriod(freq);
}

/** Add calendar months, clamping the day to the target month's length (31 Jan + 1m = 28/29 Feb). */
export function addMonths(iso: IsoDate, n: number): IsoDate {
  const y = +iso.slice(0, 4);
  const m = +iso.slice(5, 7) - 1;
  const d = +iso.slice(8, 10);
  const target = new Date(Date.UTC(y, m + n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/** Actual/365 year fraction between two dates (0 when b ≤ a). */
export function yearFraction(a: IsoDate, b: IsoDate): Dec {
  const days = daysBetween(a, b);
  return days <= 0 ? ZERO : D(days).div(DAYS_IN_YEAR);
}

/** Period-end dates strictly after `start` and ≤ `end`, stepping `months` from `start`. */
export function periodEnds(start: IsoDate, end: IsoDate, months: number): IsoDate[] {
  const out: IsoDate[] = [];
  for (let k = 1; ; k++) {
    const d = addMonths(start, k * months);
    if (d > end) break;
    out.push(d);
  }
  return out;
}

/** The payout cadence as a period frequency, or null when interest stays in the deposit. */
function payoutFrequency(payout: Payout): Exclude<Payout, "cumulative" | "at_maturity"> | null {
  return payout === "cumulative" || payout === "at_maturity" ? null : payout;
}

function rateFraction(pct: Dec): Dec {
  return pct.div(HUNDRED);
}

// -- FDs ---------------------------------------------------------------------

/**
 * Value of the whole deposit on `date`:
 *  - before start: principal (nothing accrued yet);
 *  - on/after maturity: the maturity value (capped);
 *  - cumulative + periodic compounding: principal × (1 + r/n)^completed periods, then simple interest for the stub;
 *  - cumulative + simple: principal × (1 + r × t);
 *  - non-cumulative payouts: principal + simple interest since the last payout date (interest paid out is cash, not deposit).
 */
export function fdValueOn(t: FixedIncomeTerms, date: IsoDate): Dec {
  if (date <= t.startDate) return t.principal;
  const d = minDate(date, t.maturityDate);
  const r = rateFraction(t.rate);

  const payoutFreq = payoutFrequency(t.payout);
  if (payoutFreq) {
    const months = monthsPerPeriod(payoutFreq);
    const paid = periodEnds(t.startDate, d, months);
    const last = paid[paid.length - 1] ?? t.startDate;
    return t.principal.times(ONE.plus(r.times(yearFraction(last, d))));
  }
  if (t.compounding === "simple") {
    return t.principal.times(ONE.plus(r.times(yearFraction(t.startDate, d))));
  }
  const months = monthsPerPeriod(t.compounding);
  const perPeriod = ONE.plus(r.div(periodsPerYear(t.compounding)));
  const completed = periodEnds(t.startDate, d, months);
  let value = t.principal.times(perPeriod.pow(completed.length));
  const lastEnd = completed[completed.length - 1] ?? t.startDate;
  if (lastEnd < d) value = value.times(ONE.plus(r.times(yearFraction(lastEnd, d))));
  return value;
}

/** Interest payout schedule of a non-cumulative FD: `amount` is the whole deposit's payout per period. */
export function fdPayoutSchedule(t: FixedIncomeTerms): { date: IsoDate; amount: Dec }[] {
  const freq = payoutFrequency(t.payout);
  if (!freq) return [];
  const months = monthsPerPeriod(freq);
  const per = t.principal.times(rateFraction(t.rate)).div(periodsPerYear(freq));
  return periodEnds(t.startDate, t.maturityDate, months).map((date) => ({ date, amount: per }));
}

// -- Bonds -------------------------------------------------------------------

function couponParams(t: FixedIncomeTerms): { face: Dec; rate: Dec; freq: Exclude<CouponFrequency, "at_maturity"> | null } {
  const face = t.faceValue ?? t.principal;
  const rate = rateFraction(t.couponRate ?? t.rate);
  const f = t.couponFrequency ?? "yearly";
  return { face, rate, freq: f === "at_maturity" ? null : f };
}

/** Coupon dates and amount per unit (face × coupon rate ÷ periods per year). "at_maturity" pays one coupon at maturity. */
export function couponSchedule(t: FixedIncomeTerms): { date: IsoDate; amountPerUnit: Dec }[] {
  const { face, rate, freq } = couponParams(t);
  if (rate.isZero()) return [];
  if (!freq) return [{ date: t.maturityDate, amountPerUnit: face.times(rate).times(yearFraction(t.startDate, t.maturityDate)) }];
  const per = face.times(rate).div(periodsPerYear(freq));
  const dates = periodEnds(t.startDate, t.maturityDate, monthsPerPeriod(freq));
  const schedule = dates.map((date) => ({ date, amountPerUnit: per }));
  // A maturity that is not on a coupon date pays the accrued stub with the principal.
  const last = dates[dates.length - 1] ?? t.startDate;
  if (last < t.maturityDate) schedule.push({ date: t.maturityDate, amountPerUnit: face.times(rate).times(yearFraction(last, t.maturityDate)) });
  return schedule;
}

/** Accrued coupon per unit since the last coupon date (0 on a coupon date itself and after maturity). */
export function bondAccruedOn(t: FixedIncomeTerms, date: IsoDate): Dec {
  if (date <= t.startDate || date >= t.maturityDate) return ZERO;
  const { face, rate, freq } = couponParams(t);
  if (rate.isZero()) return ZERO;
  let last = t.startDate;
  if (freq) {
    const paid = periodEnds(t.startDate, date, monthsPerPeriod(freq));
    last = paid[paid.length - 1] ?? t.startDate;
  }
  return face.times(rate).times(yearFraction(last, date));
}

/** Per-unit value of a bond: face value plus accrued coupon. */
export function bondValueOn(t: FixedIncomeTerms, date: IsoDate): Dec {
  const face = t.faceValue ?? t.principal;
  return face.plus(bondAccruedOn(t, date));
}

// -- Common ------------------------------------------------------------------

/**
 * Cash per unit on the maturity date: the FD's compounded value (or principal for payout FDs) / the
 * bond's face, plus any payout or coupon that falls on that same day.
 */
export function maturityValue(t: FixedIncomeTerms): Dec {
  const principal = t.kind === "fd" ? fdValueOn(t, t.maturityDate) : (t.faceValue ?? t.principal);
  const sameDay = (t.kind === "fd" ? fdPayoutSchedule(t).map((p) => ({ date: p.date, amount: p.amount })) : couponSchedule(t).map((c) => ({ date: c.date, amount: c.amountPerUnit })))
    .filter((e) => e.date === t.maturityDate)
    .reduce((sum, e) => sum.plus(e.amount), ZERO);
  return principal.plus(sameDay);
}

/** Per-unit value on a date under the unit model above. */
export function unitValueOn(t: FixedIncomeTerms, date: IsoDate): Dec {
  return t.kind === "fd" ? fdValueOn(t, date) : bondValueOn(t, date);
}

export interface NextEvent {
  date: IsoDate;
  kind: "coupon" | "payout" | "maturity";
  /** Cash per unit on that date (coupon/payout), or the per-unit maturity value. */
  amountPerUnit: Dec;
}

/** The next cash event strictly after `date`: a coupon/payout, else maturity; null once matured. */
export function nextEventAfter(t: FixedIncomeTerms, date: IsoDate): NextEvent | null {
  if (date >= t.maturityDate) return null;
  const upcoming =
    t.kind === "fd"
      ? fdPayoutSchedule(t).map((p) => ({ date: p.date, kind: "payout" as const, amountPerUnit: p.amount }))
      : couponSchedule(t).map((c) => ({ date: c.date, kind: "coupon" as const, amountPerUnit: c.amountPerUnit }));
  const next = upcoming.find((e) => e.date > date && e.date < t.maturityDate);
  if (next) return next;
  // The maturity event carries the principal/face plus whatever coupon or payout falls on that day.
  return { date: t.maturityDate, kind: "maturity", amountPerUnit: maturityValue(t) };
}

/**
 * Daily per-unit price rows for the engine's PriceIndex, clamped to the term and
 * rounded to the paisa. Writing to maturity up front keeps the series fresh every
 * day without a nightly job; `source` tells the market layer not to overwrite it.
 */
export function accrualPriceSeries(instrument: Pick<Instrument, "id" | "kind" | "identifiers" | "currency">, from: IsoDate, to: IsoDate): Price[] {
  const t = termsOf(instrument);
  if (!t) return [];
  return accrualPriceSeriesFor(t, instrument.id, instrument.currency, from, to);
}

export function accrualPriceSeriesFor(t: FixedIncomeTerms, instrumentId: string, currency: string, from: IsoDate, to: IsoDate): Price[] {
  const start = maxDate(from, t.startDate);
  const end = minDate(to, t.maturityDate);
  const out: Price[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    out.push({ instrumentId, date: d, price: unitValueOn(t, d).toDecimalPlaces(2), currency, source: "accrual" });
  }
  return out;
}
