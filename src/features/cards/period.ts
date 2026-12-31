// The days the Cards pages show figures for: the same choice as Spending's (financial years, calendar years or months, or all
// time), from the first day anything of a card is on. Pure, so that the list and a card's page agree on what a choice means.
import { cashFlowPeriods, type CashFlowPeriod, type CashFlowStep } from "@/core/cashflow";
import type { IsoDate } from "@/core/model/dates";

/** The choice that is no period: every day from the first. */
export const ALL = "all";

export interface CardRange {
  /** A period's key, or `ALL`. */
  key: string;
  from: IsoDate;
  to: IsoDate;
  /** Today falls inside: the period is not over. */
  soFar: boolean;
  /** The period chosen; null for all time. */
  period: CashFlowPeriod | null;
}

export interface CardPeriods {
  periods: CashFlowPeriod[];
  range: CardRange;
}

/**
 * The periods there are from `first` to `asOf`, and the days of the one chosen: `picked` is a period's key, `ALL`, or null
 * for the period `asOf` falls in. A key that is no period here (a period chosen on another card, before this one's first
 * day) is the latest period. With nothing of the card on any day, the periods are today's alone.
 */
export function cardPeriods(step: CashFlowStep, picked: string | null, first: IsoDate | null, asOf: IsoDate): CardPeriods {
  const start = first === null || first > asOf ? asOf : first;
  const periods = cashFlowPeriods(step, start, asOf);
  if (picked === ALL) return { periods, range: { key: ALL, from: start, to: asOf, soFar: true, period: null } };
  const p = periods.find((x) => x.key === picked) ?? periods[periods.length - 1]!;
  return { periods, range: { key: p.key, from: p.from < start ? start : p.from, to: p.to, soFar: p.soFar, period: p } };
}

/** What a link from the list passes a card's page, so that it opens on the days the list was showing. */
export interface CardsOpenState {
  step: CashFlowStep;
  picked: string | null;
}

const STEPS: readonly string[] = ["fy", "year", "month"] satisfies CashFlowStep[];

/** The choice of days a router state carries; null for any other state, or none. */
export function openedOn(state: unknown): CardsOpenState | null {
  if (typeof state !== "object" || state === null) return null;
  const { step, picked } = state as { step?: unknown; picked?: unknown };
  if (typeof step !== "string" || !STEPS.includes(step)) return null;
  return { step: step as CashFlowStep, picked: typeof picked === "string" ? picked : null };
}
