// Accrual engine for FDs and bonds.
// Pure functions over FixedIncomeTerms. A deposit is valued with its bank's convention:
// "periodic" compounds once per completed period at rate/n and earns simple actual/365 interest
// for the stub; "act_act" earns balance × rate × Σ days/(365|366) per period, compounded. The
// amount due on the maturity date is rounded the way the bank rounds it. Bonds use actual/365.
//
// Unit model (price series feeds the engine's PriceIndex):
//   FD    quantity 1, price = value of the whole deposit on the date.
//   Bond  quantity = units held, price per unit = face value + accrued coupon per unit
//         (no market quote is available; a newer VALUATION wins). Units bought above or below that figure are
//         re-priced at the yield they were bought at when the series is written from the ledger (bondYield.ts).

import type { Instrument, Price } from "@/core/db/schema";
import { D, Decimal, ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, maxDate, minDate, type IsoDate } from "@/core/model/dates";
import type { Compounding, Convention, CouponFrequency, FixedIncomeTerms, MaturityRounding, Payout } from "./terms";
import { conventionOf, institutionConvention, roundingOf, termsOf } from "./terms";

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

function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

/**
 * Year fraction between two dates under a convention: actual/365 ("periodic"), or every day counted as
 * 1/365 or 1/366 according to its own year ("act_act"), so a period spanning 1 Jan splits at it.
 */
export function yearFractionBy(convention: Convention, a: IsoDate, b: IsoDate): Dec {
  if (b <= a) return ZERO;
  if (convention === "periodic") return yearFraction(a, b);
  let total = ZERO;
  let cur = a;
  while (cur < b) {
    const y = +cur.slice(0, 4);
    const nextYear = `${String(y + 1).padStart(4, "0")}-01-01`;
    const end = nextYear < b ? nextYear : b;
    total = total.plus(D(daysBetween(cur, end)).div(isLeapYear(y) ? 366 : 365));
    cur = end;
  }
  return total;
}

/** The amount due at maturity as the bank rounds it to the rupee (half up, or down); unrounded for "none". */
export function roundMaturity(v: Dec, rounding: MaturityRounding): Dec {
  if (rounding === "nearest") return v.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  if (rounding === "down") return v.toDecimalPlaces(0, Decimal.ROUND_DOWN);
  return v;
}

// -- Memo --------------------------------------------------------------------
// A daily series values the same terms on every day of the term. What does not change from day to day
// (period ends, the growth compounded to each, an RD's monthly growth powers, part-period factors) is kept
// here, each computed with exactly the operations a fresh computation uses, so every value is identical to
// computing it afresh; only the repetition goes. Bounded: cleared when it grows large.
const memo = new Map<string, unknown>();

function memoised<T>(key: string, make: () => T): T {
  const hit = memo.get(key);
  if (hit !== undefined) return hit as T;
  if (memo.size > 250_000) memo.clear();
  const v = make();
  memo.set(key, v);
  return v;
}

/** Days since 1970-01-01 of an ISO date (UTC midnight), so day differences are integer subtraction. */
function dayNumber(iso: IsoDate): number {
  return memoised(`dn|${iso}`, () => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000));
}

interface EndList {
  /** Period ends found so far: addMonths(start, k × months) for k = 1, 2, … */
  list: IsoDate[];
  /** The same as day numbers. */
  days: number[];
  /** The end after the last one listed. */
  next: IsoDate;
}

function endList(start: IsoDate, months: number): EndList {
  return memoised<EndList>(`pe|${start}|${months}`, () => ({ list: [], days: [], next: addMonths(start, months) }));
}

/** Extend a list of period ends past `d`. */
function extendEnds(ends: EndList, start: IsoDate, months: number, d: IsoDate): void {
  while (ends.next <= d) {
    ends.list.push(ends.next);
    ends.days.push(dayNumber(ends.next));
    ends.next = addMonths(start, (ends.list.length + 1) * months);
  }
}

