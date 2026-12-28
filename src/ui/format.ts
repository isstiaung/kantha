// How the pages write money, quantities and days: the app's one way of writing them (strings/format.ts), under the names
// the pages have always used.

import type { Dec } from "@/core/model/decimal";
import { t } from "@/strings";
import { day, dayTime, moneyFixed, percent, rupeesShort } from "@/strings/format";

/**
 * Money for display, to exactly `digits` decimals so a column lines up. Rounds for display only — never feed the result back
 * into math. A currency gets its sign; any other code is a plain number plus the code.
 */
export const fmtMoney = (v: Dec | null | undefined, currency = "INR", digits = 2): string => moneyFixed(v, currency, digits);

/**
 * The price of one unit, for a column: two decimals, four where the price has them (a NAV), and for a price below one as many as
 * show its first four figures, so one at 0.00254 is never "0.00".
 */
export function fmtPrice(v: Dec | null | undefined, currency = "INR"): string {
  if (v === null || v === undefined) return t("terms.format.none");
  const most = v.isZero() || v.abs().gte(1000) ? 2 : v.abs().gte(1) ? 4 : Math.min(12, 3 - v.e);
  return moneyFixed(v, currency, Math.max(2, v.toDecimalPlaces(most).decimalPlaces()));
}

/** Compact INR: ₹12.3L, ₹4.56Cr. Rounds to whole rupees before picking the unit, so ₹99,999.5 reads ₹1L and ₹99,99,999.9 reads ₹1Cr. */
export const fmtInrCompact = (v: Dec | null | undefined): string => rupeesShort(v);

/** A quantity as it is, ungrouped: it is also what a form's field is filled with. */
export function fmtQty(v: Dec | null | undefined, maxDigits = 8): string {
  if (v === null || v === undefined) return t("terms.format.none");
  return v.toDecimalPlaces(maxDigits).toFixed();
}

export const fmtPct = (v: number | null | undefined, digits = 1): string => percent(v, digits);

/** ISO date (or timestamp) → 24 Dec 2026; anything else shows as a dash rather than sliced nonsense. */
export const fmtDate = (iso: string | null | undefined): string => day(iso);

/** A stored timestamp (UTC, "2026-12-21T04:37:52.000Z") in this computer's local time: 21 Dec 2026, 10:07. A bare date shows as a date. */
export const fmtDateTime = (iso: string | null | undefined): string => dayTime(iso);

export function titleCase(s: string): string {
  return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
