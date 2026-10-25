// Transfer-pair scoring. Pure TS: no DB, no Tauri, no DOM.
//
// A transfer is an outflow in one account (a cash WITHDRAWAL; a card payment seen from the
// bank is just a WITHDRAWAL) paired with an inflow in another (a cash DEPOSIT, or CARD_PAYMENT
// on the card account). Pairs are scored 0..1 from date distance, amount agreement and
// narration hints. One-to-many settlement (one card payment clearing several bank debits) is
// out of scope for v1: every link is exactly one outflow to one inflow.

import type { Account, Transaction } from "@/core/db/schema";
import type { FxIndex } from "@/core/engine/market";
import { ONE, type Dec } from "@/core/model/decimal";
import { daysBetween } from "@/core/model/dates";

export const DEFAULT_MAX_DAYS = 3;
export const DEFAULT_FX_TOLERANCE_PCT = 1.5;
/** Pairs at or above this score are safe to link without review. */
export const AUTO_CONFIRM_SCORE = 0.9;

const INR = "INR";

// Weights: date and amount carry the evidence; hints break ties and lift 1-day offsets over the line.
const W_DATE = 0.4;
const W_AMOUNT = 0.4;
const W_HINT = 0.2;
/** Applied when either leg has more than one candidate partner: an ambiguous pair should not auto-link. */
const AMBIGUITY_FACTOR = 0.9;

export type AmountMatch = "exact" | "net_of_fees" | "fx";
export type SuggestionConfidence = "high" | "medium" | "low";

export interface TransferSuggestion {
  from: Transaction;
  to: Transaction;
  fromAccount: Account;
  toAccount: Account;
  /** 0..1 */
  score: number;
  confidence: SuggestionConfidence;
  /** to.tradeDate − from.tradeDate in days; negative when the inflow posted first. */
  dayGap: number;
  amountMatch: AmountMatch;
  /** Percentage deviation from the FX-implied amount; null for same-currency pairs. */
  fxDeviationPct: number | null;
  /** Human-readable reasons the hint score was awarded. */
  hints: string[];
}

export interface MatchOptions {
  maxDays: number;
  fxTolerancePct: number;
}

/** A cash leg: no instrument, or no quantity (in-kind transfers are matched on quantity, not here). */
export function isCashLeg(t: Transaction): boolean {
  return t.instrumentId === null || t.quantity === null || t.quantity.isZero();
}

export function isOutflowLeg(t: Transaction): boolean {
  return t.type === "WITHDRAWAL" && isCashLeg(t);
}

export function isInflowLeg(t: Transaction): boolean {
  return (t.type === "DEPOSIT" && isCashLeg(t)) || t.type === "CARD_PAYMENT";
}

export function confidenceFor(score: number): SuggestionConfidence {
  if (score >= AUTO_CONFIRM_SCORE) return "high";
  if (score >= 0.6) return "medium";
  return "low";
}

/** 1 on the same day, falling linearly to just above 0 at maxDays. */
export function dateScore(gapDays: number, maxDays: number): number {
  const gap = Math.abs(gapDays);
  if (gap > maxDays) return 0;
  return 1 - gap / (maxDays + 1);
}

/** 1 base = ? INR as recorded on the leg; INR legs are 1 by definition. */
function legRateToInr(t: Transaction): Dec | null {
  if (t.currency === INR) return ONE;
  return t.fxRateToInr;
}

export interface AmountResult {
  match: AmountMatch;
  score: number;
  fxDeviationPct: number | null;
}

/**
 * Same currency: amounts must agree exactly, or net of the fees recorded on either leg.
 * Different currencies: the inflow must sit within `fxTolerancePct` of the outflow converted at
 * the fx_rates rate on the outflow date (falling back to the legs' own fxRateToInr).
 */
export function matchAmount(out: Transaction, inn: Transaction, fx: FxIndex, fxTolerancePct: number): AmountResult | null {
  if (out.currency === inn.currency) {
    if (inn.amount.eq(out.amount)) return { match: "exact", score: 1, fxDeviationPct: null };
    const netOfOutFees = !out.fees.isZero() && inn.amount.eq(out.amount.minus(out.fees));
    const netOfInFees = !inn.fees.isZero() && inn.amount.plus(inn.fees).eq(out.amount);
    if (netOfOutFees || netOfInFees) return { match: "net_of_fees", score: 0.9, fxDeviationPct: null };
    return null;
  }

  let rate = fx.rate(out.currency, inn.currency, out.tradeDate);
  if (rate === null) {
    const outInr = legRateToInr(out);
    const inInr = legRateToInr(inn);
    if (outInr === null || inInr === null || inInr.isZero()) return null;
    rate = outInr.div(inInr);
  }
  const expected = out.amount.times(rate);
  if (expected.isZero()) return null;
  const deviation = inn.amount.minus(expected).abs().div(expected).times(100).toNumber();
  if (deviation > fxTolerancePct) return null;
  // Dead-on conversion scores 1; at the edge of tolerance 0.5.
  return { match: "fx", score: 1 - 0.5 * (deviation / fxTolerancePct), fxDeviationPct: deviation };
}

// -- Narration hints -----------------------------------------------------------

const GENERIC_WORDS = new Set(["bank", "ltd", "limited", "pvt", "private", "the", "card", "india", "of", "and", "co", "inc", "securities", "broking"]);

/** Distinctive words of an institution name, e.g. "HDFC Bank" → ["hdfc"], "Bank of India" → ["bank of india"]. */
export function institutionTokens(institution: string): string[] {
  const words = institution
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !GENERIC_WORDS.has(w));
  if (words.length > 0) return words;
  // Everything was generic ("Bank of India"): match the whole phrase instead.
  const phrase = institution.toLowerCase().replace(/\s+/g, " ").trim();
  return phrase.length >= 3 ? [phrase] : [];
}

