// Bond terms read from the evidence when none were given. A bond the broker's reports reconstructed
// or the bank's coupons revealed has units and a cost but no terms, so it was valued at its face with
// no accrued coupon between payments. What it needs is in hand:
//   - face value: the price a unit was acquired at, when that is a face a bond is issued at (the
//     reconstruction books units at the face the coupons imply);
//   - coupon rate: the bond's symbol ("1200SFL26" is 12.00%, "725GS2026" 7.25%);
//   - frequency: the spacing of the coupons it paid;
//   - maturity: the day its principal came back (a full redemption), else the symbol's year (assumed:
//     the day is the last coupon date that year).
// The accrual series then values a unit at face plus the coupon accrued toward the next payment the bank
// actually made, at the rate that payment implies (as for payout deposits), and back at face the day it lands.

import type { Instrument, Transaction } from "@/core/db/schema";
import { buildPositionBook } from "@/core/engine/positions";
import { D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, type IsoDate } from "@/core/model/dates";
import type { Price } from "@/core/db/schema";
import { addMonths, bondValueOn, monthsPerPeriod, periodEnds, yearFraction } from "./accrual";
import { markAssumed, termsOf, type CouponFrequency, type FixedIncomeTerms } from "./terms";
import { isPayoutRow } from "./paidToBank";
import { t, type StringKey } from "@/strings";
import { money, percent, quantity } from "@/strings/format";

const FREQUENCY_TEXT: Record<CouponFrequency, StringKey> = {
  monthly: "fixedincome.evidence.frequency.monthly",
  quarterly: "fixedincome.evidence.frequency.quarterly",
  half_yearly: "fixedincome.evidence.frequency.half_yearly",
  yearly: "fixedincome.evidence.frequency.yearly",
  at_maturity: "fixedincome.evidence.frequency.at_maturity",
};

/** Face values bonds are issued at in India. */
const ISSUE_FACES = [100, 1000, 5000, 10000, 100000, 1000000].map((n) => D(n));

/**
 * The coupon rate a bond's exchange symbol carries: leading digits before the issuer's letters, two decimals
 * implied ("1200SFL26" → 12.00, "725GS2026" → 7.25, "1110SAMPL26" → 11.10). Null when the symbol has none.
 * (The same reading as couponFromSymbol in holdings/reconstruct.ts, kept here so fixed income does not
 * depend on the holdings module; one of the two can import the other once that module settles.)
 */
export function couponRateFromSymbol(symbol: string | null | undefined): Dec | null {
  const s = (symbol ?? "").toUpperCase();
  if (/^SGB/.test(s)) return null; // a gold bond is priced from gold, not accrued
  const m = s.match(/^(\d{3,4})(?=[A-Z])/);
  if (!m) return null;
  const digits = m[1]!;
  return D(`${digits.slice(0, digits.length - 2)}.${digits.slice(-2)}`);
}

/** A bond's maturity year from its symbol: "1200SFL26" → 2026, "725GS2026" → 2026. */
/**
 * The bond's own coupon day, on the last coupon's month: the day of the month most of its coupons were paid on (the earliest
 * of equals). A bank credits a coupon a day late when the date falls on a holiday, so the last credit alone moves the assumed
 * maturity by a day with every statement.
 */
