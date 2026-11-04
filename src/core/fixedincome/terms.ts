// Fixed-income terms live in `instruments.identifiers` as string values (the
// terms of a deposit or a bond, folded into the existing JSON column so no schema change
// is needed). This module is the one place that knows the key names.

import { D, type Dec } from "@/core/model/decimal";
import { isIsoDate, type IsoDate } from "@/core/model/dates";
import type { Instrument } from "@/core/db/schema";
import type { InstrumentKind } from "@/core/model/enums";

export const COMPOUNDINGS = ["monthly", "quarterly", "half_yearly", "yearly", "simple"] as const;
export type Compounding = (typeof COMPOUNDINGS)[number];

export const PAYOUTS = ["cumulative", "monthly", "quarterly", "half_yearly", "yearly", "at_maturity"] as const;
export type Payout = (typeof PAYOUTS)[number];

export const COUPON_FREQUENCIES = ["monthly", "quarterly", "half_yearly", "yearly", "at_maturity"] as const;
export type CouponFrequency = (typeof COUPON_FREQUENCIES)[number];

/**
 * How a bank turns rate and time into interest on a deposit:
 *  - "periodic": each completed period earns rate ÷ periods per year, compounded; a broken period after the last
 *    one earns simple interest on actual/365. An RD instalment grows (1 + r/4)^(months/3), the textbook RD formula.
 *    Axis prints maturity values that this reproduces to the rupee.
 *  - "act_act": each period's interest is balance × rate × Σ over its days of 1/365, or 1/366 for a day in a leap
 *    year, compounded at the period end; a broken period likewise. HDFC prints maturity amounts this reproduces.
 */
export const CONVENTIONS = ["periodic", "act_act"] as const;
export type Convention = (typeof CONVENTIONS)[number];

/** How the bank rounds the amount it pays at maturity: not at all, to the nearest rupee (half up), or down to the rupee. */
export const ROUNDINGS = ["none", "nearest", "down"] as const;
export type MaturityRounding = (typeof ROUNDINGS)[number];

/** Term keys that can carry an "(assumed)" marker: a value no bank figure gave, shown as such and editable. */
export const ASSUMABLE_KEYS = ["rate", "maturityDate", "termMonths", "couponFrequency"] as const;
export type AssumableKey = (typeof ASSUMABLE_KEYS)[number];

export type FixedIncomeKind = "fd" | "bond" | "rd";
/** FD unit model: one unit = the whole deposit, or one unit = one rupee of principal (deposits reconstructed from statements with several bookings). */
export type FixedIncomeUnit = "deposit" | "rupee";

export interface FixedIncomeTerms {
  kind: FixedIncomeKind;
  /** FD: deposit amount. Bond: total amount invested (cost of all units). */
  principal: Dec;
  /** Annual % . FD: contracted interest rate. Bond: yield shown by the platform (display only; accrual uses couponRate). */
  rate: Dec;
  startDate: IsoDate;
  maturityDate: IsoDate;
  /** FD interest compounding; ignored for non-cumulative payouts and for bonds. */
  compounding: Compounding;
  /** FD interest payout. "cumulative" and "at_maturity" both mean interest stays in the deposit. */
  payout: Payout;
  /** Bond: face value per unit. */
  faceValue?: Dec;
  /** Bond: annual coupon % on face value. */
  couponRate?: Dec;
  couponFrequency?: CouponFrequency;
  /** Bond: how often principal is repaid. Absent or "at_maturity": all at maturity. Otherwise the bond amortises in equal
   *  instalments on that schedule (Wint's "Frequency Of Principal Repayment"); each instalment is a part-redemption. */
  principalFrequency?: CouponFrequency;
  issuer?: string;
  platform?: string;
  /** RD: monthly instalment and number of instalments (principal = instalment × months). */
  instalment?: Dec;
  months?: number;
  /** FD/RD: how a position unit is counted; see FixedIncomeUnit. RDs are always rupee units. */
  unit?: FixedIncomeUnit;
  /** Bank's deposit number, when known. */
  reference?: string;
  /** The bank rolls the deposit over at maturity (Canara's term deposits): the maturity date is the next anniversary and moves forward as it passes. */
  autoRenew?: boolean;
  /** FD/RD interest convention; absent = the institution's default (see `institutionConvention`), which is an assumption. */
  convention?: Convention;
  /** Rounding of the amount due at maturity; absent = the institution's default. */
  rounding?: MaturityRounding;
  /** The amount the bank prints as due on `maturityDate` (deposit summary, advice): what the convention is checked against. */
  maturityAmount?: Dec;
  /** Contracted term (months, then days). An auto-renewing deposit rolls by it; absent = start to maturity. */
  termMonths?: number;
  termDays?: number;
  /** Keys whose value is an assumption rather than a bank figure (the dialog's default rate, an inferred term). */
  assumed?: AssumableKey[];
}

