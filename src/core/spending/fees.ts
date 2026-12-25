// What kind of charge a statement's own fee line is, read from the line's own words: the ones every bank and card
// prints. Pure; knows no institution and nobody's rows.
//
//   membership   an annual, membership, joining or renewal fee of a card or an account, a demat account's AMC
//   forex        what spending in another currency costs: markup, DCC, cross-border and currency conversion fees
//   interest     interest and what paying late or keeping too little costs: finance charges, an instalment's interest,
//                late payment, over-limit, penal charges, minimum balance
//   tax          GST or service tax printed as a line of its own that says nothing of which fee it is on
//   other        every other charge: SMS alerts, ATM and cash advance fees, a card reissued, a redemption or processing fee
//
// A tax line that names its fee ("GST ON LATE PAYMENT FEE") is that fee's kind by its own words. A tax line that names none
// joins a fee only where the statement shows which: the fee line that prints the same reference, else the fee lines of the
// same account and day that the tax is the rate of, to the paisa, when they are all of one kind. Nothing is tied by guess:
// a tax line no fee is shown for stays GST on fees.

import { D, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";

export const FEE_KINDS = ["membership", "forex", "interest", "tax", "other"] as const;
export type FeeKind = (typeof FEE_KINDS)[number];

const FOREX = /\bMARK[- ]?UP\b|\bFOREX\b|\bFCY\b|\bDCC\b|\bDYNAMIC CURRENCY\b|\bFOREIGN (?:CURRENCY|TRANSACTION|EXCHANGE)\b|\bCROSS[- ]?BORDER\b|\bCURRENCY CONVERSION\b|\bINTERNATIONAL (?:TRANSACTION|USAGE) (?:FEES?|CHARGES?)\b/;
const INTEREST = /\bFINANCE CHARGES?\b|\bFIN\.? ?CHGS?\b|\bINTEREST\b|\bEMI\b[ ,]*\bINT\b|\bLATE (?:PAYMENT|FEES?|CHARGES?)\b|\bDELAYED PAYMENT\b|\bOVER[- ]?LIMIT\b|\bOVERDUE\b|\bPENAL\b|\bPENALTY\b|\bMIN(?:IMUM)?\.? ?BAL(?:ANCE)?\b|\bNON[- ]?MAINT/;
const MEMBERSHIP = /\bANNUAL\b|\bMEMBERSHIP\b|\bJOINING\b|\bRENEWAL\b|\bAMC\b/;
/** GST and the service tax before it, as a word of the line. */
const TAX_WORD = /\b(?:[ICSU]?GST|UTGST|SERVICE TAX|(?:SWACHH BHARAT|KRISHI KALYAN|EDUCATION) CESS)\b/;
/** A word that says the line is a charge of some kind: with one, a line that also says GST is that charge, or the tax on it. */
const CHARGE_WORD = /\b(?:FEES?|CHARGES?|CHRGS?|CHGS?|CHG|COMMISSION|SURCHARGE)\b/;
/** The reference a statement prints with a line and again with the tax on it: "(Ref# AB123456)", "REF NO 123456". */
const REFERENCE = /\bREF(?:ERENCE)?\.?\s*(?:NO\.?|#|:)?\s*#?\s*([A-Z0-9]*\d[A-Z0-9]{5,})/;
/** The rate a tax line prints: "RATE 9.0", "@18%", "@ 18.00%". */
const PRINTED_RATE = /\bRATE\s*(\d{1,2}(?:\.\d+)?)|@\s*(\d{1,2}(?:\.\d+)?)\s*%/;
/** Service tax with its cesses, as it stood from 2012 to June 2017; a statement does not print which. */
const SERVICE_TAX_RATES = ["0.1236", "0.14", "0.145", "0.15"];
const PAISA = D("0.01");

const tidy = (s: string | null): string => (s ?? "").toUpperCase().replace(/\s+/g, " ").trim();

/** The kind a fee line's own words name; null when they name none. */
function namedKind(text: string): Exclude<FeeKind, "tax" | "other"> | null {
  return FOREX.test(text) ? "forex" : INTEREST.test(text) ? "interest" : MEMBERSHIP.test(text) ? "membership" : null;
}

/** A line that is tax alone: it says GST or service tax, and nothing of the fee the tax is on. */
const isBareTax = (text: string): boolean => TAX_WORD.test(text) && namedKind(text) === null && !CHARGE_WORD.test(text);

/** The kind of one fee line by its own words alone. */
export function feeKindOf(narration: string | null): FeeKind {
  const text = tidy(narration);
  return namedKind(text) ?? (isBareTax(text) ? "tax" : "other");
}

/** The rates a tax line can be at: the one it prints, else its word's (half of GST for a state's or the centre's share). */
function ratesOf(text: string): Dec[] {
  const printed = PRINTED_RATE.exec(text);
  if (printed) return [D(printed[1] ?? printed[2]!).div(100)];
  if (/\bSERVICE TAX\b/.test(text)) return SERVICE_TAX_RATES.map((r) => D(r));
  if (/\b(?:[CSU]GST|UTGST)\b/.test(text)) return [D("0.09")];
  return /\bI?GST\b/.test(text) ? [D("0.18")] : [];
}

export interface FeeLine {
  id: string;
  accountId: string;
  date: IsoDate;
  /** The line's amount, unsigned. */
  amount: Dec;
  /** Money back (a fee waived or reversed), not a charge: a tax line is tied only to lines of its own side. */
  credit: boolean;
  narration: string | null;
}

/** Each fee line's kind: by its own words, and a tax line that names no fee by the fee the statement shows it is on. */
export function feeKinds(lines: readonly FeeLine[]): Map<string, FeeKind> {
  const read = lines.map((l) => ({ l, text: tidy(l.narration), kind: feeKindOf(l.narration) }));
  const out = new Map<string, FeeKind>(read.map((r) => [r.l.id, r.kind]));
  // the lines a tax can be on, by account and side
  const fees = new Map<string, typeof read>();
  for (const r of read) {
    if (r.kind === "tax") continue;
    const k = `${r.l.accountId}|${r.l.credit}`;
    const list = fees.get(k);
    if (list) list.push(r);
    else fees.set(k, [r]);
  }
  /** The one kind all of `on` are, where there are any. */
  const oneKind = (on: readonly { kind: FeeKind }[]): FeeKind | null => (on.length > 0 && on.every((f) => f.kind === on[0]!.kind) ? on[0]!.kind : null);
  for (const tax of read) {
    if (tax.kind !== "tax") continue;
    const own = fees.get(`${tax.l.accountId}|${tax.l.credit}`) ?? [];
    const ref = REFERENCE.exec(tax.text)?.[1];
    const sameRef = ref === undefined ? [] : own.filter((f) => REFERENCE.exec(f.text)?.[1] === ref);
    // a reference printed with a fee is that fee's: where one is, the day and the sum are not asked
    const rates = ratesOf(tax.text);
    const on = sameRef.length > 0 ? sameRef : own.filter((f) => f.l.date === tax.l.date && rates.some((r) => f.l.amount.times(r).minus(tax.l.amount).abs().lte(PAISA)));
    const kind = oneKind(on);
    if (kind) out.set(tax.l.id, kind);
  }
  return out;
}
