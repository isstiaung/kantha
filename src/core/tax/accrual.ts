// A deposit's interest by the year it was earned.
//
// The Tax page counts interest on the day it reaches the account. A bank reports a deposit's interest to the department as it
// accrues: a deposit that pays in one sum when it closes is on record in every year of its life, and in the app only in its last.
// This restates a deposit's interest by the year it was earned, so the two can be put side by side. It changes no figure of the
// Tax page.
//
// The rule, the same for every deposit:
//   - each payment of interest covers the time since the payment before it, or since the first money was put in;
//   - over that time the deposit grows at one steady rate, the one that takes what was put in to what was paid (found by
//     bisection; money put in part-way, as an RD's instalments are, grows from its own day);
//   - a year's share of the payment is what the deposit grew by between the year's first day and its last;
//   - the shares are cut to the paisa and the last year takes what is left, so they add up to the payment exactly.
// A payment with nothing put in before it, or on the day the money went in, stays on its own day.
//
// The steady rate and the shares are worked in floating point: they are weights, not money. What comes out is Decimal and adds up.
import { indianFy } from "@/core/analytics/periods";
import type { IsoDate } from "@/core/model/dates";
import { D, ZERO, type Dec } from "@/core/model/decimal";

/** One deposit's rows, as this needs them. */
export interface DepositRows {
  /** Money put in: the day and how much. */
  putIn: readonly { date: IsoDate; amount: Dec }[];
  /** Principal paid back: the day and how much of what was put in. */
  paidBack: readonly { date: IsoDate; amount: Dec }[];
  /** Interest paid (gross): the day and how much. */
  interest: readonly { date: IsoDate; amount: Dec }[];
}

export interface DepositAccrual {
  /** Each payment's shares by year; a payment that could not be spread has one share, its own year's. */
  shares: { paidOn: IsoDate; paidFy: number; fy: number; amount: Dec }[];
  /** The stretches of time some payment covers: (from, to]. */
  covered: { from: IsoDate; to: IsoDate }[];
  /** The day the first money was put in; null when nothing was. */
  openedOn: IsoDate | null;
  /** The day the last of the principal was paid back; null while any of it stands. */
  closedOn: IsoDate | null;
  /** What stands of the principal after every row. */
  standing: Dec;
}

const DAY = 86_400_000;
const dayNumber = (d: IsoDate): number => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) / DAY;
/** The first day of a financial year, as a day number. */
const fyStart = (fy: number): number => Date.UTC(fy, 3, 1) / DAY;

/** How much money put in on days `at` (amounts `c`) has grown by at day `t`, at the steady rate `r` a year. */
function grownBy(c: readonly number[], at: readonly number[], r: number, t: number): number {
  let sum = 0;
  for (let i = 0; i < c.length; i++) if (at[i]! < t) sum += c[i]! * Math.expm1((r * (t - at[i]!)) / 365);
  return sum;
}

/** The steady rate at which the money put in grows by `interest` by day `end`. */
function steadyRate(c: readonly number[], at: readonly number[], interest: number, end: number): number {
  let lo = 0;
  let hi = 0.1;
  while (grownBy(c, at, hi, end) < interest && hi < 1e6) hi *= 2;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (grownBy(c, at, mid, end) < interest) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function depositAccrual(rows: DepositRows): DepositAccrual {
  const putIn = [...rows.putIn].filter((p) => p.amount.gt(0)).sort((a, b) => a.date.localeCompare(b.date));
  const paidBack = [...rows.paidBack].filter((p) => p.amount.gt(0)).sort((a, b) => a.date.localeCompare(b.date));
  const interest = [...rows.interest].filter((p) => p.amount.gt(0)).sort((a, b) => a.date.localeCompare(b.date));
  const openedOn = putIn[0]?.date ?? null;

  /** What stands of the principal at the start of a day. */
  const standingBefore = (date: IsoDate): Dec =>
    putIn.filter((p) => p.date < date).reduce((acc, p) => acc.plus(p.amount), ZERO).minus(paidBack.filter((p) => p.date < date).reduce((acc, p) => acc.plus(p.amount), ZERO));
  const standing = putIn.reduce((acc, p) => acc.plus(p.amount), ZERO).minus(paidBack.reduce((acc, p) => acc.plus(p.amount), ZERO));
  const closedOn = openedOn !== null && !standing.gt(0) ? (paidBack[paidBack.length - 1]?.date ?? null) : null;

  const shares: DepositAccrual["shares"] = [];
  const covered: DepositAccrual["covered"] = [];
  let from: IsoDate | null = openedOn;
  // several payments on one day are one payment: they cover the same time
  const byDay = new Map<IsoDate, Dec>();
  for (const p of interest) byDay.set(p.date, (byDay.get(p.date) ?? ZERO).plus(p.amount));
  for (const [paidOn, amount] of byDay) {
    const paidFy = indianFy(paidOn);
    const own = () => shares.push({ paidOn, paidFy, fy: paidFy, amount });
    if (from === null || from >= paidOn) {
      own();
      if (from !== null) from = paidOn;
      continue;
    }
    // what stood at the start of the time covered grows from then; what was put in during it, from its own day
    const start = standingBefore(from).plus(putIn.filter((p) => p.date === from).reduce((acc, p) => acc.plus(p.amount), ZERO)).minus(paidBack.filter((p) => p.date === from).reduce((acc, p) => acc.plus(p.amount), ZERO));
    const during = putIn.filter((p) => p.date > from! && p.date < paidOn);
    const c = [...(start.gt(0) ? [start.toNumber()] : []), ...during.map((p) => p.amount.toNumber())];
    const at = [...(start.gt(0) ? [dayNumber(from)] : []), ...during.map((p) => dayNumber(p.date))];
    const end = dayNumber(paidOn);
    if (c.length === 0) {
      own();
      from = paidOn;
      continue;
    }
    const first = at[0]!;
    const r = steadyRate(c, at, amount.toNumber(), end);
    const whole = grownBy(c, at, r, end);
    let left = amount;
    const firstFy = indianFy(from);
    for (let fy = firstFy; fy <= paidFy; fy++) {
      if (fy === paidFy) {
        if (!left.isZero()) shares.push({ paidOn, paidFy, fy, amount: left });
        break;
      }
      const upTo = Math.min(fyStart(fy + 1), end);
      const since = Math.max(fyStart(fy), first);
      const share = whole > 0 ? (grownBy(c, at, r, upTo) - grownBy(c, at, r, since)) / whole : 0;
      const part = D(amount.times(share).toFixed(2, 1));
      const kept = part.gt(left) ? left : part.lt(0) ? ZERO : part;
      if (!kept.isZero()) shares.push({ paidOn, paidFy, fy, amount: kept });
      left = left.minus(kept);
    }
    covered.push({ from, to: paidOn });
    from = paidOn;
  }
  return { shares, covered, openedOn, closedOn, standing };
}

/**
 * Whether a deposit stood in a financial year with no interest paid so far that covers any day of it: its interest for the year
 * is not known until it pays.
 */
export function unpaidIn(d: DepositAccrual, fy: number): boolean {
  if (d.openedOn === null) return false;
  const [first, next] = [`${fy}-04-01`, `${fy + 1}-04-01`];
  if (d.openedOn >= next) return false;
  if (d.closedOn !== null && d.closedOn < first) return false;
  // (from, to] reaches into the year when it ends on or after its first day and starts before its last
  return !d.covered.some((c) => c.to >= first && c.from < `${fy + 1}-03-31`);
}