/** A printed deposit number may mask its middle digits ("12345XXXXX67890"); it matches a full number of the same length digit for digit elsewhere. */
export function referenceMatches(fullRaw: string, printedRaw: string): boolean {
  // a bank masks with X, x or * ("50300XXXXX2222", "503001*****222")
  const mask = (s: string) => s.replace(/[x*]/g, "X");
  const full = mask(fullRaw);
  const printed = mask(printedRaw);
  if (printed === full) return true;
  if (printed.length !== full.length) return false;
  if (!printed.includes("X") && !full.includes("X")) return false;
  for (let i = 0; i < full.length; i++) if (printed[i] !== "X" && full[i] !== "X" && printed[i] !== full[i]) return false;
  return true;
}

/** Identifier keys used for terms; everything else in `identifiers` (yahoo, isin aliases…) is left alone. */
export const TERM_KEYS = [
  "principal",
  "rate",
  "startDate",
  "maturityDate",
  "compounding",
  "payout",
  "faceValue",
  "couponRate",
  "couponFrequency",
  "principalFrequency",
  "issuer",
  "platform",
  "instalment",
  "months",
  "unit",
  "autoRenew",
  "reference",
  "convention",
  "rounding",
  "maturityAmount",
  "termMonths",
  "termDays",
  "assumed",
] as const;

/**
 * What a bank is known to do when nothing it printed says otherwise: HDFC compounds on actual days
 * (366 in a leap year) and pays the maturity amount rounded down to the rupee; Axis compounds per period and
 * rounds to the nearest rupee. Anything else: per period, unrounded.
 */
export function institutionConvention(issuer: string | undefined): { convention: Convention; rounding: MaturityRounding; known: boolean } {
  const key = (issuer ?? "").toLowerCase().replace(/\b(bank|ltd|limited)\b|[^a-z]/g, "");
  if (key === "hdfc") return { convention: "act_act", rounding: "down", known: true };
  if (key === "axis") return { convention: "periodic", rounding: "nearest", known: true };
  return { convention: "periodic", rounding: "none", known: false };
}

/** The convention a deposit is valued with: its own, else its institution's default. */
export function conventionOf(t: Pick<FixedIncomeTerms, "convention" | "issuer">): Convention {
  return t.convention ?? institutionConvention(t.issuer).convention;
}

export function roundingOf(t: Pick<FixedIncomeTerms, "rounding" | "issuer">): MaturityRounding {
  return t.rounding ?? institutionConvention(t.issuer).rounding;
}

/** A term value is an assumption (shown as such in the UI). */
export function isAssumed(t: Pick<FixedIncomeTerms, "assumed">, key: AssumableKey): boolean {
  return t.assumed?.includes(key) ?? false;
}

/** The terms with `key` marked assumed (true) or known (false). */
export function markAssumed<T extends Pick<FixedIncomeTerms, "assumed">>(t: T, key: AssumableKey, assumed: boolean): T {
  const rest = (t.assumed ?? []).filter((k) => k !== key);
  const next = assumed ? [...rest, key] : rest;
  const out = { ...t };
  if (next.length > 0) out.assumed = next;
  else delete out.assumed;
  return out;
}

export function isFixedIncomeKind(kind: InstrumentKind): boolean {
  return kind === "fd" || kind === "bond" || kind === "sdi";
}

function fiKindOf(kind: InstrumentKind): FixedIncomeKind | null {
  if (kind === "fd") return "fd";
  if (kind === "bond" || kind === "sdi") return "bond";
  return null;
}

