// Reporting periods and Indian financial-year arithmetic. Pure TS; a financial year's name comes from the app's texts.
//
// A period is a half-open window of flows (from, to] with values measured at the END of `from` and the
// END of `to`. That is why "ALL" starts the day before the first transaction: the opening value is zero
// and the first deposit is counted as a flow rather than folded into the opening value.

import { addDays, eachDay, eachMonthEnd, type IsoDate } from "@/core/model/dates";
import { financialYear } from "@/strings/format";

export type PeriodKind = "1Y" | "3Y" | "5Y" | "YTD" | "FY" | "ALL";
export const PERIOD_KINDS: readonly PeriodKind[] = ["1Y", "3Y", "5Y", "YTD", "FY", "ALL"];

export interface PeriodRange {
  kind: PeriodKind;
  from: IsoDate;
  to: IsoDate;
  /** True when the requested window started before the ledger did and was pulled forward to inception. */
  clamped: boolean;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

/** Calendar-month shift; the day is clamped to the target month's length (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(iso: IsoDate, n: number): IsoDate {
  const y = +iso.slice(0, 4);
  const m = +iso.slice(5, 7) - 1;
  const d = +iso.slice(8, 10);
  const total = y * 12 + m + n;
  const ny = Math.floor(total / 12);
  const nm = total - ny * 12;
  return `${ny}-${pad2(nm + 1)}-${pad2(Math.min(d, daysInMonth(ny, nm + 1)))}`;
}

export function addYears(iso: IsoDate, n: number): IsoDate {
  return addMonths(iso, n * 12);
}

/** Indian financial year containing `date`, named by its starting calendar year: 2024 for 2024-04-01 to 2025-03-31. */
export function indianFy(date: IsoDate): number {
  const y = +date.slice(0, 4);
  const m = +date.slice(5, 7);
  return m >= 4 ? y : y - 1;
}

/** A financial year as every text names it: "FY 2026-27". */
export function fyLabel(startYear: number): string {
  return financialYear(startYear);
}

export function fyRange(startYear: number): { from: IsoDate; to: IsoDate } {
  return { from: `${startYear}-04-01`, to: `${startYear + 1}-03-31` };
}

/**
 * Window for a standard period ending at `asOf`. `earliest` is the first ledger date (null = empty ledger);
 * windows never start before the day preceding it.
 */
export function periodRange(kind: PeriodKind, asOf: IsoDate, earliest: IsoDate | null): PeriodRange {
  const inception = earliest ? addDays(earliest, -1) : asOf;
  let from: IsoDate;
  switch (kind) {
    case "1Y":
      from = addYears(asOf, -1);
      break;
    case "3Y":
      from = addYears(asOf, -3);
      break;
    case "5Y":
      from = addYears(asOf, -5);
      break;
    case "YTD":
      from = `${+asOf.slice(0, 4) - 1}-12-31`;
      break;
    case "FY":
      from = `${indianFy(asOf)}-03-31`;
      break;
    case "ALL":
      from = inception;
      break;
  }
  const clamped = from < inception;
  if (clamped) from = inception;
  if (from > asOf) from = asOf;
  return { kind, from, to: asOf, clamped };
}

/**
 * Report dates (the Returns chart): daily up to three years, month-ends beyond; always includes both ends.
 * The TWR does not depend on this sampling: every day with a flow is valued on top of these (returns.ts).
 */
export function sampleDates(from: IsoDate, to: IsoDate): IsoDate[] {
  if (from >= to) return [from];
  const span = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  if (span <= 366 * 3) return eachDay(from, to);
  const dates = eachMonthEnd(from, to).filter((d) => d > from);
  return [from, ...dates];
}
