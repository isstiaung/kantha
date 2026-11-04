// Cell-level parsers for the generic importer. Pure functions, no I/O.

import { Decimal, type Dec } from "@/core/model/decimal";
import { isIsoDate, type IsoDate } from "@/core/model/dates";

export const DATE_FORMATS = [
  "auto",
  "DD/MM/YYYY",
  "DD-MM-YYYY",
  "DD/MM/YY",
  "DD-MM-YY",
  "YYYY-MM-DD",
  "MM/DD/YYYY",
  "MM/DD/YY",
  "DD-MMM-YYYY",
  "DD MMM YYYY",
  "DD-MMM-YY",
  "MMM DD, YYYY",
  "excel-serial",
] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

/** Concrete formats tried by `auto`, most specific first. Slash/dash numeric dates default to DD/MM. A bare five-digit integer may be an Excel serial; "50000.00" is a figure. */
const AUTO_ORDER: readonly Exclude<DateFormat, "auto">[] = [
  "YYYY-MM-DD",
  "DD-MMM-YYYY",
  "DD MMM YYYY",
  "DD-MMM-YY",
  "MMM DD, YYYY",
  "DD/MM/YYYY",
  "DD-MM-YYYY",
  "DD/MM/YY",
  "DD-MM-YY",
  "MM/DD/YYYY",
  "MM/DD/YY",
  "excel-serial",
];

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/** "12/03/2024 14:22:01", "2024-03-12T14:22:01Z", "12 Mar 2024 2:05 PM" → date part only. */
const TRAILING_TIME = /(?:[T\s]+\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:[AaPp][Mm])?\s*(?:Z|[+-]\d{2}:?\d{2}|UTC|IST|GMT)?)$/;

function stripTime(s: string): string {
  return s.replace(TRAILING_TIME, "").trim();
}

const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** "May", "Sept", "September" → 5/9/9; a word that is not a month's name or its abbreviation → null. */
function monthFromName(name: string): number | null {
  const n = name.toLowerCase();
  const m = MONTHS[n.slice(0, 3)];
  if (m === undefined) return null;
  return MONTH_NAMES[m - 1]!.startsWith(n) || n === "sept" ? m : null;
}

/**
 * Day, month name, year in one rule: an optional leading weekday ("Wed, "), the day with an optional
 * ordinal suffix, then the month name and a 2- or 4-digit year, each separated by a space, "-", "/",
 * ".", "," or nothing: "14 May 25", "14-May 2025", "14May2025", "14/May/2025", "14th May, 2025".
 */
const DAY_MONTH_NAME_RE =
  /^(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s*)?(\d{1,2})(?:st|nd|rd|th)?[\s\-/.,]*([A-Za-z]{3,9})\.?[\s\-/.,]*(\d{4}|\d{2})$/i;

function parseDayMonthName(s: string): IsoDate | null {
  const m = s.match(DAY_MONTH_NAME_RE);
  if (!m) return null;
  const mo = monthFromName(m[2]!);
  if (!mo) return null;
  const y = m[3]!.length === 2 ? expandYear(+m[3]!) : +m[3]!;
  return toIso(y, mo, +m[1]!);
}

/** Two-digit years: 00–69 → 20xx, 70–99 → 19xx. */
function expandYear(yy: number): number {
  return yy < 70 ? 2000 + yy : 1900 + yy;
}

function toIso(y: number, m: number, d: number): IsoDate | null {
  if (y < 1900 || y > 2200) return null;
  const iso = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return isIsoDate(iso) ? iso : null;
}

/** Excel 1900-system serial → ISO. Serial 1 = 1900-01-01; the 1900 leap-year bug is irrelevant for finance dates. */
function fromExcelSerial(n: number): IsoDate | null {
  if (!Number.isFinite(n) || n < 1 || n > 2958465) return null;
  const epoch = Date.UTC(1899, 11, 30);
  const d = new Date(epoch + Math.floor(n) * 86_400_000);
  return d.toISOString().slice(0, 10);
}

/**
 * Excel serial → "YYYY-MM-DD", or "YYYY-MM-DD HH:MM:SS" when the serial carries a time of day,
 * for rewriting true date cells of a workbook as unambiguous text. Pure arithmetic on the
 * serial, so the host time zone has no say; 1904-system workbooks sit 1462 days later.
 */
