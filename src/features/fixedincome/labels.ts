// How a deposit's interest convention and its assumptions read on the page.

import { conventionOf, depositTerm, institutionConvention, isAssumed, maturityGap, roundingOf, type Convention, type FixedIncomeTerms, type MaturityRounding } from "@/core/fixedincome";

export const CONVENTION_LABELS: Record<Convention, string> = {
  periodic: "Per period: (1 + r/4) a quarter, simple interest for a part-quarter",
  act_act: "Actual days: each quarter's interest on its days at 1/365 (1/366 in a leap year)",
};

export const ROUNDING_LABELS: Record<MaturityRounding, string> = {
  none: "Not rounded",
  nearest: "To the nearest rupee",
  down: "Down to the rupee",
};

/** One line for the holdings table: the convention in use and where it comes from. */
export function conventionSummary(t: FixedIncomeTerms): { text: string; basis: string; assumed: boolean } {
  const c = conventionOf(t);
  const r = roundingOf(t);
  const text = `${c === "act_act" ? "actual days" : "per quarter"}${r === "nearest" ? ", nearest ₹" : r === "down" ? ", rounded down" : ""}`;
  const gap = maturityGap(t);
  if (t.convention && gap !== null && gap.isZero()) return { text, basis: "matches the bank's maturity amount", assumed: false };
  if (t.convention) return { text, basis: "set on the deposit", assumed: false };
  const known = institutionConvention(t.issuer).known;
  return { text, basis: known ? `${t.issuer}'s usual` : "no bank figure to check", assumed: true };
}

/** "renews every 12 months (assumed)" for an auto-renewing deposit, else null. */
export function renewalSummary(t: FixedIncomeTerms): { text: string; assumed: boolean } | null {
  if (!t.autoRenew) return null;
  const term = depositTerm(t);
  const parts = [term.months > 0 ? `${term.months} month${term.months === 1 ? "" : "s"}` : "", term.days > 0 ? `${term.days} day${term.days === 1 ? "" : "s"}` : ""].filter(Boolean);
  return { text: `renews every ${parts.join(" ")}`, assumed: term.assumed };
}

export function rateAssumed(t: FixedIncomeTerms): boolean {
  return isAssumed(t, "rate");
}