/** Period ends from `start` every `months`, listed at least past `d`; returns the list and how many are ≤ d. */
function endsThrough(start: IsoDate, months: number, d: IsoDate): { ends: EndList; count: number } {
  const ends = endList(start, months);
  extendEnds(ends, start, months, d);
  // how many ends are ≤ d (the list is sorted)
  let lo = 0;
  let hi = ends.list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ends.list[mid]! <= d) lo = mid + 1;
    else hi = mid;
  }
  return { ends, count: lo };
}

/** 1 + r × the convention's year fraction from a to b: a part period's growth. */
function partGrowth(convention: Convention, r: Dec, rKey: string, a: IsoDate, b: IsoDate): Dec {
  return memoised(`pg|${convention}|${rKey}|${a}|${b}`, () => ONE.plus(r.times(yearFractionBy(convention, a, b))));
}

/**
 * Growth factor of a lump sum compounding every `months` from `start` to `d` (unrounded). "periodic":
 * (1 + r/n)^completed periods × (1 + r × stub days/365). "act_act": each period (and the stub) multiplies
 * by 1 + r × its actual/actual year fraction.
 */
function compoundGrowth(convention: Convention, r: Dec, start: IsoDate, d: IsoDate, months: number, rKey: string = r.toString()): Dec {
  const { ends, count } = endsThrough(start, months, d);
  const last = count > 0 ? ends.list[count - 1]! : start;
  let g: Dec;
  if (convention === "periodic") {
    g = memoised(`pp|${rKey}|${months}|${count}`, () => ONE.plus(r.div(12 / months)).pow(count));
  } else {
    // the growth to each period end, multiplied period by period from the start
    const prefix = memoised<Dec[]>(`gp|${convention}|${rKey}|${start}|${months}`, () => [ONE]);
    while (prefix.length <= count) {
      const j = prefix.length;
      prefix.push(prefix[j - 1]!.times(partGrowth(convention, r, rKey, j === 1 ? start : ends.list[j - 2]!, ends.list[j - 1]!)));
    }
    g = prefix[count]!;
  }
  if (last < d) g = g.times(partGrowth(convention, r, rKey, last, d));
  return g;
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
  const v = fdValueUnrounded(t, date);
  // the amount due on the maturity date is what the bank pays: rounded its way
  return date >= t.maturityDate && date > t.startDate && !payoutFrequency(t.payout) ? roundMaturity(v, roundingOf(t)) : v;
}

/** `fdValueOn` before the bank's rounding of the maturity amount. */
export function fdValueUnrounded(t: FixedIncomeTerms, date: IsoDate): Dec {
  if (date <= t.startDate) return t.principal;
  const d = minDate(date, t.maturityDate);
  const r = rateFraction(t.rate);
  const convention = conventionOf(t);

  const payoutFreq = payoutFrequency(t.payout);
  if (payoutFreq) {
    const { ends, count } = endsThrough(t.startDate, monthsPerPeriod(payoutFreq), d);
    const last = count > 0 ? ends.list[count - 1]! : t.startDate;
    return t.principal.times(ONE.plus(r.times(yearFractionBy(convention, last, d))));
  }
  if (t.compounding === "simple") {
    return t.principal.times(ONE.plus(r.times(yearFractionBy(convention, t.startDate, d))));
  }
  return t.principal.times(compoundGrowth(convention, r, t.startDate, d, monthsPerPeriod(t.compounding)));
}

/** Instalment dates of a recurring deposit: `months` monthly instalments from the start date. */
export function rdInstalmentDates(t: FixedIncomeTerms): IsoDate[] {
  return [...instalmentDates(t)];
}

function instalmentDates(t: Pick<FixedIncomeTerms, "startDate" | "months">): readonly IsoDate[] {
  return memoised(`rd|${t.startDate}|${t.months ?? 0}`, () => Array.from({ length: t.months ?? 0 }, (_, i) => addMonths(t.startDate, i)));
}

