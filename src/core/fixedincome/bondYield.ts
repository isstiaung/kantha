// A bond bought above or below its face is valued at the yield it was bought at.
// Pure: rows and ledger rows in, rows out; no DB.
//
// What was paid for a unit (its lot's cost, the accrued coupon paid to the seller included, so that is never a day-one gain)
// buys the coupons still to come and the face at maturity. The one yield that discounts those back to what was paid (annual,
// compounded, actual/365 as the bond's own accrual) is the yield it was bought at; the unit is worth, on any later day, the
// coupons after that day and the face, discounted at that yield. So it is worth what was paid on the day it was bought, its
// face on the maturity day, and grows at that yield in between, falling by each coupon on the day it is paid (the coupon is
// cash that day, as the accrual series has it). The coupons are the ones the bond actually paid where the ledger has them,
// the terms' schedule after the last of those.
//
// A unit bought at the accrual series' own figure for its day (at face, plus the coupon accrued) keeps the series: that is
// already what it is worth. Units bought on different days at different prices are each valued at their own yield, and the
// day's price is their average by the units still held of each lot (first in, first out, as the position book has them).

import type { Price, Transaction } from "@/core/db/schema";
import { D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, type IsoDate } from "@/core/model/dates";
import { PositionBook, sortTransactions } from "@/core/engine/positions";
import { couponSchedule } from "./accrual";
import type { FixedIncomeTerms } from "./terms";

interface Flow {
  date: IsoDate;
  amount: Dec;
}