export function excelSerialToText(n: number, date1904 = false): string | null {
  const serial = date1904 ? n + 1462 : n;
  const day = fromExcelSerial(serial);
  if (!day) return null;
  const secs = Math.round((serial - Math.floor(serial)) * 86_400);
  if (secs <= 0 || secs >= 86_400) return day;
  const p2 = (v: number) => String(v).padStart(2, "0");
  return `${day} ${p2(Math.floor(secs / 3600))}:${p2(Math.floor((secs % 3600) / 60))}:${p2(secs % 60)}`;
}

function parseConcrete(s: string, format: Exclude<DateFormat, "auto">): IsoDate | null {
  let m: RegExpMatchArray | null;
  switch (format) {
    case "YYYY-MM-DD":
      m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
      return m ? toIso(+m[1]!, +m[2]!, +m[3]!) : null;
    case "DD/MM/YYYY":
      m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      return m ? toIso(+m[3]!, +m[2]!, +m[1]!) : null;
    case "DD-MM-YYYY":
      m = s.match(/^(\d{1,2})[-.](\d{1,2})[-.](\d{4})$/);
      return m ? toIso(+m[3]!, +m[2]!, +m[1]!) : null;
    case "DD/MM/YY":
      m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})$/);
      return m ? toIso(expandYear(+m[3]!), +m[2]!, +m[1]!) : null;
    case "DD-MM-YY":
      m = s.match(/^(\d{1,2})[-.](\d{1,2})[-.](\d{2})$/);
      return m ? toIso(expandYear(+m[3]!), +m[2]!, +m[1]!) : null;
    case "MM/DD/YYYY":
      m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
      return m ? toIso(+m[3]!, +m[1]!, +m[2]!) : null;
    case "MM/DD/YY":
      m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2})$/);
      return m ? toIso(expandYear(+m[3]!), +m[1]!, +m[2]!) : null;
    // a named month is never ambiguous: the three day-month-year formats share one rule
    case "DD-MMM-YYYY":
    case "DD MMM YYYY":
    case "DD-MMM-YY":
      return parseDayMonthName(s);
    case "MMM DD, YYYY": {
      m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/);
      if (!m) return null;
      const mo = monthFromName(m[1]!);
      return mo ? toIso(+m[3]!, mo, +m[2]!) : null;
    }
    case "excel-serial":
      return /^\d{1,7}(\.\d+)?$/.test(s) ? fromExcelSerial(Number(s)) : null;
  }
}

/**
 * Parse a date cell. Trailing times are ignored; real calendar dates only.
 * `auto` tries unambiguous formats first and falls back to DD/MM (Indian default)
 * for numeric slash/dash dates, then MM/DD only if DD/MM is not a valid date.
 * Bare five-digit integers are accepted as Excel serials in `auto` only within 1950–2100; a figure with decimals never is.
 */
export function parseDate(s: string, format: DateFormat): IsoDate | null {
  const t = stripTime(s.trim());
  if (!t) return null;
  if (format !== "auto") return parseConcrete(t, format);
  for (const f of AUTO_ORDER) {
    if (f === "excel-serial") {
      // a figure with decimals ("50000.00") is an amount, never a serial
      if (!/^\d{5}$/.test(t)) continue;
      const n = Number(t);
      if (n < 18264 || n > 73415) continue; // 1950-01-01 .. 2100-12-31
    }
    const r = parseConcrete(t, f);
    if (r) return r;
  }
  return null;
}

/** Credit/debit marker found on an amount cell, when the statement writes one. */
export type AmountMarker = "cr" | "dr" | null;

export interface ParsedAmount {
  /** Signed value: parentheses, trailing "-", and "Dr" make it negative; "Cr" positive. */
  value: Dec;
  /** Explicit "Cr"/"Dr" marker, if any — lets mapping distinguish "1,250.00" from "1,250.00 Cr". */
  marker: AmountMarker;
}

const MARKER_RE = /^(?:(credit|debit|cr|dr)\.?\s+)?(.*?)(?:\s*\(?(credit|debit|cr|dr)\.?\)?)?$/i;

/**
 * Parse an amount cell into a signed Decimal plus any explicit Cr/Dr marker.
 * Handles ₹ $ S$ US$ Rs. INR/USD/SGD prefixes, thousands separators (incl. Indian
 * 1,23,456.78), NBSP, "(1,234.00)" / "$ (12.30)" → negative, trailing "Cr"/"Dr"/"(Dr)", trailing "-",
 * a U+2212 minus or en dash. European grouping ("1.234,56") is refused.
 * "", "-", "--", "—", "NA" → null.
 */