/** Principal paid in by `date` (instalments due on or before it). */
export function rdPaidPrincipal(t: FixedIncomeTerms, date: IsoDate): Dec {
  const inst = t.instalment ?? ZERO;
  return inst.times(instalmentDates(t).filter((d) => d <= date).length);
}

/**
 * Whole-deposit value of a recurring deposit, capped at maturity and rounded there the bank's way.
 * Every instalment paid by `date` compounds quarterly from its own date. "periodic": the textbook RD
 * formula, (1 + r/4)^(months/3) per instalment (Σ R(1 + r/4)^(j/3) at maturity), a part-month earning
 * the month's growth pro rata by days. "act_act": each instalment is a quarterly act/act deposit.
 */
export function rdValueOn(t: FixedIncomeTerms, date: IsoDate): Dec {
  const v = rdValueUnrounded(t, date);
  return date >= t.maturityDate ? roundMaturity(v, roundingOf(t)) : v;
}

/** `rdValueOn` before the bank's rounding of the maturity amount. */
export function rdValueUnrounded(t: FixedIncomeTerms, date: IsoDate): Dec {
  return rdValuesUnrounded(t, [date])[0]!;
}

/**
 * `rdValueUnrounded` on each of `dates` (ascending), in one pass: each instalment's month count moves forward
 * with the dates instead of being found again every day. Same operations, same values.
 */
function rdValuesUnrounded(t: FixedIncomeTerms, dates: readonly IsoDate[]): Dec[] {
  const inst = t.instalment ?? ZERO;
  if (inst.isZero()) return dates.map(() => ZERO);
  const r = rateFraction(t.rate);
  const rKey = r.toString();
  const convention = conventionOf(t);
  const insts = instalmentDates(t);
  if (convention === "act_act") return actActRdValues(t, inst, r, insts, dates);
  // one month's growth at quarterly compounding: (1 + r/4)^(1/3)
  const perMonth = memoised(`pm|${rKey}`, () => ONE.plus(r.div(4)).pow(D(1).div(3)));
  const powers = memoised<Dec[]>(`ipw|${inst.toString()}|${rKey}`, () => []);
  const power = (k: number) => (powers[k] ??= inst.times(perMonth.pow(k)));
  const factors = memoised(`pfm|${rKey}`, () => new Map<number, Dec>());
  // the part-month's share of the month's growth, by days
  const factor = (days: number, len: number) => {
    const key = days * 1024 + len;
    let f = factors.get(key);
    if (!f) factors.set(key, (f = ONE.plus(perMonth.minus(1).times(days).div(len))));
    return f;
  };
  // per instalment: its monthly anniversaries (index 0 is the instalment date) as day numbers, and how many have passed
  const anniversaries: { iso: IsoDate[]; day: number[] }[] = insts.map((di) => memoised(`an|${di}`, () => ({ iso: [di], day: [dayNumber(di)] })));
  const passed = insts.map(() => 0);
  const ensure = (i: number, k: number) => {
    const a = anniversaries[i]!;
    while (a.iso.length <= k) {
      const next = addMonths(insts[i]!, a.iso.length);
      a.iso.push(next);
      a.day.push(dayNumber(next));
    }
  };
  return dates.map((date) => {
    const d = minDate(date, t.maturityDate);
    const dDay = dayNumber(d);
    let value = ZERO;
    for (let i = 0; i < insts.length; i++) {
      if (insts[i]! > d) break;
      // whole months since the instalment (the last monthly anniversary on or before d), then the part-month by days
      let k = passed[i]!;
      ensure(i, k + 1);
      const a = anniversaries[i]!;
      while (a.day[k + 1]! <= dDay) {
        k++;
        ensure(i, k + 1);
      }
      passed[i] = k;
      let v = power(k);
      const from = a.day[k]!;
      if (from < dDay) v = v.times(factor(dDay - from, a.day[k + 1]! - from));
      value = value.plus(v);
    }
    return value;
  });
}

/**
 * Actual/actual year fraction between two dates given with their day numbers: `yearFractionBy("act_act", a, b)`,
 * the same segments and operations, without parsing the dates again.
 */
