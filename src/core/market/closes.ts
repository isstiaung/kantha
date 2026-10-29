// When a day's prices are final: once every feed has closed that day. One rule for the snapshot's as-of date and for whether
// a refresh has made it final, so the two cannot disagree.

import { addDays, toIsoDate, type IsoDate } from "@/core/model/dates";

/**
 * A day D is closed by every feed at 00:30 UTC on D+1 (06:00 IST). The latest closes: Yahoo's US sessions at 20:00 UTC (21:00
 * in winter); Frankfurter's FX rates on the UTC day, at 00:00 UTC; NSE, AMFI NAVs (published by 23:00 IST, 17:30
 * UTC) and IBJA's closing rate earlier still. Half an hour of margin past the UTC midnight.
 */
export const FEEDS_CLOSED_AFTER_UTC_MIDNIGHT_MS = 30 * 60 * 1000;

/** The instant every feed has closed `day`. */
export function dayClosedAt(day: IsoDate): number {
  return Date.parse(`${addDays(day, 1)}T00:00:00Z`) + FEEDS_CLOSED_AFTER_UTC_MIDNIGHT_MS;
}

/**
 * The last complete day: the latest D every feed has closed by `now`. A price, NAV or rate dated after it can still change (a
 * US close captured mid-session, IBJA's opening rate; a refresh re-fetches from the latest stored date inclusive).
 */
export function lastCompleteDay(now: Date = new Date()): IsoDate {
  return addDays(toIsoDate(new Date(now.getTime() - FEEDS_CLOSED_AFTER_UTC_MIDNIGHT_MS)), -1);
}
