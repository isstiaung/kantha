// What the Advance tax tab works out that is more than layout: what each figure may be shown as (an amount, a floor, nil or
// not known yet), which instalment is next, the sentences on whether anything is due, and the words for the codes advance.ts
// gives. No DOM, so vitest runs it.

import { D, ZERO, type Dec } from "@/core/model/decimal";
import { ADVANCE_TAX_CAVEATS, DIVIDEND_SURCHARGE_CAP, TDS_KINDS, type AdvanceInstalment, type AdvanceTaxCaveat, type AdvanceTaxCode, type AdvanceTaxEstimate, type AdvanceTaxSection, type TdsKind } from "@/core/tax";
import { t, type StringKey } from "@/strings";
import { exactPercent, financialYear, list, money } from "@/strings/format";

// -- what a figure may be shown as ------------------------------------------------------------------------------------------

/**
 * How far the instalment amounts can be trusted: `known` (a slab rate is set, or nothing needs one, and tax is due); `floor`
 * (tax is due, and tax at the slab rate is missing from it); `nil` (everything is counted and it is under the threshold);
 * `unknown` (under the threshold only because tax at the slab rate is missing: a zero would be no answer).
 */
export type AmountsAre = "known" | "floor" | "nil" | "unknown";

export function amountsAre(e: Pick<AdvanceTaxEstimate, "complete" | "threshold">): AmountsAre {
  if (e.threshold === null) return "unknown";
  if (e.threshold.met) return e.complete ? "known" : "floor";
  return e.complete ? "nil" : "unknown";
}

/** One line of "this year so far": an amount of income, and the tax on it when it can be worked out. */
export interface SoFarRow {
  what: "gains" | "interest" | "dividends";
  amount: Dec;
  /** Null: the tax needs the slab rate. */
  tax: Dec | null;
  /** Gains only: the part taxed at the slab rate that `tax` leaves out for want of a rate (zero when none). */
  slabLeftOut: Dec;
}

/** Gains taxed after set-off and the yearly limit, interest and dividends, each with its tax or the lack of one. */
export function soFarRows(e: Pick<AdvanceTaxEstimate, "gains" | "interest" | "dividends">): SoFarRow[] {
  const settlement = e.gains.settlement;
  const taxed = settlement ? settlement.buckets.reduce((acc, b) => acc.plus(b.taxable), ZERO) : ZERO;
  // an amount of nothing needs no rate: its tax is nothing
  const taxOn = (x: { amount: Dec; tax: Dec | null }): Dec | null => (x.tax === null && x.amount.isZero() ? ZERO : x.tax);
  return [
    { what: "gains", amount: taxed, tax: e.gains.tax, slabLeftOut: settlement && !settlement.estimate.complete ? e.gains.slabTaxable : ZERO },
    { what: "interest", amount: e.interest.amount, tax: taxOn(e.interest), slabLeftOut: ZERO },
    { what: "dividends", amount: e.dividends.amount, tax: taxOn(e.dividends), slabLeftOut: ZERO },
  ];
}

export const TDS_KEY: Readonly<Record<TdsKind, StringKey>> = { interest: "tax.advance.tds.interest", dividend: "tax.advance.tds.dividend", other: "tax.advance.tds.otherIncome" };

/** What the TDS was cut on, as a list: "₹300 on interest and ₹77 on dividends"; null when there is none. */
export function tdsKindsText(e: Pick<AdvanceTaxEstimate, "tds">): string | null {
  const parts = TDS_KINDS.filter((k) => !e.tds.byKind[k].isZero()).map((k) => t(TDS_KEY[k], { amount: money(e.tds.byKind[k]) }));
  return parts.length === 0 ? null : list(parts);
}

// -- the instalments --------------------------------------------------------------------------------------------------------

export interface InstalmentRow extends AdvanceInstalment {
  /** Gone by, the next one to pay towards, or still to come. Nothing is "next" when no advance tax is due. */
  state: "passed" | "next" | "coming";
}

export function instalmentRows(e: Pick<AdvanceTaxEstimate, "instalments" | "next">): InstalmentRow[] {
  return e.instalments.map((i) => ({ ...i, state: i.passed ? "passed" : e.next !== null && e.next.due === i.due && e.next.kind === i.kind ? "next" : "coming" }));
}

// -- words ------------------------------------------------------------------------------------------------------------------

// The codes advance.ts gives only as a type, listed so that leaving one out does not compile.
const CODES: Record<AdvanceTaxCode, true> = { slab_rate_not_set: true, below_threshold: true, other_income_not_counted: true, outside_rules_sheet: true, surcharge_cap_start: true };
export const ADVANCE_TAX_CODES = Object.keys(CODES) as AdvanceTaxCode[];