function yearFractionOfDays(aDay: number, a: IsoDate, bDay: number): Dec {
  let total = ZERO;
  let cur = aDay;
  let y = +a.slice(0, 4);
  while (cur < bDay) {
    const end = Math.min(dayNumber(`${String(y + 1).padStart(4, "0")}-01-01`), bDay);
    total = total.plus(daysOverYear(end - cur, isLeapYear(y) ? 366 : 365));
    cur = end;
    y++;
  }
  return total;
}

/** n / 365 or n / 366, kept per n: the same division, done once. */
const daysOverYearCache = new Map<number, Dec>();
function daysOverYear(n: number, year: 365 | 366): Dec {
  const key = n * 1000 + year;
  let v = daysOverYearCache.get(key);
  if (!v) daysOverYearCache.set(key, (v = D(n).div(year)));
  return v;
}

/**
 * An act/act RD on each of `dates` (ascending), in one pass. Every instalment compounds quarterly from its own date,
 * each period by 1 + r × its actual/actual year fraction. Instalments whose quarters end on the same days move
 * together: a group's sum of compounded instalments is carried from one quarter end to the next as sum × that
 * quarter's growth, plus any instalment paid that day, and a day's value is each group's sum × the growth of its
 * part-quarter. So the work is per group and quarter, not per instalment and day; the solver (one date) and the
 * series (every day) run the same steps. Instalments whose quarters part ways (a month-end start clamped
 * differently) are carried on their own from there.
 */
function actActRdValues(t: FixedIncomeTerms, inst: Dec, r: Dec, insts: readonly IsoDate[], dates: readonly IsoDate[]): Dec[] {
  if (dates.length === 0) return [];
  // growth over a period, per distinct period, for this rate
  const growth = new Map<number, Dec>();
  const factor = (aDay: number, a: IsoDate, bDay: number) => {
    const key = aDay * 1_000_000 + bDay;
    let f = growth.get(key);
    if (!f) growth.set(key, (f = ONE.plus(r.times(yearFractionOfDays(aDay, a, bDay)))));
    return f;
  };
  // the days on which an instalment is paid or completes a quarter (they do not depend on the rate), in order
  const last = minDate(dates[dates.length - 1]!, t.maturityDate);
  const events = rdQuarterEvents(insts, last);
  const state = insts.map((di) => ({ di, diDay: dayNumber(di), ends: endList(di, 3), k: 0, group: -1 }));
  /** One instalment's growth to its k-th quarter end, from its own date. */
  const own = (i: number, k: number): Dec => {
    const st = state[i]!;
    let g = ONE;
    for (let j = 1; j <= k; j++) g = g.times(factor(j === 1 ? st.diDay : st.ends.days[j - 2]!, j === 1 ? st.di : st.ends.list[j - 2]!, st.ends.days[j - 1]!));
    return g;
  };
  const groups = new Map<number, { a: IsoDate; members: number[]; sum: Dec }>();
  let e = 0;
  return dates.map((date) => {
    const d = minDate(date, t.maturityDate);
    const dDay = dayNumber(d);
    while (e < events.length && events[e]!.day <= dDay) {
      // every event of one day: those instalments now start a quarter on that day
      const day = events[e]!.day;
      const movers = new Map<number, number[]>();
      const joining: number[] = [];
      let at: IsoDate | null = null;
      for (; e < events.length && events[e]!.day === day; e++) {
        const { i, k } = events[e]!;
        const st = state[i]!;
        if (k === 0) {
          joining.push(i);
          at = st.di;
        } else {
          const list = movers.get(st.group) ?? [];
          list.push(i);
          movers.set(st.group, list);
          at = st.ends.list[k - 1]!;
        }
        st.k = k;
      }
      let sum = ZERO;
      for (const [oldDay, moved] of [...movers].sort((x, y) => x[0] - y[0])) {
        const g = groups.get(oldDay)!;
        const f = factor(oldDay, g.a, day);
        if (moved.length === g.members.length) {
          sum = sum.plus(g.sum.times(f));
          groups.delete(oldDay);
        } else {
          // the group parts ways: each instalment carried on its own from here
          const stay = g.members.filter((i) => !moved.includes(i));
          sum = moved.reduce((s, i) => s.plus(own(i, state[i]!.k)), sum);
          g.members = stay;
          g.sum = stay.reduce((s, i) => s.plus(own(i, state[i]!.k)), ZERO);
        }
      }
      sum = sum.plus(joining.length);
      const members = [...[...movers.values()].flat(), ...joining];
      groups.set(day, { a: at!, members, sum });
      for (const i of members) state[i]!.group = day;
    }
    let sum = ZERO;
    for (const [aDay, g] of groups) sum = sum.plus(aDay < dDay ? g.sum.times(factor(aDay, g.a, dDay)) : g.sum);
    return inst.times(sum);
  });
}

