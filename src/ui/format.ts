import type { Dec } from "@/core/model/decimal";
import { t } from "@/strings";

/** What stands in for a figure or a date there is none of. */
const none = (): string => t("app.format.none");

const fmtCache = new Map<string, Intl.NumberFormat>();

function formatter(currency: string, digits: number): Intl.NumberFormat {
  const key = `${currency}:${digits}`;
  let f = fmtCache.get(key);
  if (!f) {
    const locale = currency === "INR" ? "en-IN" : "en-US";
    try {
      f = new Intl.NumberFormat(locale, {
        style: "currency",
        currency,
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      });
    } catch {
      // unknown ISO code — plain number with code suffix
      f = new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
    }
    fmtCache.set(key, f);
  }
  return f;
}

const KNOWN_CCY = new Set(["INR", "USD", "SGD", "EUR", "GBP", "AED"]);

const plainCache = new Map<number, Intl.NumberFormat>();
function plain(digits: number): Intl.NumberFormat {
  let f = plainCache.get(digits);
  if (!f) {
    f = new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
    plainCache.set(digits, f);
  }
  return f;
}

/**
 * Money for display. Rounds for display only — never feed the result back into math.
 * A currency gets the locale's symbol; any other code is a plain number plus the code,
 * because Intl would happily print one before the number for any code.
 */
export function fmtMoney(v: Dec | null | undefined, currency = "INR", digits = 2): string {
  if (v === null || v === undefined) return none();
  const n = v.toNumber();
  if (KNOWN_CCY.has(currency)) return formatter(currency, digits).format(n);
  return `${plain(digits).format(n)} ${currency}`;
}

/** Compact INR: ₹12.3L, ₹4.56Cr. Rounds to whole rupees before picking the unit, so ₹99,999.5 reads ₹1L and ₹99,99,999.9 reads ₹1Cr. */
export function fmtInrCompact(v: Dec | null | undefined): string {
  if (v === null || v === undefined) return none();
  const n = v.toNumber();
  const abs = Math.round(Math.abs(n));
  const sign = n < 0 && abs > 0 ? "-" : "";
  const trim = (x: number) => x.toFixed(2).replace(/\.?0+$/, "");
  if (abs >= 1e7) return `${sign}₹${trim(abs / 1e7)}Cr`;
  if (abs >= 1e5) return `${sign}₹${trim(abs / 1e5)}L`;
  return fmtMoney(v, "INR", 0);
}

export function fmtQty(v: Dec | null | undefined, maxDigits = 8): string {
  if (v === null || v === undefined) return none();
  return v.toDecimalPlaces(maxDigits).toFixed();
}

export function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return none();
  return `${v.toFixed(digits)}%`;
}

/** ISO date (or timestamp) → dd/mm/yyyy; anything else shows as a dash rather than sliced nonsense. */
export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return none();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(iso);
  if (!m) return none();
  return `${m[3]}/${m[2]}/${m[1]}`;
}

/** A stored timestamp (UTC, "2026-12-21T04:37:52.000Z") in this computer's local time: dd/mm/yyyy hh:mm. A bare date shows as a date. */
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return none();
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return fmtDate(iso);
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return none();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(at.getDate())}/${p(at.getMonth() + 1)}/${at.getFullYear()} ${p(at.getHours())}:${p(at.getMinutes())}`;
}

export function titleCase(s: string): string {
  return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
