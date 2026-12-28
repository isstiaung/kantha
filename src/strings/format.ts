// How the app writes a day, a month, an amount of money and a quantity: one way everywhere, for a reader in India.
// A day is "24 Dec 2026"; rupees are grouped in lakhs and crores ("₹1,23,456.78") and a whole amount drops its paise in a
// sentence ("₹46,000"). Nothing here knows the DOM or Tauri: core's messages use it as the pages do.
//
// A text given a day as "2026-12-24" shows it by itself (strings/index.ts); money has a currency, so the caller says it.

import { D, type Dec } from "@/core/model/decimal";
import { currentLocale, monthName, showDay, t } from "./index";

const none = (): string => t("terms.format.none");

/** Currencies written with their own sign; any other code (JPY, KWD) is a plain number and the code. */
const KNOWN_CCY = new Set(["INR", "USD", "SGD", "EUR", "GBP", "AED"]);

const moneyFormats = new Map<string, Intl.NumberFormat>();
function moneyFormat(currency: string, digits: number): Intl.NumberFormat {
  const key = `${currency}:${digits}`;
  let f = moneyFormats.get(key);
  if (!f) {
    // rupees in lakhs and crores; another currency in thousands and millions, as its own statements write it
    const grouping = currency === "INR" ? "en-IN" : "en-US";
    f = KNOWN_CCY.has(currency)
      ? new Intl.NumberFormat(grouping, { style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits })
      : new Intl.NumberFormat(grouping, { minimumFractionDigits: digits, maximumFractionDigits: digits });
    moneyFormats.set(key, f);
  }
  return f;
}

/** Money with exactly `digits` decimals: a table's column, where figures line up. Rounds for display only. */
export function moneyFixed(v: Dec | null | undefined, currency = "INR", digits = 2): string {
  if (v === null || v === undefined) return none();
  // an amount that rounds to nothing is nothing: never "-₹0" for a loss of a few paise, or for a zero that was negated
  const shown = moneyFormat(currency, digits).format(v.toDecimalPlaces(digits).isZero() ? 0 : v.toNumber());
  return KNOWN_CCY.has(currency) ? shown : `${shown} ${currency}`;
}

/**
 * Money in a sentence: paise shown only when there are any ("₹46,000", "₹859.50"). Rounds for display only. An amount in a
 * code with no sign of its own (JPY, KWD) is not taken to be money in hundredths: it keeps the decimals it has, up to
 * eight ("0.125 KWD"), where two would change it.
 */
export function money(v: Dec | null | undefined, currency = "INR"): string {
  if (v === null || v === undefined) return none();
  if (!KNOWN_CCY.has(currency)) return moneyFixed(v, currency, Math.min(8, v.toDecimalPlaces(8).decimalPlaces()));
  return moneyFixed(v, currency, v.toDecimalPlaces(2).isInteger() ? 0 : 2);
}

/** The price of one unit: money, to every decimal the price has when it has more than two (a NAV of ₹45.6789 is not ₹45.68). */
export function price(v: Dec | null | undefined, currency = "INR"): string {
  if (v === null || v === undefined) return none();
  return v.decimalPlaces() > 2 ? moneyFixed(v, currency, Math.min(8, v.decimalPlaces())) : money(v, currency);
}

/** A quantity (units, grams, shares) to as many decimals as it has, at most `maxDigits`; grouped as rupees are. */
export function quantity(v: Dec | null | undefined, maxDigits = 8): string {
  if (v === null || v === undefined) return none();
  const [whole, part] = v.toDecimalPlaces(maxDigits).toFixed().split(".");
  const negative = whole!.startsWith("-");
  const grouped = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(BigInt(negative ? whole!.slice(1) : whole!));
  return `${negative ? "-" : ""}${grouped}${part ? `.${part}` : ""}`;
}

/** A percentage: "7.5%". */
export function percent(v: number | Dec | null | undefined, digits = 1): string {
  if (v === null || v === undefined) return none();
  const n = typeof v === "number" ? v : v.toNumber();
  if (!Number.isFinite(n)) return none();
  const shown = n.toFixed(digits);
  if (Math.abs(n) < 1000) return `${shown}%`;
  // a share in the thousands (a goal funded many times over) has its digits grouped as every other number does
  const [whole, part] = shown.split(".");
  return `${quantity(D(whole!))}${part === undefined ? "" : `.${part}`}%`;
}

/** A percentage to the decimals it has, at most two: "50%", "33.33%", "4.68%": a share or a rate that must not be rounded to one. */
export function exactPercent(v: Dec): string {
  const shown = v.toDecimalPlaces(2);
  return percent(shown, shown.decimalPlaces());
}