interface QuarterEvent {
  day: number;
  /** The instalment. */
  i: number;
  /** Quarters it has completed from that day on (0: the day it is paid). */
  k: number;
}

/** Each instalment's start and quarter ends up to `last`, sorted by day (rate-free, so kept between calls). */
function rdQuarterEvents(insts: readonly IsoDate[], last: IsoDate): QuarterEvent[] {
  return memoised(`qe|${insts[0] ?? ""}|${insts.length}|${last}`, () => {
    const out: QuarterEvent[] = [];
    insts.forEach((di, i) => {
      if (di > last) return;
      out.push({ day: dayNumber(di), i, k: 0 });
      const ends = endList(di, 3);
      extendEnds(ends, di, 3, last);
      for (let j = 0; j < ends.days.length && ends.list[j]! <= last; j++) out.push({ day: ends.days[j]!, i, k: j + 1 });
    });
    return out.sort((a, b) => a.day - b.day || a.i - b.i || a.k - b.k);
  });
}

/** Unrounded whole-deposit value of a cumulative FD or an RD (what an implied rate is solved on). */
function cumulativeValueUnrounded(t: FixedIncomeTerms, date: IsoDate): Dec {
  return t.kind === "rd" ? rdValueUnrounded(t, date) : fdValueUnrounded(t, date);
}

/**
 * The rate (% p.a.) at which the deposit's own value function, unrounded, reaches `target` on
 * `base.maturityDate`: bisection on that function, then the smallest rate on an eight-decimal grid
 * that reaches it. The series built from it therefore ends at the bank's figure to a fraction of a
 * paisa, and whichever way the bank rounds, the amount due is exactly the target. Null for a
 * payout FD (paid-out interest is not in the value) or a target no rate up to 40% reaches.
 */
export function impliedRate(base: Omit<FixedIncomeTerms, "rate">, target: Dec): Dec | null {
  if (base.maturityDate <= base.startDate) return null;
  if (base.kind === "fd" && payoutFrequency(base.payout)) return null;
  if (base.kind === "bond") return null;
  const valueAt = (pct: Dec) => cumulativeValueUnrounded({ ...base, rate: pct } as FixedIncomeTerms, base.maturityDate);
  const floor = valueAt(ZERO);
  if (target.lt(floor)) return null;
  if (target.eq(floor)) return ZERO;
  // the root stays bracketed (value below the target at lo, at or above it at hi); each step is the secant through the
  // bracket's ends (Illinois: the end that stays put has its gap halved, so both ends close in), bisection if it strays
  let lo = ZERO;
  let flo = floor.minus(target);
  let hi = D(40);
  let fhi = valueAt(hi).minus(target);
  if (fhi.lt(0)) return null;
  const eps = D("1e-10");
  let kept = 0;
  for (let i = 0; i < 200 && hi.minus(lo).gt(eps); i++) {
    let mid = hi.minus(fhi.times(hi.minus(lo)).div(fhi.minus(flo)));
    if (!(mid.gt(lo) && mid.lt(hi))) mid = lo.plus(hi).div(2);
    const fm = valueAt(mid).minus(target);
    if (fm.lt(0)) {
      lo = mid;
      flo = fm;
      if (kept === -1) fhi = fhi.div(2);
      kept = -1;
    } else {
      hi = mid;
      fhi = fm;
      if (kept === 1) flo = flo.div(2);
      kept = 1;
    }
  }
  // the smallest rate on the eight-decimal grid that reaches the target
  const step = D("0.00000001");
  let rate = hi.toDecimalPlaces(8, Decimal.ROUND_UP);
  while (valueAt(rate).lt(target)) rate = rate.plus(step);
  while (rate.gt(0) && valueAt(rate.minus(step)).gte(target)) rate = rate.minus(step);
  return rate;
}