type Worded = Pick<AdvanceTaxEstimate, "fy" | "sections" | "threshold" | "taxAfterTds">;

/** What a code's or a caveat's text may name: the year, the threshold, the tax counted, and every section number of the year's Act. */
function values(e: Worded): Record<string, string> {
  return {
    ...e.sections,
    year: financialYear(e.fy),
    threshold: e.threshold ? money(e.threshold.amount) : "",
    tax: money(e.taxAfterTds),
    cap: exactPercent(D(DIVIDEND_SURCHARGE_CAP)),
  };
}

/** What is so of this estimate, in words. A code with no text in the English catalog does not compile. */
export function advanceCodeText(code: AdvanceTaxCode, e: Worded): string {
  const key: StringKey = `tax.advance.codes.${code}`;
  return t(key, values(e));
}

/** What every estimate takes for granted, in words. */
export function advanceCaveatText(caveat: AdvanceTaxCaveat, e: Worded): string {
  const key: StringKey = `tax.advance.caveats.${caveat}`;
  return t(key, values(e));
}

/** The codes the page says where their figure is (the slab rate beside the tax, the threshold in its own sentence); the rest go in the notes. */
const SAID_IN_PLACE: ReadonlySet<AdvanceTaxCode> = new Set(["slab_rate_not_set", "below_threshold", "other_income_not_counted"]);
export const otherCodes = (e: Pick<AdvanceTaxEstimate, "codes">): AdvanceTaxCode[] => e.codes.filter((c) => !SAID_IN_PLACE.has(c));

/** The caveats the page says where they apply: the scope at the top, where it cannot be missed, and how payments are read beside the payments. */
const CAVEATS_SAID_IN_PLACE: ReadonlySet<AdvanceTaxCaveat> = new Set(["investment_income_only", "payments_taken_as_advance_tax"]);
/** The caveats in the notes: all but those said in place. */
export const noteCaveats = (e: Pick<AdvanceTaxEstimate, "caveats">): AdvanceTaxCaveat[] => e.caveats.filter((c) => !CAVEATS_SAID_IN_PLACE.has(c));

/** Whether advance tax is due on this income at all, in sentences. */
export function dueTexts(e: Worded & Pick<AdvanceTaxEstimate, "complete" | "codes">): string[] {
  if (e.threshold === null) return [t("tax.advance.due.noRule", { year: financialYear(e.fy) })];
  const v = values(e);
  if (e.threshold.met) return [e.complete ? t("tax.advance.due.met", { ...v }) : t("tax.advance.due.metFloor", { ...v })];
  // under the threshold only for want of a rate: "none is due" would be read as the answer, so that is said instead
  const out: string[] = [e.complete ? advanceCodeText("below_threshold", e) : t("tax.advance.due.unknown", { ...v })];
  if (e.codes.includes("other_income_not_counted")) out.push(advanceCodeText("other_income_not_counted", e));
  return out;
}

/** "Next: pay ₹X by 15 Mar 2027", when there is a next day; null when no advance tax is due. */
export function nextText(e: Pick<AdvanceTaxEstimate, "next" | "complete">): string | null {
  if (e.next === null) return null;
  const v = { amount: money(e.next.amount), day: e.next.due };
  if (e.next.amount.isZero()) return e.complete ? t("tax.advance.next.nothing", { ...v }) : t("tax.advance.next.nothingFloor", { ...v });
  return e.complete ? t("tax.advance.next.pay", { ...v }) : t("tax.advance.next.payAtLeast", { ...v });
}

const SECTION_KEY: Record<AdvanceTaxSection, StringKey> = {
  liability: "tax.advance.sections.liability",
  instalments: "tax.advance.sections.instalments",
  presumptive: "tax.advance.sections.presumptive",
  paidByYearEnd: "tax.advance.sections.paidByYearEnd",
  seniorCitizen: "tax.advance.sections.seniorCitizen",
  lateInstalments: "tax.advance.sections.lateInstalments",
  safeMargin: "tax.advance.sections.safeMargin",
  presumptiveLate: "tax.advance.sections.presumptiveLate",
  relief: "tax.advance.sections.relief",
  shortfall: "tax.advance.sections.shortfall",
};

/** The section numbers the year's Act gives, each with what it is about, in the module's own order. */
export function sectionTexts(e: Pick<AdvanceTaxEstimate, "sections">): string[] {
  return (Object.keys(SECTION_KEY) as AdvanceTaxSection[]).map((s) => t(SECTION_KEY[s], { section: e.sections[s] }));
}

/** Which Act the section numbers are of. */
export function actText(e: Pick<AdvanceTaxEstimate, "act">): string {
  return e.act === "2025" ? t("tax.advance.sections.act2025") : t("tax.advance.sections.act1961");
}

export { ADVANCE_TAX_CAVEATS };
