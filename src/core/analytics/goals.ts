// Goal buckets: how funded a goal is from its linked accounts/holdings, when it gets there at an assumed
// growth rate, and what a monthly top-up would have to be. Pure TS; numbers inside the solvers, Decimal
// at the boundary. Growth compounds annually at `expectedReturnPct` (or an override), ACT/365.

import type { Goal, GoalLink } from "@/core/db/schema";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, type IsoDate } from "@/core/model/dates";
import type { ValuedPosition } from "@/core/engine/valuation";

export interface GoalLinkValue {
  link: GoalLink;
  /** INR value of what the link points at, before `allocationPct`. */
  grossInr: Dec;
  /** grossInr x allocationPct / 100. */
  valueInr: Dec;
  /** Positions behind the link that could not be valued. */
  unpriced: number;
  /**
   * The most that all goals together claim of any one thing behind this link, in per cent. Above 100, the same money is counted
   * more than once: two goals each given the whole of one account, or an account in one and a holding inside it in another.
   */
  claimedPct: Dec;
}

export interface GoalProgress {
  goal: Goal;
  asOf: IsoDate;
  links: GoalLinkValue[];
  linkedValueInr: Dec;
  fundedPct: Dec;
  /** Target minus linked value today (negative = surplus). */
  shortfallInr: Dec;
  /** Annual growth rate used for the projections, as a percentage. */
  growthPct: Dec;
  /** Linked value compounded to the target date with no further contributions. */
  projectedAtTargetInr: Dec;
  /** Target minus projected value at the target date (negative = surplus). */
  projectedShortfallInr: Dec;
  /** When the linked value alone reaches the target at the growth rate; null when it never will. */
  projectedDate: IsoDate | null;
  /** Monthly contribution (end of month) needed to reach the target by the target date; null when the date has passed. */
  monthlyContributionInr: Dec | null;
  monthsLeft: number;
}

/** Whether a link counts a position: any in its account, its instrument in any account, or the one inside the other. */
function pointsAt(link: GoalLink, v: ValuedPosition): boolean {
  if (v.assetClass === "projected" || (link.accountId === null && link.instrumentId === null)) return false;
  return (link.accountId === null || v.position.accountId === link.accountId) && (link.instrumentId === null || v.position.instrumentId === link.instrumentId);
}

/** See `GoalLinkValue.claimedPct`: over every goal's links, not only this goal's. */
export function claimedPct(link: GoalLink, all: readonly GoalLink[], valued: readonly ValuedPosition[]): Dec {
  let most = link.allocationPct;
  for (const v of valued) {
    if (!pointsAt(link, v)) continue;
    const claimed = all.reduce((sum, l) => (pointsAt(l, v) ? sum.plus(l.allocationPct) : sum), ZERO);
    if (claimed.gt(most)) most = claimed;
  }
  return most;
}

/** INR value a link refers to: an account (all its positions), an instrument (across accounts), or one inside the other. */
export function linkValue(link: GoalLink, valued: readonly ValuedPosition[]): { grossInr: Dec; unpriced: number } {
  let gross = ZERO;
  let unpriced = 0;
  for (const v of valued) {
    if (!pointsAt(link, v)) continue;
    if (v.valueInr === null) unpriced++;
    else gross = gross.plus(v.valueInr);
  }
  return { grossInr: gross, unpriced };
}

/** Months from `asOf` to `target`, rounded to the nearest whole month; 0 when the target has passed. */
export function monthsBetween(asOf: IsoDate, target: IsoDate): number {
  const days = daysBetween(asOf, target);
  return days <= 0 ? 0 : Math.max(1, Math.round(days / 30.4375));
}

/**
 * Level monthly payment that grows `present` to `target` in `months` at annual rate `g` (fraction),
 * contributions at month end. Returns 0 when the target is already covered by growth alone.
 */
export function monthlyContribution(present: number, target: number, months: number, g: number): number {
  if (months <= 0) return NaN;
  const m = Math.pow(1 + g, 1 / 12) - 1;
  const growth = Math.pow(1 + m, months);
  const need = target - present * growth;
  if (need <= 0) return 0;
  return m === 0 ? need / months : (need * m) / (growth - 1);
}

/** Years until `present` compounds to `target` at `g`; null when it never does. */
export function yearsToReach(present: number, target: number, g: number): number | null {
  if (present >= target) return 0;
  if (present <= 0 || g <= 0) return null;
  return Math.log(target / present) / Math.log(1 + g);
}

export function goalProgress(goal: Goal, links: readonly GoalLink[], valued: readonly ValuedPosition[], asOf: IsoDate, opts: { growthPct?: Dec } = {}): GoalProgress {
  const linkValues: GoalLinkValue[] = links
    .filter((l) => l.goalId === goal.id)
    .map((link) => {
      const { grossInr, unpriced } = linkValue(link, valued);
      return { link, grossInr, valueInr: grossInr.times(link.allocationPct).div(100), unpriced, claimedPct: claimedPct(link, links, valued) };
    });
  let linked = ZERO;
  for (const l of linkValues) linked = linked.plus(l.valueInr);

  const growthPct = opts.growthPct ?? goal.expectedReturnPct;
  const g = growthPct.div(100).toNumber();
  const target = goal.targetAmount;
  const fundedPct = target.isZero() ? ZERO : linked.div(target).times(100);
  const years = Math.max(0, daysBetween(asOf, goal.targetDate)) / 365;
  const projected = D(linked.toNumber() * Math.pow(1 + g, years));
  const months = monthsBetween(asOf, goal.targetDate);
  const pmt = monthlyContribution(linked.toNumber(), target.toNumber(), months, g);
  const yrs = yearsToReach(linked.toNumber(), target.toNumber(), g);

  return {
    goal,
    asOf,
    links: linkValues,
    linkedValueInr: linked,
    fundedPct,
    shortfallInr: target.minus(linked),
    growthPct,
    projectedAtTargetInr: projected,
    projectedShortfallInr: target.minus(projected),
    projectedDate: yrs === null ? null : addDays(asOf, Math.ceil(yrs * 365)),
    monthlyContributionInr: Number.isNaN(pmt) ? null : D(pmt),
    monthsLeft: months,
  };
}