/**
 * The terms that pay exactly `target` on `base.maturityDate`. Banks quote rates to two decimals, so
 * a two-decimal rate that pays exactly that under the deposit's day count, with some rounding of the amount
 * to the rupee, is taken as the bank's own rate, and that rounding with it (stored, not assumed): HDFC's
 * RDs pay a two-decimal rate on actual days, rounded to the nearest rupee. The deposit's own convention
 * and rounding are kept when it has them; else its institution's day count is tried with each rounding.
 * Without such a rate, the eight-decimal rate `impliedRate` solves on the deposit's convention. Null when no
 * rate up to 40% pays it (or a payout FD, valued from its credits instead).
 */
export function settleRate(base: Omit<FixedIncomeTerms, "rate">, target: Dec): FixedIncomeTerms | null {
  const convention = conventionOf(base);
  // a payment in paise was not rounded to the rupee, whatever the bank does at maturity
  const paise = !target.eq(target.toDecimalPlaces(0));
  const roundings: MaturityRounding[] = paise ? ["none"] : base.rounding ? [base.rounding] : [roundingOf(base), ...(["nearest", "down", "none"] as const).filter((r) => r !== roundingOf(base))];
  // the unrounded value does not depend on the rounding: one solve serves every rounding tried
  const exact = impliedRate({ ...base, convention }, target);
  if (!exact) return null;
  // the two quoted rates around it, each valued once; each rounding is then applied to that value
  const quotes = [...new Set([exact.toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(), exact.toDecimalPlaces(2, Decimal.ROUND_UP).toFixed()])].map((q) => {
    const rate = D(q);
    return { rate, value: cumulativeValueUnrounded({ ...base, convention, rate } as FixedIncomeTerms, base.maturityDate) };
  });
  for (const rounding of roundings) {
    for (const q of quotes) {
      if (roundMaturity(q.value, rounding).toDecimalPlaces(2).eq(target)) return { ...base, convention, rounding, rate: q.rate } as FixedIncomeTerms;
    }
  }
  return (paise ? { ...base, rounding: "none", rate: exact } : { ...base, rate: exact }) as FixedIncomeTerms;
}

/** Candidate conventions, tried after the institution's own default when fitting a printed figure. */
const CONVENTION_CANDIDATES: readonly [Convention, MaturityRounding][] = [
  ["periodic", "nearest"],
  ["act_act", "down"],
  ["periodic", "down"],
  ["act_act", "nearest"],
  ["periodic", "none"],
  ["act_act", "none"],
];

/**
 * Pick the convention and rounding that reproduce the bank's printed maturity amount exactly (to the
 * rupee, or the paisa when it prints paise), the institution's default first; the terms come back with
 * them set. Without a printed amount, or when nothing reproduces it, the terms come back unchanged and
 * `maturityGap` says by how much the model misses.
 */
export function fitConvention(t: FixedIncomeTerms): FixedIncomeTerms {
  if (!t.maturityAmount || t.kind === "bond" || (t.kind === "fd" && payoutFrequency(t.payout))) return t;
  const def = institutionConvention(t.issuer);
  const order: [Convention, MaturityRounding][] = [[def.convention, def.rounding], ...CONVENTION_CANDIDATES.filter(([c, r]) => c !== def.convention || r !== def.rounding)];
  for (const [convention, rounding] of order) {
    const candidate: FixedIncomeTerms = { ...t, convention, rounding };
    if (maturityValue(candidate).toDecimalPlaces(2).eq(t.maturityAmount)) return candidate;
  }
  return t;
}