function oneOf<T extends string>(v: string | undefined, allowed: readonly T[], fallback: T): T {
  return v !== undefined && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function decOrNull(v: string | undefined): Dec | null {
  if (v === undefined || v.trim() === "") return null;
  try {
    const d = D(v.trim());
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

/**
 * Read terms out of an identifiers map. Returns null when the essentials are missing
 * (principal, rate or coupon, valid start < maturity). `kindHint` decides fd vs bond
 * when the map does not say.
 */
export function parseTerms(identifiers: Record<string, string>, kindHint: FixedIncomeKind = "fd"): FixedIncomeTerms | null {
  const kind: FixedIncomeKind = identifiers.kind === "bond" || identifiers.kind === "fd" || identifiers.kind === "rd" ? identifiers.kind : kindHint;
  const instalment = decOrNull(identifiers.instalment);
  const months = identifiers.months !== undefined ? Number.parseInt(identifiers.months, 10) : NaN;
  const principal = decOrNull(identifiers.principal) ?? (kind === "rd" && instalment && Number.isFinite(months) ? instalment.times(months) : null);
  const rate = decOrNull(identifiers.rate);
  const couponRate = decOrNull(identifiers.couponRate);
  const faceValue = decOrNull(identifiers.faceValue);
  const startDate = identifiers.startDate ?? "";
  const maturityDate = identifiers.maturityDate ?? "";
  if (!principal || principal.lte(0)) return null;
  if (!isIsoDate(startDate) || !isIsoDate(maturityDate) || maturityDate <= startDate) return null;
  if ((kind === "fd" || kind === "rd") && (!rate || rate.lt(0))) return null;
  if (kind === "bond" && !couponRate && !rate) return null;
  if (kind === "rd" && (!instalment || instalment.lte(0) || !Number.isFinite(months) || months <= 0)) return null;

  const terms: FixedIncomeTerms = {
    kind,
    principal,
    rate: rate ?? couponRate ?? D(0),
    startDate,
    maturityDate,
    compounding: oneOf(identifiers.compounding, COMPOUNDINGS, "quarterly"),
    payout: oneOf(identifiers.payout, PAYOUTS, "cumulative"),
  };
  if (faceValue && faceValue.gt(0)) terms.faceValue = faceValue;
  if (couponRate) terms.couponRate = couponRate;
  if (identifiers.couponFrequency) terms.couponFrequency = oneOf(identifiers.couponFrequency, COUPON_FREQUENCIES, "yearly");
  if (identifiers.principalFrequency) terms.principalFrequency = oneOf(identifiers.principalFrequency, COUPON_FREQUENCIES, "at_maturity");
  if (identifiers.issuer) terms.issuer = identifiers.issuer;
  if (identifiers.platform) terms.platform = identifiers.platform;
  if (identifiers.reference) terms.reference = identifiers.reference;
  if (identifiers.autoRenew === "true" || identifiers.autoRenew === "1") terms.autoRenew = true;
  if (identifiers.convention) terms.convention = oneOf(identifiers.convention, CONVENTIONS, "periodic");
  if (identifiers.rounding) terms.rounding = oneOf(identifiers.rounding, ROUNDINGS, "none");
  const maturityAmount = decOrNull(identifiers.maturityAmount);
  if (maturityAmount && maturityAmount.gt(0)) terms.maturityAmount = maturityAmount;
  const termMonths = identifiers.termMonths !== undefined ? Number.parseInt(identifiers.termMonths, 10) : NaN;
  const termDays = identifiers.termDays !== undefined ? Number.parseInt(identifiers.termDays, 10) : NaN;
  if (Number.isFinite(termMonths) && termMonths >= 0) terms.termMonths = termMonths;
  if (Number.isFinite(termDays) && termDays >= 0) terms.termDays = termDays;
  if ((terms.termMonths ?? 0) + (terms.termDays ?? 0) <= 0) {
    delete terms.termMonths;
    delete terms.termDays;
  }
  const assumed = (identifiers.assumed ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x): x is AssumableKey => (ASSUMABLE_KEYS as readonly string[]).includes(x));
  if (assumed.length > 0) terms.assumed = [...new Set(assumed)];
  if (kind === "rd") {
    terms.instalment = instalment!;
    terms.months = months;
    terms.unit = "rupee";
  } else if (kind === "fd") {
    terms.unit = oneOf(identifiers.unit, ["deposit", "rupee"] as const, "deposit");
  }
  if (kind === "bond") {
    terms.couponRate ??= terms.rate;
    terms.couponFrequency ??= "yearly";
    terms.faceValue ??= principal;
  }
  return terms;
}

/** Terms → identifiers values (strings only; Decimals in canonical form). */
export function serialiseTerms(t: FixedIncomeTerms): Record<string, string> {
  const out: Record<string, string> = {
    kind: t.kind,
    principal: t.principal.toFixed(),
    rate: t.rate.toFixed(),
    startDate: t.startDate,
    maturityDate: t.maturityDate,
    compounding: t.compounding,
    payout: t.payout,
  };
  if (t.faceValue) out.faceValue = t.faceValue.toFixed();
  if (t.couponRate) out.couponRate = t.couponRate.toFixed();
  if (t.couponFrequency) out.couponFrequency = t.couponFrequency;
  if (t.principalFrequency) out.principalFrequency = t.principalFrequency;
  if (t.issuer) out.issuer = t.issuer;
  if (t.platform) out.platform = t.platform;
  if (t.instalment) out.instalment = t.instalment.toFixed();
  if (t.months !== undefined) out.months = String(t.months);
  if (t.unit) out.unit = t.unit;
  if (t.reference) out.reference = t.reference;
  if (t.autoRenew) out.autoRenew = "true";
  if (t.convention) out.convention = t.convention;
  if (t.rounding) out.rounding = t.rounding;
  if (t.maturityAmount) out.maturityAmount = t.maturityAmount.toFixed();
  if (t.termMonths !== undefined) out.termMonths = String(t.termMonths);
  if (t.termDays !== undefined) out.termDays = String(t.termDays);
  if (t.assumed && t.assumed.length > 0) out.assumed = t.assumed.join(",");
  return out;
}

/** RBI caps a single fixed deposit's term at ten years: a longer span between start and maturity is several terms. */
export const MAX_TERM_MONTHS = 120;

/**
 * A deposit's term length. The stored term when there is one; else the span from start to maturity in
 * whole months (or in days when it is not whole months). An auto-renewing deposit's span may already be
 * several rolled terms (each roll writes the new maturity back), so its inferred term is an assumption, and
 * a span beyond the ten-year cap cannot be one term at all: twelve months is assumed.
 */
export function depositTerm(t: Pick<FixedIncomeTerms, "startDate" | "maturityDate" | "termMonths" | "termDays" | "autoRenew" | "assumed">): { months: number; days: number; assumed: boolean } {
  if (t.termMonths !== undefined || t.termDays !== undefined) return { months: t.termMonths ?? 0, days: t.termDays ?? 0, assumed: isAssumed(t, "termMonths") };
  let months = Math.max(0, monthsBetween(t.startDate, t.maturityDate));
  if (months > 0 && addMonthsIso(t.startDate, months) > t.maturityDate) months--;
  const exact = addMonthsIso(t.startDate, months) === t.maturityDate;
  if (months > MAX_TERM_MONTHS || (months === MAX_TERM_MONTHS && !exact)) return { months: 12, days: 0, assumed: true };
  if (exact && months > 0) return { months, days: 0, assumed: !!t.autoRenew };
  return { months: 0, days: Math.max(1, daysBetweenIso(t.startDate, t.maturityDate)), assumed: !!t.autoRenew };
}

/**
 * An auto-renewing deposit's maturity, rolled forward by its term until it is after `asOf`: a 12-month
 * deposit from 2020-01-10 is, on 2024-06-30, in the term that ends 2025-01-10, and on 2025-02-01 in the
 * one that ends 2026-01-10 (not five years on: the term is kept, never re-read from the rolled span).
 */
export function rolledMaturity(t: Pick<FixedIncomeTerms, "startDate" | "maturityDate" | "termMonths" | "termDays" | "autoRenew" | "assumed">, asOf: IsoDate): IsoDate {
  if (t.maturityDate > asOf) return t.maturityDate;
  const { months, days } = depositTerm(t);
  if (days === 0 && months > 0) {
    // a maturity on the start's grid rolls along that grid, so a 31st stays a 31st where the month has one
    const span = monthsBetween(t.startDate, t.maturityDate);
    const onGrid = span > 0 && span % months === 0 && addMonthsIso(t.startDate, span) === t.maturityDate;
    const base = onGrid ? t.startDate : t.maturityDate;
    for (let k = onGrid ? span / months + 1 : 1; ; k++) {
      const m = addMonthsIso(base, months * k);
      if (m > asOf) return m;
    }
  }
  let m = t.maturityDate;
  while (m <= asOf) m = addDaysIso(addMonthsIso(m, months), Math.max(days, months > 0 ? 0 : 1));
  return m;
}

export function monthsBetween(a: IsoDate, b: IsoDate): number {
  const [ay, am] = a.split("-").map(Number) as [number, number, number];
  const [by, bm] = b.split("-").map(Number) as [number, number, number];
  return (by - ay) * 12 + (bm - am);
}

function daysBetweenIso(a: IsoDate, b: IsoDate): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function addDaysIso(iso: IsoDate, n: number): IsoDate {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

function addMonthsIso(iso: IsoDate, n: number): IsoDate {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/** Merge terms into an existing identifiers map, replacing only term keys. */
export function withTerms(identifiers: Record<string, string>, t: FixedIncomeTerms): Record<string, string> {
  const out = { ...identifiers };
  for (const k of [...TERM_KEYS, "kind"]) delete out[k];
  return { ...out, ...serialiseTerms(t) };
}

/** Terms of an instrument row, or null when it is not fixed income or its terms are incomplete. */
export function termsOf(instrument: Pick<Instrument, "kind" | "identifiers">): FixedIncomeTerms | null {
  const kind = fiKindOf(instrument.kind);
  if (!kind) return null;
  return parseTerms(instrument.identifiers, kind);
}