/** A day ("2026-12-24", or a timestamp's day) as "24 Dec 2026"; a dash for none or for anything that is not a day. */
export function day(iso: string | null | undefined): string {
  if (!iso) return none();
  const m = /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(iso);
  return m ? showDay(m[1]!) : none();
}

/** A month ("2026-12", or any day in it) as "Dec 2026". */
export function month(iso: string | null | undefined): string {
  if (!iso) return none();
  const m = /^(\d{4})-(\d{2})(?:$|-)/.exec(iso);
  return m ? t("terms.format.monthYear", { month: monthName(Number(m[2])), year: m[1]! }) : none();
}

/** A stored moment (UTC, "2026-12-21T04:37:52.000Z") in this computer's own time: "21 Dec 2026, 10:07". A bare day shows as a day. */
export function dayTime(iso: string | null | undefined): string {
  if (!iso) return none();
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return day(iso);
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return none();
  const p = (n: number) => String(n).padStart(2, "0");
  const local = `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
  return t("terms.format.dateTime", { date: local, time: `${p(at.getHours())}:${p(at.getMinutes())}` });
}

/** Two days as a stretch of time: "1 Apr 2026 to 31 Mar 2027". */
export function days(from: string, to: string): string {
  return t("terms.format.range", { from, to });
}

/** A financial year by the year it starts in (India's runs April to March): "FY 2026-27". */
export function financialYear(startYear: number): string {
  return t("terms.format.financialYear", { from: String(startYear), to: String((startYear + 1) % 100).padStart(2, "0") });
}

/** Rupees in short: "₹12.3L", "₹4.56Cr"; under a lakh, whole rupees. Rounds to whole rupees before choosing the unit. */
export function rupeesShort(v: Dec | null | undefined): string {
  if (v === null || v === undefined) return none();
  const n = v.toNumber();
  const abs = Math.round(Math.abs(n));
  const sign = n < 0 && abs > 0 ? "-" : "";
  const trim = (x: number) => x.toFixed(2).replace(/\.?0+$/, "");
  if (abs >= 1e7) return `${sign}₹${trim(abs / 1e7)}Cr`;
  if (abs >= 1e5) return `${sign}₹${trim(abs / 1e5)}L`;
  return moneyFixed(v, "INR", 0);
}

/** Rupees in words of size, for a sentence: "₹12.3 lakh", "₹4.56 crore"; under a lakh, whole rupees. */
export function rupeesInWords(v: Dec | null | undefined): string {
  if (v === null || v === undefined) return none();
  const n = v.toNumber();
  const abs = Math.round(Math.abs(n));
  const sign = n < 0 && abs > 0 ? "-" : "";
  const trim = (x: number) => x.toFixed(2).replace(/\.?0+$/, "");
  if (abs >= 1e7) return t("terms.format.crore", { amount: `${sign}₹${trim(abs / 1e7)}` });
  if (abs >= 1e5) return t("terms.format.lakh", { amount: `${sign}₹${trim(abs / 1e5)}` });
  return moneyFixed(v, "INR", 0);
}

/** A change with its sign: "+2.5", "-1.0", "0.0". */
export function signed(n: number, digits = 1): string {
  const shown = n.toFixed(digits);
  return n > 0 && Number(shown) !== 0 ? `+${shown}` : shown;
}

/** A change as a percentage with its sign: "+2.5%". */
export function percentChange(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return none();
  return `${signed(n, digits)}%`;
}

/** Names in a row, as the language joins them: "a, b and c"; with "or": "a, b or c". */
export function list(items: readonly string[], joinedBy: "and" | "or" = "and"): string {
  // the app's English is India's, which writes "a, b and c" with no comma before "and"
  const language = currentLocale() === "en" ? "en-IN" : currentLocale();
  return new Intl.ListFormat(language, { style: "long", type: joinedBy === "or" ? "disjunction" : "conjunction" }).format(items);
}

/**
 * A note kept as it was written (a statement reader's note, a note kept with a statement balance, the title of an item settled
 * a while ago) with every day in it shown as a day: such text is read by the app, or was stored, in the form it was written in,
 * so only what is shown changes. A day inside a file's name ("statement_2026-04-01.csv") is left alone. What the app must
 * recognise is better given as data and worded where it is shown, as the ledger's warnings are.
 */
export function withDays(text: string): string {
  return text.replace(/(?<![\w-])\d{4}-\d{2}-\d{2}(?![\w-]|\.\w)/g, (iso) => showDay(iso));
}