export function scheduleAnchor(coupons: readonly IsoDate[]): IsoDate {
  const count = new Map<number, number>();
  for (const c of coupons) count.set(Number(c.slice(8, 10)), (count.get(Number(c.slice(8, 10))) ?? 0) + 1);
  const day = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0];
  // the last coupon paid on that day, when there is one: a last credit carried across a month end (the 30th a holiday, paid on
  // the 1st) must not move the schedule a month
  const sorted = [...coupons].sort();
  const monthLength = (c: string) => new Date(Date.UTC(Number(c.slice(0, 4)), Number(c.slice(5, 7)), 0)).getUTCDate();
  // (a month shorter than that day pays on its last day: the 30th of April is the 31st's coupon)
  const onDay = sorted.filter((c) => Number(c.slice(8, 10)) === Math.min(day, monthLength(c))).at(-1);
  if (onDay) return onDay;
  const last = sorted.at(-1)!;
  const [y, m] = [Number(last.slice(0, 4)), Number(last.slice(5, 7))];
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${last.slice(0, 8)}${String(Math.min(day, days)).padStart(2, "0")}` as IsoDate;
}

export function maturityYearOf(symbol: string | null | undefined): number | null {
  const s = (symbol ?? "").toUpperCase();
  const four = s.match(/(20\d{2})$/);
  if (four) return Number(four[1]);
  const two = s.match(/[A-Z](\d{2})$/);
  return two ? 2000 + Number(two[1]) : null;
}

/** Coupon frequency from the spacing of the payments (median gap); a government security pays half-yearly, others monthly, when there are fewer than two. */
export function couponFrequencyOf(dates: readonly IsoDate[], isin: string | null): Exclude<CouponFrequency, "at_maturity"> {
  const sorted = [...new Set(dates)].sort();
  if (sorted.length < 2) return (isin ?? "").toUpperCase().startsWith("IN00") ? "half_yearly" : "monthly";
  const gaps = sorted.slice(1).map((d, i) => daysBetween(sorted[i]!, d)).sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)]!;
  return median <= 45 ? "monthly" : median <= 120 ? "quarterly" : median <= 240 ? "half_yearly" : "yearly";
}

/**
 * `identifiers` key marking terms read from the evidence. Such terms are read again on every run, so coupons
 * and a redemption that arrive later reach them; terms the user saves drop the mark and are theirs from then on.
 */
export const EVIDENCE_KEY = "termsFrom";
/** What the evidence-read terms were last read from (units, coupons, redemption): the series is rebuilt when it changes. */
export const EVIDENCE_SEEN_KEY = "evidenceSeen";

export function isEvidenceDerived(identifiers: Record<string, string>): boolean {
  return identifiers[EVIDENCE_KEY] === "evidence";
}

export interface BondEvidence {
  terms: FixedIncomeTerms;
  /** How each term was read, for the instrument's notes. */
  basis: string;
  /** A fingerprint of the evidence read. */
  seen: string;
}

/**
 * Terms for a bond that has none (or whose terms were read from the evidence before), from its own ledger rows
 * (acquisitions, coupons, redemption). Null when the evidence does not settle them: no face-value acquisition price,
 * no coupon in the symbol, no maturity, or a part-redemption (the face outstanding per unit changes; that takes
 * terms entered by hand). Fewer than two coupons cannot tell the frequency: it is assumed, and read again later.
 */
export function deriveBondTerms(instrument: Pick<Instrument, "kind" | "symbol" | "isin" | "identifiers">, own: readonly Transaction[]): BondEvidence | null {
  if ((instrument.kind !== "bond" && instrument.kind !== "sdi") || (termsOf(instrument) && !isEvidenceDerived(instrument.identifiers))) return null;
  const acquisitions = own.filter((t) => (t.type === "BUY" || t.type === "DEPOSIT" || t.type === "OPENING_BALANCE") && t.quantity && t.quantity.gt(0)).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
  if (acquisitions.length === 0) return null;
  const unitPrice = (t: Transaction) => t.price ?? t.amount.div(t.quantity!);
  const face = ISSUE_FACES.find((f) => acquisitions.every((a) => unitPrice(a).minus(f).abs().div(f).lte("0.02")));
  const couponRate = couponRateFromSymbol(instrument.symbol);
  if (!face || !couponRate) return null;
  const units = acquisitions.reduce((s, a) => s.plus(a.quantity!), ZERO);
  // a redemption that returned only part of the units, or a sale: the face outstanding per unit is not the face any more
  const exits = own.filter((t) => t.type === "SELL" || t.type === "MATURITY");
  if (exits.some((t) => t.type === "SELL" || (t.quantity !== null && t.quantity.lt(units)))) return null;
  // a coupon the bank-credit rule typed from these very terms is not evidence of them: read back, it would move the
  // frequency and the assumed maturity, which move the coupon dates that rule reads, and the two would undo each other at every run
  const couponRows = own.filter((t) => (t.type === "INTEREST" || t.type === "COUPON") && !isPayoutRow(t));
  const coupons = couponRows.map((t) => t.tradeDate).sort();
  const couponFrequency = couponFrequencyOf(coupons, instrument.isin);
  const frequencyAssumed = new Set(coupons).size < 2;
  const startDate = acquisitions[0]!.tradeDate;
  const redeemed = exits.find((t) => t.type === "MATURITY")?.tradeDate ?? null;
  let maturityDate = redeemed;
  let assumedMaturity = false;
  if (!maturityDate) {
    const year = maturityYearOf(instrument.symbol);
    if (!year) return null;
    // the last coupon date in that year on the bond's own schedule (anchored on a coupon it paid), else the year's end
    const months = monthsPerPeriod(couponFrequency);
    const anchor = coupons.length > 0 ? scheduleAnchor(coupons) : `${year}-12-31`;
    let m = anchor;
    while (addMonths(m, months).slice(0, 4) <= String(year)) m = addMonths(m, months);
    while (m.slice(0, 4) > String(year)) m = addMonths(m, -months);
    maturityDate = m.slice(0, 4) === String(year) ? m : `${year}-12-31`;
    assumedMaturity = true;
  }
  if (maturityDate <= startDate) return null;
  let terms: FixedIncomeTerms = {
    kind: "bond",
    principal: acquisitions.reduce((s, a) => s.plus(a.amount), ZERO),
    rate: couponRate,
    couponRate,
    couponFrequency,
    faceValue: face,
    startDate,
    maturityDate,
    compounding: "simple",
    payout: couponFrequency,
  };
  if (assumedMaturity) terms = markAssumed(terms, "maturityDate", true);
  if (frequencyAssumed) terms = markAssumed(terms, "couponFrequency", true);
  // how each term was read, a fact a clause, in the words and the formats of the moment it is read: shown on Reconcile
  // beside the terms it suggests and kept in the instrument's notes; nothing reads it back (`seen` is what is compared)
  const frequency = t(FREQUENCY_TEXT[couponFrequency]);
  const basis = [
    t("fixedincome.evidence.face", { count: units.toNumber(), face: money(face, acquisitions[0]!.currency), units: quantity(units) }),
    t("fixedincome.evidence.coupon", { rate: percent(couponRate, couponRate.decimalPlaces()) }),
    frequencyAssumed ? t("fixedincome.evidence.paymentsAssumed", { frequency }) : t("fixedincome.evidence.paymentsSeen", { frequency, count: coupons.length }),
    redeemed ? t("fixedincome.evidence.maturityRedeemed", { date: redeemed }) : t("fixedincome.evidence.maturityAssumed", { date: maturityDate }),
  ].join("; ");
  const seen = [units.toFixed(), coupons.length, coupons[coupons.length - 1] ?? "", couponRows.reduce((s, t) => s.plus(t.amount), ZERO).toFixed(), redeemed ?? ""].join("|");
  return { terms, basis, seen };
}

/**
 * Terms to suggest for a bond the automatic reading leaves without any because part of it was redeemed: an
 * amortising bond that repaid some principal while units remain. Such a repayment is booked as units redeemed at face,
 * so the face a remaining unit stands for is unchanged and the coupons per unit held keep their rate: the terms read
 * from the evidence without those part-redemptions hold, with the maturity assumed from the symbol's year (the principal
 * has not all come back). Null when the automatic reading settles the bond, when it has terms, after a sale, or when a
 * part-redemption was not at face (the outstanding face per unit then really changed; that takes the bond's own schedule).
 * The user applies it; nothing here writes.
 */
export function suggestBondTerms(instrument: Pick<Instrument, "kind" | "symbol" | "isin" | "identifiers">, own: readonly Transaction[]): BondEvidence | null {
  if ((instrument.kind !== "bond" && instrument.kind !== "sdi") || termsOf(instrument)) return null;
  if (deriveBondTerms(instrument, own)) return null;
  if (own.some((t) => t.type === "SELL")) return null;
  const acquisitions = own.filter((t) => (t.type === "BUY" || t.type === "DEPOSIT" || t.type === "OPENING_BALANCE") && t.quantity && t.quantity.gt(0));
  const units = acquisitions.reduce((s, a) => s.plus(a.quantity!), ZERO);
  const parts = own.filter((t) => t.type === "MATURITY" && t.quantity !== null && t.quantity.gt(0));
  if (parts.length === 0 || units.lte(0)) return null;
  const redeemed = parts.reduce((s, t) => s.plus(t.quantity!), ZERO);
  if (redeemed.gte(units)) return null;
  const unitPrice = (t: Transaction) => t.price ?? t.amount.div(t.quantity!);
  const face = ISSUE_FACES.find((f) => acquisitions.every((a) => unitPrice(a).minus(f).abs().div(f).lte("0.02")));
  if (!face || !parts.every((t) => unitPrice(t).minus(face).abs().div(face).lte("0.02"))) return null;
  const partIds = new Set(parts.map((t) => t.id));
  const read = deriveBondTerms(instrument, own.filter((t) => !partIds.has(t.id)));
  if (!read) return null;
  const left = units.minus(redeemed);
  const repaid = parts
    .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate))
    .map((x) => t("fixedincome.evidence.repaid", { count: x.quantity!.toNumber(), units: quantity(x.quantity!), date: x.tradeDate }))
    .join(", ");
  return {
    terms: read.terms,
    basis: `${read.basis}; ${t("fixedincome.evidence.partRedeemed", { count: units.toNumber(), repaid, left: quantity(left), units: quantity(units), face: money(face, acquisitions[0]!.currency) })}`,
    seen: read.seen,
  };
}

/**
 * A bond's per-unit series from the coupons it actually paid: face plus the coupon accrued toward the
 * next payment, linearly in days (the rate that payment implies), back at face on the day a payment lands.
 * Before the first payment the accrual runs from one period before it; after the last, the coupon rate on
 * face from that payment on. `credits` are per unit.
 */
export function observedCouponSeries(t: FixedIncomeTerms, rows: Price[], credits: readonly { date: IsoDate; perUnit: Dec }[]): Price[] {
  if (credits.length === 0 || !t.faceValue) return rows;
  const byDate = new Map<IsoDate, Dec>();
  for (const c of credits) byDate.set(c.date, (byDate.get(c.date) ?? ZERO).plus(c.perUnit));
  const dates = [...byDate.keys()].sort();
  const face = t.faceValue;
  const months = monthsPerPeriod(t.couponFrequency === "at_maturity" || !t.couponFrequency ? "yearly" : t.couponFrequency);
  const first = dates[0]!;
  const last = dates[dates.length - 1]!;
  const rate = (t.couponRate ?? t.rate).div(100);
  return rows.map((row) => {
    const d = row.date;
    if (byDate.has(d)) return { ...row, price: face.toDecimalPlaces(8) };
    const next = dates.find((x) => x > d);
    if (next) {
      const prev = [...dates].reverse().find((x) => x < d) ?? addMonths(first, -months);
      const accrued = byDate.get(next)!.times(Math.max(0, daysBetween(prev, d))).div(daysBetween(prev, next));
      return { ...row, price: face.plus(accrued).toDecimalPlaces(8) };
    }
    if (d >= t.maturityDate) return { ...row, price: bondValueOn(t, d).toDecimalPlaces(8) };
    const resets = periodEnds(last, d, months);
    const from = resets[resets.length - 1] ?? last;
    return { ...row, price: face.times(ONE.plus(rate.times(yearFraction(from, d)))).toDecimalPlaces(8) };
  });
}

/**
 * Per-unit coupon credits of a bond: each INTEREST row divided by the units held while it accrued, i.e. at the
 * end of the day before it was paid (in every account). A coupon paid with a part-redemption is on all the units
 * held until that day, not on those left after it.
 */
export function couponCreditsPerUnit(instrumentId: string, own: readonly Transaction[]): { date: IsoDate; perUnit: Dec }[] {
  return own
    .filter((t) => t.type === "INTEREST" || t.type === "COUPON")
    .map((t) => {
      const held = buildPositionBook(own, addDays(t.tradeDate, -1))
        .positions()
        .filter((p) => p.instrumentId === instrumentId)
        .reduce((s, p) => s.plus(p.quantity), ZERO);
      return held.gt(0) ? { date: t.tradeDate, perUnit: t.amount.div(held) } : null;
    })
    .filter((x): x is { date: IsoDate; perUnit: Dec } => x !== null);
}
