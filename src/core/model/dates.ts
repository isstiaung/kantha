// All dates are ISO `YYYY-MM-DD` strings; timestamps are ISO 8601 UTC strings.
export type IsoDate = string;
export type IsoTimestamp = string;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(s: string): s is IsoDate {
  if (!ISO_DATE.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * The user's calendar date where the app runs (local time zone), not UTC: in India a UTC date is a
 * day behind until 05:30, which made deposits read as not yet matured and values a day stale.
 */
export function today(): IsoDate {
  return localDate(new Date());
}

/** The local calendar date of an instant. */
export function localDate(d: Date): IsoDate {
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function nowIso(): IsoTimestamp {
  return new Date().toISOString();
}

export function toIsoDate(d: Date): IsoDate {
  return d.toISOString().slice(0, 10);
}

export function parseIsoDate(s: IsoDate): Date {
  return new Date(s + "T00:00:00Z");
}

export function addDays(s: IsoDate, n: number): IsoDate {
  // most steps stay inside a month: only the day changes, and no Date is made (this runs lakhs of times for one page)
  if (s.length === 10) {
    const day = (s.charCodeAt(8) - 48) * 10 + s.charCodeAt(9) - 48 + n;
    const month = (s.charCodeAt(5) - 48) * 10 + s.charCodeAt(6) - 48;
    if (day >= 1 && day <= 28 && month >= 1 && month <= 12 && Number.isInteger(n)) return s.slice(0, 8) + (day < 10 ? "0" : "") + day;
  }
  const d = parseIsoDate(s);
  d.setUTCDate(d.getUTCDate() + n);
  return toIsoDate(d);
}

export function compareDates(a: IsoDate, b: IsoDate): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function minDate(a: IsoDate, b: IsoDate): IsoDate {
  return a < b ? a : b;
}

export function maxDate(a: IsoDate, b: IsoDate): IsoDate {
  return a > b ? a : b;
}

/** Inclusive daily range. */
export function eachDay(from: IsoDate, to: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Last day of each month touched by [from, to], clamped to `to`. */
export function eachMonthEnd(from: IsoDate, to: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  let cur = parseIsoDate(from);
  while (true) {
    const end = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 0));
    const iso = toIsoDate(end);
    if (iso >= to) {
      out.push(to);
      break;
    }
    out.push(iso);
    cur = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 1));
  }
  return out;
}

/** Days between two ISO dates (b - a). */
export function daysBetween(a: IsoDate, b: IsoDate): number {
  return Math.round((parseIsoDate(b).getTime() - parseIsoDate(a).getTime()) / 86_400_000);
}