/** The cash a unit pays from the day after `from` on: coupons (actual, then scheduled after the last actual one) and the face. */
function flowsAfter(t: FixedIncomeTerms, credits: readonly { date: IsoDate; perUnit: Dec }[], from: IsoDate): Flow[] {
  const byDate = new Map<IsoDate, Dec>();
  const add = (date: IsoDate, amount: Dec) => byDate.set(date, (byDate.get(date) ?? ZERO).plus(amount));
  const actual = credits.filter((c) => c.date > t.startDate && c.date <= t.maturityDate);
  const lastActual = actual.reduce<IsoDate | null>((m, c) => (m === null || c.date > m ? c.date : m), null);
  for (const c of actual) if (c.date > from) add(c.date, c.perUnit);
  for (const c of couponSchedule(t)) if (c.date > from && (lastActual === null || c.date > lastActual)) add(c.date, c.amountPerUnit);
  add(t.maturityDate, t.faceValue ?? t.principal);
  return [...byDate.entries()].map(([date, amount]) => ({ date, amount })).sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** The yield (annual, compounded, actual/365) at which `flows` are worth `paid` on `day`; null when none (nothing to buy, a price no yield gives). */
function yieldOf(paid: Dec, day: IsoDate, flows: readonly Flow[]): number | null {
  const p = paid.toNumber();
  const cf = flows.map((f) => ({ t: daysBetween(day, f.date) / 365, a: f.amount.toNumber() }));
  if (!(p > 0) || cf.length === 0) return null;
  const pv = (y: number) => cf.reduce((s, f) => s + f.a * Math.pow(1 + y, -f.t), 0);
  // the worth falls as the yield rises: bisect between a yield that values the flows above what was paid and one below
  let lo = -0.99;
  let hi = 1;
  if (pv(lo) < p) return null;
  while (pv(hi) > p) {
    hi *= 2;
    if (hi > 1e6) return null;
  }
  for (let i = 0; i < 200 && hi - lo > 1e-15; i++) {
    const mid = (lo + hi) / 2;
    if (pv(mid) > p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * A unit's worth on each day from `from` to the maturity, at yield `y`: the flows after the day, discounted. Worked back from
 * the maturity (the face) one stretch between flows at a time, a day's discount taken once and multiplied along.
 */
function worthByDay(t: FixedIncomeTerms, flows: readonly Flow[], y: number, from: IsoDate): Map<IsoDate, Dec> {
  const out = new Map<IsoDate, Dec>();
  const back = ONE.div(D(1 + y).pow(ONE.div(365))); // one day's discount
  let cum = ZERO; // the worth just before the flow at `end` is paid: that flow and everything after it
  let end = t.maturityDate;
  out.set(end, t.faceValue ?? t.principal);
  for (let k = flows.length - 1; k >= 0; k--) {
    const f = flows[k]!;
    cum = cum.plus(f.amount);
    const start = k > 0 ? flows[k - 1]!.date : from;
    // days in [start, end): the worth is the flows from `end` on, discounted over the days to `end`
    let worth = cum;
    for (let d = addDays(end, -1); d >= start; d = addDays(d, -1)) {
      worth = worth.times(back);
      if (d >= from && !out.has(d)) out.set(d, worth);
    }
    // the worth on `start` (a flow's own day, after it is paid) carries on to the stretch before it
    cum = out.get(start) ?? cum.times(back.pow(daysBetween(start, end)));
    end = start;
  }
  return out;
}

interface Held {
  key: string;
  quantity: Dec;
}

/**
 * The accrual rows of a bond re-priced at the yields its units were bought at (see the header). `rows` are its series from
 * the term's start; `own` its ledger rows (every account); `credits` the coupons it actually paid, per unit. Rows of days
 * no unit bought off the series' figure is held are returned as they are.
 */
export function atPurchaseYield(t: FixedIncomeTerms, rows: readonly Price[], own: readonly Transaction[], credits: readonly { date: IsoDate; perUnit: Dec }[], places: number): Price[] {
  if (t.kind !== "bond" || rows.length === 0) return [...rows];
  const rowOn = new Map(rows.map((r) => [r.date, r.price]));
  const worths = new Map<string, Map<IsoDate, Dec> | null>();
  // the lots held at the end of each day a row moved units, in date order
  const book = new PositionBook();
  const changes: { date: IsoDate; held: Held[] }[] = [];
  const sorted = sortTransactions(own);
  for (let i = 0; i < sorted.length; i++) {
    const x = sorted[i]!;
    book.apply(x);
    if (sorted[i + 1]?.tradeDate === x.tradeDate) continue;
    const held: Held[] = [];
    for (const p of book.positions()) {
      if (p.instrumentId === null) continue; // the rows are all the bond's: every unit position is of it
      for (const lot of p.lots) {
        if (!lot.quantity.gt(0)) continue;
        const each = lot.costNative.div(lot.quantity);
        const key = `${lot.txnId}|${lot.date}|${each.toFixed()}`;
        if (!worths.has(key)) worths.set(key, lotWorth(t, credits, lot.date, each, rowOn.get(lot.date), places));
        held.push({ key, quantity: lot.quantity });
      }
    }
    changes.push({ date: x.tradeDate, held });
  }
  if (![...worths.values()].some((w) => w !== null)) return [...rows];
  let c = -1;
  return rows.map((row) => {
    while (c + 1 < changes.length && changes[c + 1]!.date <= row.date) c++;
    const held = c >= 0 ? changes[c]!.held : [];
    let units = ZERO;
    let sum = ZERO;
    let repriced = false;
    for (const h of held) {
      const w = worths.get(h.key)?.get(row.date);
      units = units.plus(h.quantity);
      if (w !== undefined) repriced = true;
      sum = sum.plus((w ?? row.price).times(h.quantity));
    }
    return repriced && units.gt(0) ? { ...row, price: sum.div(units).toDecimalPlaces(places) } : row;
  });
}

/** A lot's worth by day at the yield it was bought at; null when the series' own figure already is that (bought at it) or none can be found. */
function lotWorth(t: FixedIncomeTerms, credits: readonly { date: IsoDate; perUnit: Dec }[], day: IsoDate, each: Dec, series: Dec | undefined, places: number): Map<IsoDate, Dec> | null {
  if (day < t.startDate || day >= t.maturityDate || !each.gt(0)) return null;
  if (series !== undefined && each.toDecimalPlaces(places).eq(series.toDecimalPlaces(places))) return null;
  const flows = flowsAfter(t, credits, day);
  const y = yieldOf(each, day, flows);
  return y === null ? null : worthByDay(t, flows, y, day);
}
