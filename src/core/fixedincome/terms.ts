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
  issuer?: string;
  platform?: string;
  /** RD: monthly instalment and number of instalments (principal = instalment × months). */
  instalment?: Dec;
  months?: number;
  /** FD/RD: how a position unit is counted; see FixedIncomeUnit. RDs are always rupee units. */
  unit?: FixedIncomeUnit;
  /** Bank's deposit number, when known. */
  reference?: string;
}

/** A printed deposit number may mask its middle digits ("12345XXXXX67890"); it matches a full number of the same length digit for digit elsewhere. */
export function referenceMatches(full: string, printed: string): boolean {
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
  "issuer",
  "platform",
  "instalment",
  "months",
  "unit",
  "reference",
] as const;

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
  if (identifiers.issuer) terms.issuer = identifiers.issuer;
  if (identifiers.platform) terms.platform = identifiers.platform;
  if (identifiers.reference) terms.reference = identifiers.reference;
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
  if (t.issuer) out.issuer = t.issuer;
  if (t.platform) out.platform = t.platform;
  if (t.instalment) out.instalment = t.instalment.toFixed();
  if (t.months !== undefined) out.months = String(t.months);
  if (t.unit) out.unit = t.unit;
  if (t.reference) out.reference = t.reference;
  return out;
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