export function parseAmountDetailed(s: string): ParsedAmount | null {
  let t = s.replace(/[   ]/g, " ").trim();
  if (!t || /^[-–—]+$/.test(t)) return null;
  // a typographic minus (U+2212) or an en dash before a figure is a minus sign
  t = t.replace(/[−–]/g, "-");

  let marker: AmountMarker = null;
  const mm = t.match(MARKER_RE);
  if (mm) {
    const found = (mm[1] ?? mm[3])?.toLowerCase();
    if (found === "cr" || found === "credit") marker = "cr";
    else if (found === "dr" || found === "debit") marker = "dr";
    t = (mm[2] ?? "").trim();
  }

  // Currency words/symbols anywhere; letters left after this mean "not a number".
  t = t.replace(/\b(?:rs\.?|inr|usd|sgd|eur|gbp|aed)(?![a-z])/gi, "").replace(/[₹$€£¥]|S\$|US\$|A\$|C\$/g, "");
  // A "," after the last "." is European grouping ("1.234,56"): refused rather than read as 1.23456.
  const lastDot = t.lastIndexOf(".");
  if (lastDot >= 0 && t.indexOf(",", lastDot) >= 0) return null;
  t = t.replace(/[,\s']/g, "");

  // parentheses after the currency is gone too: "(1,234.00)", "$ (12.30)"
  let negative = false;
  if (/^\(.*\)$/.test(t)) {
    negative = true;
    t = t.slice(1, -1).trim();
  }

  if (/^[+-]?\d[\d.]*-$/.test(t)) {
    // trailing minus: "1234.00-"
    negative = true;
    t = t.slice(0, -1);
  }
  if (t.startsWith("+")) t = t.slice(1);
  if (t.startsWith("-")) {
    negative = !negative;
    t = t.slice(1);
  }
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(t)) return null;
  if (t.endsWith(".")) t = t.slice(0, -1);
  if (t.startsWith(".")) t = "0" + t;

  let value = new Decimal(t);
  if (marker === "dr") value = value.abs().negated();
  else if (marker === "cr") value = value.abs();
  else if (negative) value = value.negated();
  return { value, marker };
}

/** Signed amount; see `parseAmountDetailed`. */
export function parseAmount(s: string): Dec | null {
  return parseAmountDetailed(s)?.value ?? null;
}

/** The written shape each named-month format stands for, so inference can name the one a column uses (all three read alike). */
const NAMED_MONTH_SHAPES: Partial<Record<DateFormat, RegExp>> = {
  "DD-MMM-YYYY": /^\d{1,2}-[A-Za-z]{3,9}-\d{4}$/,
  "DD MMM YYYY": /^\d{1,2}\s+[A-Za-z]{3,9}[,.]?\s+\d{4}$/,
  "DD-MMM-YY": /^\d{1,2}-[A-Za-z]{3,9}-\d{2}$/,
};

function inShape(s: string, f: Exclude<DateFormat, "auto">): boolean {
  const shape = NAMED_MONTH_SHAPES[f];
  if (shape && !shape.test(s)) return false;
  return parseConcrete(s, f) !== null;
}

/**
 * Pick the concrete format that parses the most samples. Candidates are tried in
 * an order that prefers DD/MM over MM/DD, so a tie goes to the Indian default; a
 * sample like "03/15/2024" (invalid as DD/MM) tips it to MM/DD. Returns "auto" when
 * nothing parses.
 */
export function inferDateFormat(samples: string[]): DateFormat {
  const cleaned = samples.map((s) => s.trim()).filter((s) => s.length > 0);
  if (cleaned.length === 0) return "auto";
  const candidates: Exclude<DateFormat, "auto">[] = [
    "YYYY-MM-DD",
    "DD/MM/YYYY",
    "DD-MM-YYYY",
    "DD/MM/YY",
    "DD-MM-YY",
    "DD-MMM-YYYY",
    "DD MMM YYYY",
    "DD-MMM-YY",
    "MMM DD, YYYY",
    "MM/DD/YYYY",
    "MM/DD/YY",
    "excel-serial",
  ];
  let best: DateFormat = "auto";
  let bestCount = 0;
  for (const f of candidates) {
    let n = 0;
    for (const s of cleaned) if (inShape(stripTime(s), f)) n++;
    if (n > bestCount) {
      best = f;
      bestCount = n;
    }
  }
  return best;
}