/**
 * Card / account last-4. Reads a future `accounts.identifiers.last4` when present; until that
 * column exists it falls back to a trailing 4-digit group in the account name ("Savings ••5678")
 * or a "last 4 1234" note.
 */
export function accountLast4(a: Account): string | null {
  const ids = (a as { identifiers?: unknown }).identifiers;
  if (ids && typeof ids === "object") {
    const v = (ids as Record<string, unknown>)["last4"];
    if (typeof v === "string" && /^\d{4}$/.test(v)) return v;
  }
  const fromName = /(\d{4})\s*$/.exec(a.name);
  if (fromName?.[1]) return fromName[1];
  if (a.notes) {
    const fromNotes = /last\s*4\D{0,4}(\d{4})/i.exec(a.notes);
    if (fromNotes?.[1]) return fromNotes[1];
  }
  return null;
}

const TRANSFER_KEYWORDS = /\b(NEFT|IMPS|RTGS|UPI|ACH|FUND\s*TRANSFER|AUTOPAY|AUTO\s*PAY|CC\s*PAYMENT|CARD\s*PAYMENT|REMITTANCE|LRS|ZERODHA|INDMONEY|CRED)\b/i;

export interface HintResult {
  score: number;
  hints: string[];
}

export function narrationHints(out: Transaction, inn: Transaction, fromAccount: Account, toAccount: Account): HintResult {
  const hints: string[] = [];
  let score = 0;
  const outText = (out.narration ?? "").toLowerCase();
  const inText = (inn.narration ?? "").toLowerCase();

  if (institutionTokens(toAccount.institution).some((tok) => outText.includes(tok))) {
    hints.push(`outflow narration names ${toAccount.institution}`);
    score += 0.6;
  }
  if (institutionTokens(fromAccount.institution).some((tok) => inText.includes(tok))) {
    hints.push(`inflow narration names ${fromAccount.institution}`);
    score += 0.6;
  }
  const toLast4 = accountLast4(toAccount);
  if (toLast4 && outText.includes(toLast4)) {
    hints.push(`outflow narration carries ${toAccount.name} last-4 ${toLast4}`);
    score += 0.6;
  }
  const fromLast4 = accountLast4(fromAccount);
  if (fromLast4 && inText.includes(fromLast4)) {
    hints.push(`inflow narration carries ${fromAccount.name} last-4 ${fromLast4}`);
    score += 0.6;
  }
  const kw = TRANSFER_KEYWORDS.exec(out.narration ?? "") ?? TRANSFER_KEYWORDS.exec(inn.narration ?? "");
  if (kw) {
    hints.push(`transfer keyword "${kw[1]!.toUpperCase()}"`);
    score += 0.3;
  }
  return { score: Math.min(1, score), hints };
}

// -- Pair scoring ----------------------------------------------------------------

export function scorePair(
  out: Transaction,
  inn: Transaction,
  fromAccount: Account,
  toAccount: Account,
  fx: FxIndex,
  opts: MatchOptions,
): TransferSuggestion | null {
  if (out.accountId === inn.accountId) return null;
  const gap = daysBetween(out.tradeDate, inn.tradeDate);
  const dScore = dateScore(gap, opts.maxDays);
  if (dScore === 0) return null;
  const amount = matchAmount(out, inn, fx, opts.fxTolerancePct);
  if (!amount) return null;
  const hint = narrationHints(out, inn, fromAccount, toAccount);
  const score = W_DATE * dScore + W_AMOUNT * amount.score + W_HINT * hint.score;
  return {
    from: out,
    to: inn,
    fromAccount,
    toAccount,
    score,
    confidence: confidenceFor(score),
    dayGap: gap,
    amountMatch: amount.match,
    fxDeviationPct: amount.fxDeviationPct,
    hints: hint.hints,
  };
}

/** Scale down every suggestion whose outflow or inflow appears in more than one pair, then sort best-first. */
export function penaliseAmbiguity(suggestions: TransferSuggestion[]): TransferSuggestion[] {
  const outCount = new Map<string, number>();
  const inCount = new Map<string, number>();
  for (const s of suggestions) {
    outCount.set(s.from.id, (outCount.get(s.from.id) ?? 0) + 1);
    inCount.set(s.to.id, (inCount.get(s.to.id) ?? 0) + 1);
  }
  const out = suggestions.map((s) => {
    const ambiguous = (outCount.get(s.from.id) ?? 0) > 1 || (inCount.get(s.to.id) ?? 0) > 1;
    if (!ambiguous) return s;
    const score = s.score * AMBIGUITY_FACTOR;
    return { ...s, score, confidence: confidenceFor(score), hints: [...s.hints, "other candidates share a leg"] };
  });
  out.sort((a, b) => b.score - a.score || a.from.tradeDate.localeCompare(b.from.tradeDate) || a.from.id.localeCompare(b.from.id));
  return out;
}

/** Greedy best-first selection so no leg is used twice. */
export function pickDisjoint(sorted: readonly TransferSuggestion[], minScore: number): TransferSuggestion[] {
  const used = new Set<string>();
  const picked: TransferSuggestion[] = [];
  for (const s of sorted) {
    if (s.score < minScore) continue;
    if (used.has(s.from.id) || used.has(s.to.id)) continue;
    used.add(s.from.id);
    used.add(s.to.id);
    picked.push(s);
  }
  return picked;
}