/** The model's maturity amount minus the bank's printed one; null when nothing is printed (or for a payout deposit). */
export function maturityGap(t: FixedIncomeTerms): Dec | null {
  if (!t.maturityAmount || t.kind === "bond" || (t.kind === "fd" && payoutFrequency(t.payout))) return null;
  return maturityValue(t).toDecimalPlaces(2).minus(t.maturityAmount);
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
  if (t.kind === "rd") return rdValueOn(t, t.maturityDate);
  const principal = t.kind === "fd" ? fdValueOn(t, t.maturityDate) : (t.faceValue ?? t.principal);
  const sameDay = (t.kind === "fd" ? fdPayoutSchedule(t).map((p) => ({ date: p.date, amount: p.amount })) : couponSchedule(t).map((c) => ({ date: c.date, amount: c.amountPerUnit })))
    .filter((e) => e.date === t.maturityDate)
    .reduce((sum, e) => sum.plus(e.amount), ZERO);
  return principal.plus(sameDay);
}

/**
 * Per-unit value on a date. FD "deposit" unit: the whole deposit's value. FD "rupee" unit and
 * RDs: value per rupee of principal paid in so far (1 before anything is paid), so the engine's
 * quantity (rupees booked) times this price is the deposit's value.
 */
export function unitValueOn(t: FixedIncomeTerms, date: IsoDate): Dec {
  if (t.kind === "bond") return bondValueOn(t, date);
  if (t.kind === "rd") {
    const paid = rdPaidPrincipal(t, date);
    return paid.isZero() ? ONE : rdValueOn(t, date).div(paid);
  }
  return t.unit === "rupee" ? fdValueOn(t, date).div(t.principal) : fdValueOn(t, date);
}

/** Whole-deposit value on a date, whatever the unit model. */
export function depositValueOn(t: FixedIncomeTerms, date: IsoDate): Dec {
  if (t.kind === "rd") return rdValueOn(t, date);
  if (t.kind === "fd") return fdValueOn(t, date);
  return bondValueOn(t, date);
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
  if (t.kind === "rd") return { date: t.maturityDate, kind: "maturity", amountPerUnit: maturityValue(t) };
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

/** Decimal places a stored unit price keeps: paise for a whole deposit priced as one unit, eight for rupee units. */
export function priceDecimals(t: FixedIncomeTerms): number {
  return t.unit === "rupee" ? 8 : 2;
}

export function accrualPriceSeriesFor(t: FixedIncomeTerms, instrumentId: string, currency: string, from: IsoDate, to: IsoDate): Price[] {
  const start = maxDate(from, t.startDate);
  const end = minDate(to, t.maturityDate);
  const out: Price[] = [];
  // a rupee unit is worth about ₹1, so two decimals would be a 1% grid: keep eight for those
  const places = priceDecimals(t);
  const dates: IsoDate[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) dates.push(d);
  if (t.kind === "rd") {
    // an RD's whole series in one pass (unitValueOn, day by day, would find every instalment's month count again)
    const values = rdValuesUnrounded(t, dates);
    const inst = t.instalment ?? ZERO;
    const due = instalmentDates(t);
    let paidCount = 0;
    dates.forEach((d, i) => {
      while (paidCount < due.length && due[paidCount]! <= d) paidCount++;
      const paid = inst.times(paidCount);
      const value = d >= t.maturityDate ? roundMaturity(values[i]!, roundingOf(t)) : values[i]!;
      out.push({ instrumentId, date: d, price: (paid.isZero() ? ONE : value.div(paid)).toDecimalPlaces(places), currency, source: "accrual" });
    });
    return out;
  }
  for (const d of dates) out.push({ instrumentId, date: d, price: unitValueOn(t, d).toDecimalPlaces(places), currency, source: "accrual" });
  return out;
}
