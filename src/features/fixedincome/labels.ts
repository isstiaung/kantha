// How a deposit's interest convention and its estimates read on the page.

import { conventionOf, depositTerm, institutionConvention, isAssumed, maturityGap, roundingOf, type Convention, type FixedIncomeTerms, type MaturityRounding } from "@/core/fixedincome";
import { t, type StringKey } from "@/strings";

const CONVENTION_KEY: Record<Convention, StringKey> = {
  periodic: "fixedincome.convention.periodic",
  act_act: "fixedincome.convention.actAct",
};

const ROUNDING_KEY: Record<MaturityRounding, StringKey> = {
  none: "fixedincome.convention.roundingNone",
  nearest: "fixedincome.convention.roundingNearest",
  down: "fixedincome.convention.roundingDown",
};

export const conventionLabel = (c: Convention): string => t(CONVENTION_KEY[c]);
export const roundingLabel = (r: MaturityRounding): string => t(ROUNDING_KEY[r]);

/** The way interest is counted, by the deposit's own compounding: a yearly one is never said to go by the quarter. */
function conventionText(terms: FixedIncomeTerms): string {
  const way = conventionOf(terms) === "act_act" ? t("fixedincome.convention.summaryDays") : t(`fixedincome.convention.summaryPeriod.${terms.compounding}`);
  const rounding = roundingOf(terms);
  return rounding === "none" ? way : t(rounding === "nearest" ? "fixedincome.convention.summaryNearest" : "fixedincome.convention.summaryDown", { way });
}

/** One line for the holdings table: the convention in use and where it comes from. */
export function conventionSummary(terms: FixedIncomeTerms): { text: string; basis: string; assumed: boolean } {
  const text = conventionText(terms);
  const gap = maturityGap(terms);
  if (terms.convention && gap !== null && gap.isZero()) return { text, basis: t("fixedincome.convention.basisAgrees"), assumed: false };
  if (terms.convention) return { text, basis: t("fixedincome.convention.basisChosen"), assumed: false };
  const known = institutionConvention(terms.issuer).known;
  return { text, basis: known && terms.issuer ? t("fixedincome.convention.basisUsual", { issuer: terms.issuer }) : t("fixedincome.convention.basisNone"), assumed: true };
}

/** A term in words: "12 months", "45 days", "12 months and 15 days". */
export function termText(term: { months: number; days: number }): string {
  const months = term.months > 0 ? t("fixedincome.term.months", { count: term.months }) : "";
  const days = term.days > 0 ? t("fixedincome.term.days", { count: term.days }) : "";
  return months && days ? t("fixedincome.term.monthsAndDays", { months, days }) : months || days;
}

/** "Renews every 12 months", with whether the term is an estimate, for an auto-renewing deposit, else null. */
export function renewalSummary(terms: FixedIncomeTerms): { text: string; assumed: boolean } | null {
  if (!terms.autoRenew) return null;
  const term = depositTerm(terms);
  return { text: t("fixedincome.term.renewsEvery", { term: termText(term) }), assumed: term.assumed };
}

export function rateAssumed(terms: FixedIncomeTerms): boolean {
  return isAssumed(terms, "rate");
}
