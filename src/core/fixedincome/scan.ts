// Deposits reconstructed from bank statements. A bank prints the whole life of a fixed or
// recurring deposit in the savings account: the booking debit (with the deposit number), the
// monthly RD instalments, and the maturity or premature-closure credits. Grouping those rows by
// deposit number gives principal, dates and the maturity amount, and from those the rate the
// deposit actually earned. Adopting a candidate turns the statement rows into the holding's
// own ledger entries in place, so bank cash is untouched and nothing needs transfer matching.
//
// Narration vocabulary as HDFC, Axis and Canara print it on their
// statements; other banks' wording is added here as their statements arrive.

import type { Db } from "@/core/db/drizzle";
import type { Instrument, Transaction } from "@/core/db/schema";
import { D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, today as todayIso, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { addMonths, impliedRate, maturityValue, rdInstalmentDates, settleRate, yearFraction } from "./accrual";
import { closureOf, rateText, rebuildAccrualPrices, reproducesEvidence, withNote } from "./book";
import { handInstalmentsTaken } from "./rdBooking";
import { asWritten, t } from "@/strings";
import { money } from "@/strings/format";

// worded here: where it is written `t` is a deposit's terms
const rateSetNote = (rate: Dec, paid: Dec, currency: string, on: IsoDate): string =>
  t("fixedincome.note.rateSet", { rate: rateText(rate.toDecimalPlaces(4)), amount: money(paid, currency), date: on });
import { deriveBondTerms, EVIDENCE_KEY, EVIDENCE_SEEN_KEY, isEvidenceDerived } from "./bondEvidence";
import { lastMaturity } from "./life";
import { depositTerm, isFixedIncomeKind, markAssumed, monthsBetween, parseTerms, referenceMatches, rolledMaturity, serialiseTerms, termsOf, withTerms, type AssumableKey, type FixedIncomeTerms } from "./terms";

export type DepositKind = "fd" | "rd";

interface Rule {
  re: RegExp;
  role: "booking" | "instalment" | "principal" | "interest";
  kind?: DepositKind;
  /** The deposit reference from a match; the first capture group when absent. */
  reference?: (m: RegExpExecArray) => string;
  /** A principal credit the bank itself marks as the last of the deposit: it closes it whatever its size. */
  final?: boolean;
}

/** A principal credit whose narration closes the deposit (premature closure, maturity, auto-redemption), as opposed to a bare part. */
const CLOSING_CREDIT_RE = /PREMAT|CLOSURE|MATUR|AUTO_?REDEEM|MBB-(?:TD|RD)\/|\bTD\s+TO\b|^\s*TO\s+FOR\b/i;

/** First capture group is the deposit number. Order does not matter; every rule is tried. */
const RULES: Rule[] = [
  { re: /\bFD\s+BOOKED(?:\s+THROUGH\s+(?:NET|MOBILE))?\s*-?\s*(\d{6,})/i, role: "booking", kind: "fd" },
  { re: /\bFD\s+THROUGH\s+(?:NET|MOBILE)\s*-\s*(\d{6,})/i, role: "booking", kind: "fd" },
  { re: /\bIB\s+FD\s+(?:BOOKING|OPENING)\s*(?:DR)?\s*-?\s*(\d{6,})/i, role: "booking", kind: "fd" },
  { re: /\bIB\s+RD\s+OPENING\s+DR\s*-\s*(\d{6,})/i, role: "booking", kind: "rd" },
  { re: /\bRD\s+THROUGH\s+(?:NET|MOBILE)\s*-\s*(\d{6,})/i, role: "booking", kind: "rd" },
  { re: /(\d{6,})\s*-\s*RD\s+INSTAL+MENT/i, role: "instalment", kind: "rd" },
  { re: /\bIB\s+FD\s+PREMAT\s+PRINCIPAL\s*-\s*(\d{6,})/i, role: "principal", kind: "fd" },
  { re: /\bPRIN\s+AND\s+INT\s+AUTO_?REDEEM\s+(\d{6,})/i, role: "principal" },
  { re: /\bMATURED\s+RD\.?\s+TRANSFER\s+CR\s+(\d{6,})/i, role: "principal", kind: "rd" },
  // the deposit number leads the narration; a UPI remark that happens to say "LAST PART OF DEPOSIT" after a reference number is not one
  { re: /^\s*(\d{6,})\s*-\s*LAST\s+PART\s+OF\s+DEPOSIT/i, role: "principal", final: true },
  { re: /\bRD\s+CLOSURE\s+THROUGH\s+NET\s+BANKING\s*-\s*(\d{6,})/i, role: "principal", kind: "rd" },
  { re: /\bFD\s+PREMAT(?:URE)?\s+CLOSURE\s*-?\s*(\d{6,})/i, role: "principal", kind: "fd" },
  { re: /\bFD\s+MATUR(?:ED|ITY)\s*-?\s*(\d{6,})/i, role: "principal", kind: "fd" },
  { re: /\bIB\s+FD\s+PREMAT\s+INT\s+PAID\s*-\s*(\d{6,})/i, role: "interest", kind: "fd" },
  { re: /\bINT\.?\s+AUTO_?REDEMPTION\s+(\d{6,})/i, role: "interest" },
  { re: /\bFD\s+INT(?:EREST)?\s+PAID\s*-?\s*(\d{6,})/i, role: "interest", kind: "fd" },
  // Axis Bank (relationship statements, NetBanking exports)
  { re: /\b(?:INB|MOB)-TD\/(\d{6,})\//i, role: "booking", kind: "fd" },
  { re: /\b(?:INB|MOB)-RD\/(\d{6,})\//i, role: "booking", kind: "rd" },
  { re: /\bFIXED\s+DEPOSIT\s+VIA\s+(?:NET|MOBILE)\s+BANKING\s*\((\d{6,})\)/i, role: "booking", kind: "fd" },
  { re: /\bDEBIT\s+VIA\s+SI\s+TO-?\s*RD\/(\d{6,})\//i, role: "instalment", kind: "rd" },
  { re: /^\s*RD\/(\d{6,})\//i, role: "instalment", kind: "rd" },
  { re: /\bSI-TRFR\s+TO\s+(\d{6,}),\s*TRF\s+TO\s+RD\b/i, role: "instalment", kind: "rd" },
  { re: /\bMBB-TD\/(\d{6,})\//i, role: "principal", kind: "fd" },
  { re: /\bMBB-RD\/(\d{6,})\//i, role: "principal", kind: "rd" },
  { re: /\bTD\s+TO\b.*?(\d{6,})\s*$/i, role: "principal", kind: "fd" },
  { re: /^\s*TO\s+FOR\s+(\d{6,})\s*$/i, role: "principal" },
  // the money that opens a deposit (an RD's first instalment) moved from savings: "FUNDING TO ACC : <deposit number>"
  { re: /^\s*FUNDING\s+TO\s+ACC(?:OUNT)?\s*:?\s*(\d{6,})\s*$/i, role: "booking" },
  // Canara Bank (CSV export): a term deposit funded from the savings account. The number is the
  // term-deposit account, shared by every deposit in it; the trailing ":<n>" is the deposit's sequence (absent for the first)
  { re: /^\s*TD\s*(\d{5,})\s+TD\.?\s+PAY-?IN\b.*?:\s*(\d*)\s*$/i, role: "booking", kind: "fd", reference: (m) => `${m[1]}-${m[2] || "1"}` },
];

const CREDIT_TYPES: ReadonlySet<Transaction["type"]> = new Set(["DEPOSIT", "INTEREST", "DIVIDEND", "COUPON", "MATURITY", "SELL"]);
const DEBIT_TYPES: ReadonlySet<Transaction["type"]> = new Set(["WITHDRAWAL", "BUY", "FEE"]);

export interface DepositCandidate {
  /** Deposit number as printed. */
  reference: string;
  kind: DepositKind;
  accountId: string;
  bookings: Transaction[];
  principalCredits: Transaction[];
  interestCredits: Transaction[];
  /** Sum of the booking debits. */
  principal: Dec;
  startDate: IsoDate;
  /** Date of the last principal credit; null while the deposit is open. */
  closedDate: IsoDate | null;
  /** Cash that came back as principal (+interest when the bank pays them together); null while open. */
  maturityAmount: Dec | null;
  /** Everything received minus principal, once closed; interest credits only while open. */
  interestTotal: Dec;
  /** Rate the deposit actually earned (quarterly compounding, or simple for a payout FD), null while open or when the term is under a week. */
  impliedRatePct: Dec | null;
  /** FD whose interest was paid out periodically (several interest credits) rather than compounded. */
  payout: FixedIncomeTerms["payout"];
  /** RD: typical instalment and the number of instalments seen. */
  instalment?: Dec;
  months?: number;
  /** Some rows already belong to an instrument: adopted before. */
  adopted: boolean;
  /** Adopted deposit: bookings/instalments imported since it was added, not yet linked to it. */
  lateBookings?: Transaction[];
  /**
   * An instrument already holds this deposit's printed terms (from a statement's deposit summary)
   * but no rows yet: adopting reuses it and its rate/maturity instead of implying them.
   */
  known?: KnownDeposit;
  /**
   * Renewal chain. The bank rolled this deposit's maturity proceeds into a new deposit under
   * another number (`renewedInto`), or this deposit *is* that new one (`renewedFrom`). The
   * handover date is not printed anywhere, so it is estimated from the amounts (see
   * `estimateRenewal`) and flagged; adopting either leg books both.
   */
  renewedInto?: string;
  renewedFrom?: string;
  closureEstimated?: boolean;
  /**
   * Renewals under the same number: a cumulative term ended on `date`, the bank paid its interest
   * out (the credit) and renewed the principal. Adding the deposit books one holding per term.
   */
  renewals?: Renewal[];
}

export interface Renewal {
  /** The day the term ended and its interest was paid out. */
  date: IsoDate;
  interest: Dec;
  credits: Transaction[];
  /** The ended term in whole months (the bank pays on the next working day, so the date may be a few days on). */
  termMonths: number;
}

export interface KnownDeposit {
  instrumentId: string;
  name: string;
  ratePct: Dec;
  startDate: IsoDate;
  maturityDate: IsoDate;
  /** As the instrument carries it, possibly masked by the bank ("12345XXXXX67890"). */
  reference: string;
  /**
   * A deposit the user entered by hand (an opening balance, no cash leg) that this booking is: adding the candidate books the
   * bank's row on it and these opening rows go, so the deposit is held once and cash does not change.
   */
  entered?: string[];
}

export { referenceMatches } from "./terms";

function daysBetween(a: IsoDate, b: IsoDate): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function knownFor(instruments: readonly Instrument[], reference: string, taken: ReadonlySet<string>): KnownDeposit | undefined {
  for (const i of instruments) {
    if (taken.has(i.id)) continue;
    const ref = i.identifiers?.reference;
    if (!ref || !referenceMatches(reference, ref)) continue;
    const t = parseTerms(i.identifiers, i.subClass === "RD" ? "rd" : "fd");
    if (!t) continue;
    return { instrumentId: i.id, name: i.name, ratePct: t.rate, startDate: t.startDate, maturityDate: t.maturityDate, reference: ref };
  }
  return undefined;
}

/**
 * A booking whose narration carries no deposit number (Axis: "FIXED DEPOSIT VIA NET BANKING (ref)")
 * still matches a printed deposit by what the summary says: the same start date (±3 days) and
 * the same principal (an RD: the same instalment).
 */
function knownByTerms(instruments: readonly Instrument[], c: DepositCandidate, taken: ReadonlySet<string>): KnownDeposit | undefined {
  for (const i of instruments) {
    if (taken.has(i.id)) continue;
    const ref = i.identifiers?.reference;
    if (!ref) continue;
    const rd = i.subClass === "RD";
    if ((c.kind === "rd") !== rd) continue;
    const t = parseTerms(i.identifiers, rd ? "rd" : "fd");
    if (!t || Math.abs(daysBetween(t.startDate, c.startDate)) > 3) continue;
    const printed = rd ? (t.instalment ?? ZERO) : t.principal;
    const booked = rd ? c.bookings[0]!.amount : c.principal;
    if (!printed.eq(booked)) continue;
    return { instrumentId: i.id, name: i.name, ratePct: t.rate, startDate: t.startDate, maturityDate: t.maturityDate, reference: ref };
  }
  return undefined;
}

/**
 * A deposit already held in the candidate's account, entered by hand as an opening balance (no cash leg), that the bank's
 * booking is: the same number, or (no number on it) the same start date (±3 days) and principal. Only one booked once,
 * by hand, still open.
 */
function heldByTerms(instruments: readonly Instrument[], c: DepositCandidate, rowsOf: ReadonlyMap<string, Transaction[]>, closed: ReadonlySet<string>, claimed: ReadonlySet<string>): KnownDeposit | undefined {
  if (c.kind !== "fd" || c.bookings.length !== 1) return undefined;
  for (const i of instruments) {
    if (i.kind !== "fd" || i.subClass === "RD" || claimed.has(i.id) || closed.has(i.id)) continue;
    const rows = rowsOf.get(i.id) ?? [];
    const openings = rows.filter((t) => t.type === "OPENING_BALANCE");
    if (openings.length !== 1 || openings[0]!.importBatchId !== null) continue;
    if (rows.some((t) => t.accountId !== c.accountId || t.type === "BUY")) continue;
    const t = parseTerms(i.identifiers, "fd");
    if (!t) continue;
    const ref = i.identifiers?.reference;
    const sameNumber = !!ref && referenceMatches(c.reference, ref);
    if (!sameNumber) {
      if (ref && /\d{4,}/.test(ref)) continue; // a different number is a different deposit
      if (Math.abs(daysBetween(t.startDate, c.startDate)) > 3 || !t.principal.eq(c.principal)) continue;
    }
    return { instrumentId: i.id, name: i.name, ratePct: t.rate, startDate: t.startDate, maturityDate: t.maturityDate, reference: ref || c.reference, entered: [openings[0]!.id] };
  }
  return undefined;
}

/**
 * An RD added by hand with its deposit number: only the opening rows the app typed from its schedule, in the account the
 * bank's debits are in. Its instalment debits under that number are that RD's, never a new deposit: adding the candidate books
 * them on it, each taking the place of the hand row for its month (`handInstalmentsTaken`), so the deposit is held once.
 */
function heldRdByNumber(instruments: readonly Instrument[], c: DepositCandidate, rowsOf: ReadonlyMap<string, Transaction[]>, closed: ReadonlySet<string>, claimed: ReadonlySet<string>): KnownDeposit | undefined {
  if (c.kind !== "rd") return undefined;
  for (const i of instruments) {
    if (i.kind !== "fd" || claimed.has(i.id) || closed.has(i.id)) continue;
    const ref = i.identifiers?.reference;
    if (!ref || !referenceMatches(c.reference, ref)) continue;
    const t = parseTerms(i.identifiers, "rd");
    if (!t || t.kind !== "rd") continue;
    const rows = rowsOf.get(i.id) ?? [];
    if (rows.some((r) => r.accountId !== c.accountId || r.type !== "OPENING_BALANCE" || r.importBatchId !== null)) continue;
    return { instrumentId: i.id, name: i.name, ratePct: t.rate, startDate: t.startDate, maturityDate: t.maturityDate, reference: ref, entered: handInstalmentsTaken(c.bookings, rows) };
  }
  return undefined;
}

/** Rate the deposit actually earned, from its bookings and what came back; null while open. */
function deriveClosedRate(c: DepositCandidate): void {
  if (!c.closedDate) {
    c.impliedRatePct = null;
    return;
  }
  const principalBack = c.principalCredits.reduce((s, t) => s.plus(t.amount), ZERO);
  const interestCredits = c.interestCredits.reduce((s, t) => s.plus(t.amount), ZERO);
  const total = principalBack.plus(interestCredits);
  const years = yearFraction(c.startDate, c.closedDate);
  if (c.payout !== "cumulative" && c.kind === "fd") {
    // paid-out interest does not compound: simple rate on the principal over the term, on everything paid over the
    // principal (a closing credit may carry the last period's interest with the principal)
    c.impliedRatePct = years.gt("0.02") ? total.minus(c.principal).div(c.principal).div(years).times(100).toDecimalPlaces(2) : null;
  } else if (c.renewals?.length) {
    // the first term's rate: its principal grew into principal + the interest paid out when it ended
    const first = c.renewals[0]!;
    c.impliedRatePct = years.gt("0.02") ? impliedRate(baseTerms(c, first.date), c.principal.plus(first.interest)) : null;
  } else c.impliedRatePct = years.gt("0.02") ? impliedRate(baseTerms(c, c.closedDate), wholeDepositPaid(c)) : null;
}

/**
 * What the whole deposit would have been paid on its closing day: everything paid, unless a part was taken out
 * earlier, when the closing day's payment for the units left is scaled to the whole principal (the rate the units
 * that stayed to the end earned).
 */
function wholeDepositPaid(c: DepositCandidate): Dec {
  const total = [...c.principalCredits, ...c.interestCredits].reduce((s, t) => s.plus(t.amount), ZERO);
  if (!c.closedDate) return total;
  const earlier = c.principalCredits.filter((t) => t.tradeDate < c.closedDate!);
  if (earlier.length === 0) return total;
  const left = c.principal.minus(earlier.reduce((s, t) => s.plus(t.amount), ZERO));
  if (left.lte(0)) return total;
  // what was paid on the closing day for the units left (a payout before it is that period's, not the closure's)
  const closing = [...c.principalCredits, ...c.interestCredits].filter((t) => t.tradeDate === c.closedDate).reduce((s, t) => s.plus(t.amount), ZERO);
  return closing.times(c.principal).div(left);
}

/** Payout cadences and their length in months, for reading a series of interest credits. */
const CADENCES: readonly [Exclude<FixedIncomeTerms["payout"], "cumulative" | "at_maturity">, number][] = [
  ["monthly", 1],
  ["quarterly", 3],
  ["half_yearly", 6],
  ["yearly", 12],
];

/**
 * The payout cadence of interest credits that recur regularly: at least two credits, every gap
 * within a tenth of one period (five days for a month) of it, and the first no later than a period
 * after the start (a broken first period). Two credits years apart are no cadence.
 */
export function regularCadence(start: IsoDate, dates: readonly IsoDate[]): FixedIncomeTerms["payout"] | null {
  if (dates.length < 2) return null;
  const first = daysBetween(start, dates[0]!);
  const gaps = dates.slice(1).map((d, i) => daysBetween(dates[i]!, d));
  for (const [payout, months] of CADENCES) {
    const nominal = months * 30.4375;
    const tol = Math.max(5, nominal * 0.1);
    if (first > 0 && first <= nominal + tol && gaps.every((g) => Math.abs(g - nominal) <= tol)) return payout;
  }
  return null;
}

/**
 * Interest credits that end cumulative terms: each lands a whole number of months (within a
 * week: the bank pays on the next working day) after the previous term began, and is the interest a
 * cumulative deposit of the principal earns over that term at a believable rate (1–15%). Then the bank
 * paid the term's interest out and renewed the principal under the same number. Null when any credit is not.
 */
function termEnds(principal: Dec, start: IsoDate, credits: readonly Transaction[]): Renewal[] | null {
  const byDate = new Map<IsoDate, Transaction[]>();
  for (const t of credits) byDate.set(t.tradeDate, [...(byDate.get(t.tradeDate) ?? []), t]);
  const out: Renewal[] = [];
  let legStart = start;
  for (const date of [...byDate.keys()].sort()) {
    const rows = byDate.get(date)!;
    const interest = rows.reduce((s, t) => s.plus(t.amount), ZERO);
    const near = monthsBetween(legStart, date);
    let best: { m: number; off: number } | null = null;
    for (const m of [near - 1, near, near + 1]) {
      if (m < 1) continue;
      const off = Math.abs(daysBetween(addMonths(legStart, m), date));
      if (!best || off < best.off) best = { m, off };
    }
    if (!best || best.off > 7) return null;
    const rate = impliedFdRate(principal, principal.plus(interest), yearFraction(legStart, date));
    if (!rate || rate.lt(1) || rate.gt(15)) return null;
    out.push({ date, interest, credits: rows, termMonths: best.m });
    legStart = date;
  }
  return out;
}

/** A closure credit whose deposit number has no booking in the statement (booked before the range, or a renewal). */
export interface OrphanClosure {
  reference: string;
  accountId: string;
  date: IsoDate;
  principal: Dec;
  interest: Dec;
  principalCredits: Transaction[];
  interestCredits: Transaction[];
  /**
   * A deposit already booked whose number this closure carries: it is that deposit's closure. `reopens`: the
   * deposit was booked closed on that date by a credit that returned less than its principal (the clawback rule),
   * and this later credit is the rest, so the earlier credit was a part withdrawn.
   */
  closes?: { instrumentId: string; name: string; reopens?: IsoDate };
}

export interface DepositScan {
  candidates: DepositCandidate[];
  orphans: OrphanClosure[];
}

function match(narration: string): { rule: Rule; reference: string } | null {
  for (const rule of RULES) {
    const m = rule.re.exec(narration);
    if (m?.[1]) return { rule, reference: rule.reference ? rule.reference(m) : m[1] };
  }
  return null;
}

/**
 * A closed-form estimate of the rate (% p.a., quarterly compounding over fractional periods) that grows
 * `principal` into `total` over `years`. Only for screening (is a credit a believable term's interest,
 * which renewal tenure fits); a deposit's own rate is solved on its value function (`impliedRate`).
 */
export function impliedFdRate(principal: Dec, total: Dec, years: Dec): Dec | null {
  if (principal.lte(0) || total.lte(0) || years.lte("0.02")) return null;
  const periods = years.times(4).toNumber();
  const ratio = total.div(principal).toNumber();
  if (!(ratio > 0)) return null;
  const perPeriod = Math.pow(ratio, 1 / periods) - 1;
  return D(perPeriod * 4 * 100).toDecimalPlaces(2);
}

/** Rate (% p.a.) at which the RD schedule ends with `total` on its maturity date, solved on the RD's own value function. */
export function impliedRdRate(base: Omit<FixedIncomeTerms, "rate">, total: Dec): Dec | null {
  if (total.lte(base.principal) || !base.instalment || !base.months) return null;
  return impliedRate(base, total);
}

function median(values: readonly Dec[]): Dec {
  const sorted = [...values].sort((a, b) => a.comparedTo(b));
  return sorted[Math.floor(sorted.length / 2)] ?? ZERO;
}

/**
 * Bookings under an added deposit's number that are not linked to it yet. While it is open, all
 * of them. Once closed, only those dated on or before its closing date, and only as far as they fill
 * the gap between the ledger and an RD's schedule: the first instalment Axis prints as
 * "FUNDING TO ACC" is the RD's own; a booking after the closure, or one beyond the schedule, is a duplicate.
 */
function lateBookingsFor(bookings: readonly Transaction[], ownerId: string, closedAt: IsoDate | null, instruments: readonly Instrument[]): Transaction[] {
  const unlinked = bookings.filter((t) => !t.instrumentId);
  if (closedAt === null) return unlinked;
  const owner = instruments.find((i) => i.id === ownerId);
  const t = owner ? termsOf(owner) : null;
  if (!t || t.kind !== "rd" || !t.instalment) return [];
  const expected = t.instalment.times(rdInstalmentDates(t).filter((d) => d <= closedAt).length);
  let held = bookings.filter((b) => b.instrumentId === ownerId).reduce((s, b) => s.plus(b.amount), ZERO);
  const out: Transaction[] = [];
  for (const b of unlinked.filter((x) => x.tradeDate <= closedAt).sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : 1))) {
    if (held.plus(b.amount).gt(expected)) continue;
    held = held.plus(b.amount);
    out.push(b);
  }
  return out;
}

/**
 * A deposit booked closed by a credit from the bank (not a renewal handover) that, with everything returned before it,
 * is short of the principal booked: the clawback rule read it as a closure, but it may have been a part.
 */
function closedShort(own: readonly Transaction[], closedAt: IsoDate): boolean {
  const closing = own.filter((t) => t.type === "MATURITY" && t.tradeDate === closedAt);
  if (closing.length === 0 || closing.some((t) => t.groupId?.startsWith("renewal:"))) return false;
  const returned = own.filter((t) => (t.type === "MATURITY" || t.type === "SELL") && !t.groupId?.startsWith("renewal:")).reduce((s, t) => s.plus(t.amount), ZERO);
  const booked = own.filter((t) => t.type === "BUY" || t.type === "OPENING_BALANCE").reduce((s, t) => s.plus(t.amount), ZERO);
  return returned.lt(booked);
}

/**
 * Group a bank account's rows by deposit number. Rows already linked to an instrument mark the
 * candidate as adopted (shown, not offered again). Ignored references are filtered by the caller.
 */
export function scanDeposits(txns: readonly Transaction[], instruments: readonly Instrument[] = []): DepositCandidate[] {
  return scanDepositsDetailed(txns, instruments).candidates;
}

/**
 * Like `scanDeposits`, also returning closures with no booking. Before returning, an open
 * candidate is chained to the earliest later orphan whose principal is what the candidate's
 * money could have grown to (between 1× and 1.6× the principal): HDFC renews RD maturity
 * proceeds into a fresh FD number without passing through the savings account.
 */
export function scanDepositsDetailed(txns: readonly Transaction[], instruments: readonly Instrument[] = []): DepositScan {
  const groups = new Map<string, { accountId: string; kind: DepositKind | null; bookings: Transaction[]; principal: Transaction[]; interest: Transaction[]; adopted: boolean; finalSeen: boolean }>();
  for (const t of txns) {
    const hit = match(t.narration ?? "");
    if (!hit) continue;
    const key = `${t.accountId}|${hit.reference}`;
    let g = groups.get(key);
    if (!g) {
      g = { accountId: t.accountId, kind: null, bookings: [], principal: [], interest: [], adopted: false, finalSeen: false };
      groups.set(key, g);
    }
    if (hit.rule.kind && (g.kind === null || hit.rule.kind === "rd")) g.kind = hit.rule.kind;
    if (t.instrumentId) g.adopted = true;
    const credit = CREDIT_TYPES.has(t.type);
    const debit = DEBIT_TYPES.has(t.type);
    switch (hit.rule.role) {
      case "booking":
      case "instalment":
        if (debit) g.bookings.push(t);
        break;
      case "principal":
        if (credit) {
          g.principal.push(t);
          if (hit.rule.final) g.finalSeen = true;
        }
        break;
      case "interest":
        if (credit) g.interest.push(t);
        break;
    }
  }

  const out: DepositCandidate[] = [];
  const orphans: OrphanClosure[] = [];
  /** Instruments that already hold rows: never offered as "known" for another candidate. */
  const taken = new Set<string>();
  const closedInstruments = new Set<string>();
  const closedOn = new Map<string, IsoDate>();
  const rowsOf = new Map<string, Transaction[]>();
  for (const t of txns) {
    if (!t.instrumentId) continue;
    taken.add(t.instrumentId);
    const list = rowsOf.get(t.instrumentId);
    if (list) list.push(t);
    else rowsOf.set(t.instrumentId, [t]);
  }
  for (const [id, own] of rowsOf) {
    const on = lastMaturity(own);
    if (on === null) continue;
    closedInstruments.add(id);
    closedOn.set(id, on);
  }
  for (const [key, g] of groups) {
    const reference = key.slice(key.indexOf("|") + 1);
    if (g.bookings.length === 0) {
      if (g.principal.length === 0 || g.adopted) continue;
      const byDateO = (a: Transaction, b: Transaction) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : 0);
      g.principal.sort(byDateO);
      g.interest.sort(byDateO);
      orphans.push({
        reference,
        accountId: g.accountId,
        date: g.principal[g.principal.length - 1]!.tradeDate,
        principal: g.principal.reduce((s, t) => s.plus(t.amount), ZERO),
        interest: g.interest.reduce((s, t) => s.plus(t.amount), ZERO),
        principalCredits: g.principal,
        interestCredits: g.interest,
      });
      continue;
    }
    const kind: DepositKind = g.kind ?? "fd";
    // A deposit already booked whose closure credit arrived under the same number later (a narration the
    // scanner learnt afterwards): the unlinked credits are offered as its closure, like an orphan with an owner.
    if (g.adopted) {
      const owner = g.bookings.find((t) => t.instrumentId)?.instrumentId ?? null;
      const latePrincipal = g.principal.filter((t) => !t.instrumentId);
      const lateInterest = g.interest.filter((t) => !t.instrumentId);
      const closedAt = owner ? (closedOn.get(owner) ?? null) : null;
      const rest = closedAt && owner && closedShort(rowsOf.get(owner) ?? [], closedAt) ? latePrincipal.filter((t) => t.tradeDate > closedAt) : [];
      if (closedAt && rest.length > 0) {
        // booked closed by a credit short of its principal, and a principal credit under its number came later: the
        // earlier credit was a part withdrawn and this is the rest
        const inst = instruments.find((i) => i.id === owner);
        const restInterest = lateInterest.filter((t) => t.tradeDate > closedAt);
        orphans.push({
          reference,
          accountId: g.accountId,
          date: rest[rest.length - 1]!.tradeDate,
          principal: rest.reduce((s, t) => s.plus(t.amount), ZERO),
          interest: restInterest.reduce((s, t) => s.plus(t.amount), ZERO),
          principalCredits: rest,
          interestCredits: restInterest,
          closes: { instrumentId: owner!, name: inst?.name ?? owner!, reopens: closedAt },
        });
      } else if (owner && !closedInstruments.has(owner) && latePrincipal.length > 0) {
        const inst = instruments.find((i) => i.id === owner);
        orphans.push({
          reference,
          accountId: g.accountId,
          date: latePrincipal[latePrincipal.length - 1]!.tradeDate,
          principal: latePrincipal.reduce((s, t) => s.plus(t.amount), ZERO),
          interest: lateInterest.reduce((s, t) => s.plus(t.amount), ZERO),
          principalCredits: latePrincipal,
          interestCredits: lateInterest,
          closes: { instrumentId: owner, name: inst?.name ?? owner },
        });
      }
    }
    const byDate = (a: Transaction, b: Transaction) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : 0);
    g.bookings.sort(byDate);
    g.principal.sort(byDate);
    g.interest.sort(byDate);
    const principal = g.bookings.reduce((s, t) => s.plus(t.amount), ZERO);
    const startDate = g.bookings[0]!.tradeDate;
    // an adopted deposit may have been closed by a credit filed under another number: read its own rows
    const adoptedId = g.adopted ? (g.bookings.find((t) => t.instrumentId)?.instrumentId ?? null) : null;
    const principalBack = g.principal.reduce((s, t) => s.plus(t.amount), ZERO);
    const interestCredits = g.interest.reduce((s, t) => s.plus(t.amount), ZERO);
    // closed once the principal has come back (with the interest paid alongside it: a bank may take a penalty out of
    // the principal credit), or when the bank marks a credit as the last part; less than that is a part withdrawn
    // and the rest is still on deposit
    const principalDates = new Set(g.principal.map((t) => t.tradeDate));
    const paidWithPrincipal = g.interest.filter((t) => principalDates.has(t.tradeDate)).reduce((s, t) => s.plus(t.amount), ZERO);
    // a premature closure may recover interest already paid out (or a penalty) from the principal credit: the shortfall of a
    // closing credit is at most the interest paid before it (1% of principal when none was) and a believable penalty (3% of
    // principal a year held); a larger shortfall is a part withdrawn
    const last = g.principal[g.principal.length - 1];
    const paidBefore = last ? g.interest.filter((t) => t.tradeDate < last.tradeDate).reduce((s, t) => s.plus(t.amount), ZERO) : ZERO;
    const shortfall = principal.minus(principalBack.plus(paidWithPrincipal));
    const years = last ? Math.max(1, daysBetween(startDate, last.tradeDate) / 365) : 1;
    const clawedBack =
      !!last &&
      CLOSING_CREDIT_RE.test(last.narration ?? "") &&
      shortfall.gt(0) &&
      shortfall.lte(paidBefore.gt(0) ? paidBefore : principal.times("0.01")) &&
      shortfall.lte(principal.times("0.03").times(years));
    const allBack = g.principal.length > 0 && (g.finalSeen || principalBack.plus(paidWithPrincipal).gte(principal) || clawedBack);
    const closedDate = allBack ? g.principal[g.principal.length - 1]!.tradeDate : adoptedId ? (closedOn.get(adoptedId) ?? null) : null;
    const maturityAmount = closedDate ? principalBack : null;
    const interestTotal = closedDate ? principalBack.plus(interestCredits).minus(principal) : interestCredits;

    const c: DepositCandidate = {
      reference,
      kind,
      accountId: g.accountId,
      bookings: g.bookings,
      principalCredits: g.principal,
      interestCredits: g.interest,
      principal,
      startDate,
      closedDate,
      maturityAmount,
      interestTotal,
      impliedRatePct: null,
      payout: "cumulative",
      adopted: g.adopted,
    };
    const known = g.adopted ? undefined : knownFor(instruments, reference, taken);
    if (known) {
      c.known = known;
      taken.add(known.instrumentId);
    }
    if (g.adopted && adoptedId) {
      const late = lateBookingsFor(g.bookings, adoptedId, closedInstruments.has(adoptedId) ? (closedOn.get(adoptedId) ?? null) : null, instruments);
      if (late.length > 0) c.lateBookings = late;
    }
    if (kind === "fd" && g.interest.length > 0) {
      // credits before the closing day: the closing day's interest belongs to the closure itself, and interest paid
      // with a part of the principal is that part's: neither is a payout or the end of a term
      const mid = g.interest.filter((t) => (closedDate === null || t.tradeDate < closedDate) && !principalDates.has(t.tradeDate));
      const cadence = regularCadence(startDate, [...new Set(mid.map((t) => t.tradeDate))]);
      // interest arriving at a regular cadence was paid out, not compounded
      if (cadence) c.payout = cadence;
      else if (mid.length > 0 && g.bookings.length === 1) {
        // a credit that ends a cumulative term, the principal renewed under the same number: a renewal chain
        const renewals = termEnds(principal, startDate, mid);
        if (renewals) c.renewals = renewals;
      }
    }
    if (kind === "rd") {
      c.instalment = median(g.bookings.map((t) => t.amount));
      c.months = g.bookings.length;
    }
    deriveClosedRate(c);
    out.push(c);
  }
  // Printed deposits whose booking narration carries no usable number are matched by terms.
  for (const c of out) {
    if (c.known || c.adopted) continue;
    const hit = knownByTerms(instruments, c, taken);
    if (hit) {
      c.known = hit;
      taken.add(hit.instrumentId);
    }
  }
  // A deposit entered by hand (an opening balance) whose booking the statement then shows is that deposit, not a second one.
  const claimed = new Set<string>();
  for (const c of out) {
    if (c.known || c.adopted) continue;
    const hit = heldByTerms(instruments, c, rowsOf, closedInstruments, claimed) ?? heldRdByNumber(instruments, c, rowsOf, closedInstruments, claimed);
    if (hit) {
      c.known = hit;
      claimed.add(hit.instrumentId);
    }
  }
  // A closure credit carrying the full deposit number while the booking carried none: the printed
  // deposit ties them, so the orphan is this candidate's own closure, not a renewal.
  for (const c of out) {
    if (!c.known || c.closedDate) continue;
    const idx = orphans.findIndex((o) => o.accountId === c.accountId && referenceMatches(o.reference, c.known!.reference));
    if (idx < 0) continue;
    const o = orphans.splice(idx, 1)[0]!;
    c.reference = o.reference;
    c.principalCredits = o.principalCredits;
    c.interestCredits = [...c.interestCredits, ...o.interestCredits];
    c.closedDate = o.date;
    c.maturityAmount = o.principal;
    c.interestTotal = o.principal.plus(c.interestCredits.reduce((s, t) => s.plus(t.amount), ZERO)).minus(c.principal);
    deriveClosedRate(c);
  }
  // A closure credit carrying the number of a deposit that is already booked and still open closes
  // that deposit; it is offered as such and never treated as a renewal of something else.
  for (const o of orphans) {
    if (o.closes) continue;
    const inst = instruments.find((i) => (i.kind === "fd" || i.kind === "bond" || i.kind === "sdi") && taken.has(i.id) && !closedInstruments.has(i.id) && !!i.identifiers?.reference && referenceMatches(o.reference, i.identifiers.reference));
    if (inst) o.closes = { instrumentId: inst.id, name: inst.name };
  }
  // Chain renewals: an open candidate plus a later closure under another number, in the same
  // account, whose principal is what the candidate's money could have grown to. The bank moved
  // the money between the two deposits internally, so the statement shows no row for it.
  orphans.sort((a, b) => (a.date < b.date ? -1 : 1));
  const legs: DepositCandidate[] = [];
  for (const c of out) {
    // an added deposit cannot take a second leg: its instrument is already booked
    if (c.closedDate !== null || c.adopted) continue;
    const lastBooking = c.bookings[c.bookings.length - 1]!.tradeDate;
    // the money must have grown into the closure at believable rates on both legs: a ratio alone would let an older
    // deposit's maturity weeks after this booking "renew" it at 60% a year; otherwise the closure stays an orphan
    const fits = (o: OrphanClosure) => !o.closes && o.accountId === c.accountId && o.date > lastBooking && o.principal.gte(c.principal) && o.principal.lte(c.principal.times("1.6"));
    const idx = orphans.findIndex((o) => fits(o) && renewalPlausible(estimateRenewal(c, o)));
    if (idx < 0) continue;
    const o = orphans.splice(idx, 1)[0]!;
    const est = estimateRenewal(c, o);
    c.renewedInto = o.reference;
    c.closedDate = est.handover;
    c.closureEstimated = true;
    c.maturityAmount = o.principal;
    c.interestTotal = o.principal.minus(c.principal);
    c.impliedRatePct = est.firstRatePct;
    legs.push({
      reference: o.reference,
      kind: "fd",
      accountId: c.accountId,
      bookings: [],
      principalCredits: o.principalCredits,
      interestCredits: o.interestCredits,
      principal: o.principal,
      startDate: est.handover,
      closedDate: o.date,
      maturityAmount: o.principal,
      interestTotal: o.interest,
      impliedRatePct: est.secondRatePct,
      payout: "cumulative",
      adopted: o.principalCredits.some((t) => t.instrumentId !== null),
      renewedFrom: c.reference,
      closureEstimated: true,
    });
  }
  out.push(...legs);
  out.sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0));
  return { candidates: out, orphans };
}

export interface RenewalEstimate {
  /** Date the first deposit matured and its proceeds became the second deposit. */
  handover: IsoDate;
  /** Tenure of the first deposit in months that the estimate assumed. */
  tenureMonths: number;
  firstRatePct: Dec | null;
  secondRatePct: Dec | null;
}

/** Typical bank deposit rates; a tenure is plausible when both legs' implied rates fall inside. */
const PLAUSIBLE_FIRST: [number, number] = [4.5, 9];
const PLAUSIBLE_SECOND: [number, number] = [2.5, 9];

function outside(x: number | null, [lo, hi]: [number, number]): number {
  if (x === null) return 100;
  return x < lo ? lo - x : x > hi ? x - hi : 0;
}

/** Both legs of an estimated renewal earn a rate a bank pays: otherwise the closure is not this deposit's renewal. */
export function renewalPlausible(e: RenewalEstimate): boolean {
  const f = e.firstRatePct?.toNumber() ?? null;
  const s = e.secondRatePct?.toNumber() ?? null;
  return outside(f, PLAUSIBLE_FIRST) + outside(s, PLAUSIBLE_SECOND) === 0;
}

/**
 * Pick the handover date for a renewal. The first deposit's tenure is a whole number of months
 * from its start (RDs in multiples of three) no shorter than the instalments it took; each
 * tenure implies a rate for the first leg (grow the bookings to the new deposit's principal) and
 * for the second (grow that principal to what came back). The tenure whose two rates are both
 * believable wins; among equals, the pair closest to each other.
 */
export function estimateRenewal(c: DepositCandidate, o: OrphanClosure): RenewalEstimate {
  const paidMonths = c.kind === "rd" ? Math.max(1, c.months ?? c.bookings.length) : 1;
  const step = c.kind === "rd" ? 3 : 1;
  const firstTenure = c.kind === "rd" ? Math.ceil(paidMonths / step) * step : 1;
  const secondTotal = o.principal.plus(o.interest);
  let best: RenewalEstimate | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let T = firstTenure; T <= 120; T += step) {
    const handover = addMonths(c.startDate, T);
    if (yearFraction(handover, o.date).lt("0.02")) break; // the second deposit must have existed for at least a week
    const first = c.kind === "rd" ? impliedRdRate(baseTerms(c, handover), o.principal) : impliedFdRate(c.principal, o.principal, yearFraction(c.startDate, handover));
    const second = impliedFdRate(o.principal, secondTotal, yearFraction(handover, o.date));
    const f = first?.toNumber() ?? null;
    const s = second?.toNumber() ?? null;
    const score = outside(f, PLAUSIBLE_FIRST) + outside(s, PLAUSIBLE_SECOND) + (f !== null && s !== null ? Math.abs(f - s) / 100 : 1);
    if (score < bestScore) {
      bestScore = score;
      best = { handover, tenureMonths: T, firstRatePct: first, secondRatePct: second };
    }
  }
  return best ?? { handover: addMonths(c.startDate, firstTenure), tenureMonths: firstTenure, firstRatePct: null, secondRatePct: null };
}

function baseTerms(c: DepositCandidate, maturityDate: IsoDate): Omit<FixedIncomeTerms, "rate"> {
  return {
    kind: c.kind,
    principal: c.principal,
    startDate: c.startDate,
    maturityDate,
    compounding: "quarterly",
    payout: c.payout,
    reference: c.reference,
    ...(c.kind === "rd" ? { instalment: c.instalment ?? ONE, months: c.months ?? 1 } : {}),
  };
}

export interface AdoptOptions {
  /** Today, for deciding whether an open deposit has outlived its term (tests pin it). */
  asOf?: IsoDate;
  name?: string;
  issuer?: string;
  /**
   * Overrides the rate. An open deposit needs one (the statement cannot tell it); a closed one, without it,
   * gets the rate that pays exactly what the bank paid on its own value function.
   */
  ratePct?: Dec;
  /** For an open deposit; a closed one matures on its closing date. */
  maturityDate?: IsoDate;
  compounding?: FixedIncomeTerms["compounding"];
  /** The bank rolls the deposit over at maturity; the maturity given is rolled forward past today when needed. */
  autoRenew?: boolean;
  /** The term an auto-renewing deposit rolls by, in months; default: start to the maturity given. */
  termMonths?: number;
  /** Values the user did not give (the dialog's defaults left as they were): marked "(assumed)" on the holding. */
  assumed?: AssumableKey[];
}

export interface AdoptResult {
  instrument: Instrument;
  retyped: number;
  priceRows: number;
  /** The other leg of a renewal (the next term, for renewals under the same number), booked in the same call. */
  partner?: AdoptResult;
}

/**
 * Turn a candidate into a holding inside the same bank account: create the instrument with the
 * derived terms and retype the statement rows in place (booking → BUY, principal credit →
 * MATURITY/SELL, interest → INTEREST on the instrument). Cash totals do not change, so the
 * account still reconciles; the deposit now has a position, an accrual value and a return.
 * A deposit renewed under its own number becomes one holding per term.
 */
export async function adoptDeposit(db: Db, c: DepositCandidate, opts: AdoptOptions = {}, partner?: DepositCandidate): Promise<AdoptResult> {
  if (c.adopted) throw new Error(t("fixedincome.error.alreadyAdded", { reference: c.reference }));
  // A renewal is booked from its first leg so the handover rows are written once, in order.
  if (c.renewedFrom && partner && partner.reference === c.renewedFrom) {
    const first = await adoptDeposit(db, partner, { ...(opts.maturityDate ? { maturityDate: opts.maturityDate } : {}), ...(opts.asOf ? { asOf: opts.asOf } : {}), issuer: opts.issuer }, c);
    return { ...first.partner!, partner: first };
  }
  const asOf = opts.asOf ?? todayIso();
  const existing = c.known ? await repo.getInstrument(db, c.known.instrumentId) : undefined;
  const printedTerms = existing ? termsOf(existing) : null;
  // renewed under the same number: this holding is the first term, which ended when its interest was paid out
  const renewal = c.renewals?.[0];
  // A renewal's handover date may be edited by the user; the first leg matures then, and both legs' rates follow.
  const maturityDate = renewal?.date ?? (c.renewedInto ? opts.maturityDate : undefined) ?? c.closedDate ?? opts.maturityDate ?? c.known?.maturityDate ?? addMonths(c.startDate, 12);
  // what the bank paid when this holding's term ended: the evidence its rate is solved on, once its rows are booked
  const paid: Dec | null = renewal ? c.principal.plus(renewal.interest) : c.renewedInto ? c.maturityAmount : c.closedDate ? wholeDepositPaid(c) : null;
  // A printed deposit keeps its printed schedule (an RD's 36 instalments, not the three seen so far);
  // the ledger settles only the rate and the maturity.
  let terms: FixedIncomeTerms = printedTerms
    ? { ...printedTerms, maturityDate, ...(opts.compounding ? { compounding: opts.compounding } : {}) }
    : { ...baseTerms(c, maturityDate), rate: ZERO, compounding: opts.compounding ?? "quarterly" };
  if (opts.issuer) terms.issuer = opts.issuer;
  if (renewal) terms = { ...terms, payout: "cumulative", termMonths: renewal.termMonths };
  // (a renewal's first term ended with a known payment: the rate given is for the term still open, not this one)
  let settleAfter = false;
  if (opts.ratePct && !renewal) terms.rate = opts.ratePct;
  else if (paid) {
    // the printed rate when the printed terms pay exactly that on that date (the deposit ran its term), else the
    // rate that does on the deposit's own value function (a premature closure earns less than the printed rate),
    // solved once the rows are booked, from the holding's own ledger
    const printedPays = printedTerms !== null && printedTerms.maturityDate === maturityDate && maturityValue(printedTerms).toDecimalPlaces(2).eq(paid);
    terms.rate = printedPays ? printedTerms.rate : (c.impliedRatePct ?? D(7));
    settleAfter = !printedPays;
  } else {
    terms.rate = c.known?.ratePct ?? c.impliedRatePct ?? D(7);
    if (!c.known && !c.impliedRatePct) terms = markAssumed(terms, "rate", true);
  }
  // a printed maturity amount belongs to the printed maturity date; a closed deposit's is set when its rate is settled
  if (terms.maturityAmount && printedTerms?.maturityDate !== terms.maturityDate) delete terms.maturityAmount;
  if (!renewal) for (const k of opts.assumed ?? []) terms = markAssumed(terms, k, true);
  // Still open long after the maturity it was given, with no closure in a statement that runs on: the bank rolled it
  // over (Canara's term deposits renew by default). It keeps earning at this rate, term after term, until a closure appears.
  // Only without bank-printed terms (a summary that says "matured" is believed), and only once the maturity is a
  // month behind, so a statement that merely has not caught up with a fresh maturity is not read as a renewal.
  if (opts.autoRenew || (!printedTerms && !c.closedDate && !c.renewedInto && !renewal && terms.maturityDate < addDays(asOf, -30))) {
    terms.autoRenew = true;
    // the term it renews by is kept: the user's, else start to the maturity given (an assumption when that maturity was)
    const term = opts.termMonths ? { months: opts.termMonths, days: 0, assumed: false } : depositTerm({ ...terms, autoRenew: false });
    terms = markAssumed({ ...terms, termMonths: term.months, ...(term.days > 0 ? { termDays: term.days } : {}) }, "termMonths", term.assumed || (!opts.termMonths && (opts.assumed ?? []).includes("maturityDate")));
    terms.maturityDate = rolledMaturity(terms, asOf);
  }

  // One booking, one closing credit: the deposit is one unit priced at its whole value.
  // Several bookings (RD instalments, top-ups) or a part withdrawn: units are rupees of principal.
  const partWithdrawn = c.principalCredits.length > 1 || (!c.closedDate && c.principalCredits.length > 0);
  const rupeeUnits = partWithdrawn || (printedTerms ? printedTerms.unit === "rupee" : c.kind === "rd" || c.bookings.length > 1);
  const tail = c.reference.slice(-5);
  const instrument = existing
    ? await repo.updateInstrument(db, existing.id, {
        ...(opts.name ? { name: opts.name } : {}),
        // keep the printed (masked) number unless the statement's own number agrees with it digit for digit
        identifiers: withTerms(existing.identifiers, { ...terms, reference: referenceMatches(c.reference, c.known!.reference) ? c.reference : c.known!.reference, unit: rupeeUnits ? "rupee" : "deposit" }),
        notes: c.known?.entered ? withNote(existing.notes, t("fixedincome.note.addedFromStatement", { reference: asWritten(c.reference) })) : t("fixedincome.note.summaryTermsLinked", { reference: asWritten(c.reference) }),
      })
    : await repo.createInstrument(db, {
    kind: "fd",
    name: opts.name ?? `${c.kind === "rd" ? "RD" : "FD"} ${tail}${opts.issuer ? ` · ${opts.issuer}` : ""}`,
    symbol: `${c.kind === "rd" ? "RD" : "FD"}-${tail}`,
    isin: null,
    exchange: null,
    currency: c.bookings[0]!.currency,
    assetClass: "debt",
    subClass: c.kind === "rd" ? "RD" : "FD",
    geography: "india",
    liquidity: "locked",
    identifiers: serialiseTerms({ ...terms, unit: rupeeUnits ? "rupee" : "deposit" }),
    priceSource: "accrual",
    manualValued: true,
    notes: `Reconstructed from the bank statement (deposit ${c.reference}${c.renewedInto ? `; matured ${c.closedDate} into ${c.renewedInto}, handover date estimated` : ""}${renewal ? `; term 1 of ${(c.renewals?.length ?? 0) + 1}, interest paid out on ${renewal.date} and the principal renewed` : ""}).`,
  });

  let retyped = 0;
  // the deposit was entered by hand as an opening balance: the bank's booking takes its place (cash does not change)
  for (const id of c.known?.entered ?? []) {
    const row = await repo.getTransaction(db, id);
    if (row && row.type === "OPENING_BALANCE" && row.instrumentId === instrument.id) {
      await repo.deleteTransaction(db, id);
      retyped++;
    }
  }
  for (const t of c.bookings) {
    await repo.updateTransaction(db, t.id, {
      type: "BUY",
      instrumentId: instrument.id,
      quantity: rupeeUnits ? t.amount : ONE,
      price: rupeeUnits ? ONE : t.amount,
    });
    retyped++;
  }
  // a renewal chain: the first term holds its booking and the interest paid when it ended; the closure belongs to the last term
  if (!renewal) {
    for (const [i, t] of c.principalCredits.entries()) {
      // the final credit of a closed deposit closes whatever is left (quantity null → engine takes the whole position);
      // any other principal credit is a part withdrawn: that many rupee units sold at par
      const last = i === c.principalCredits.length - 1 && c.closedDate !== null;
      await repo.updateTransaction(db, t.id, {
        type: last ? "MATURITY" : "SELL",
        instrumentId: instrument.id,
        quantity: last ? null : t.amount,
        price: last ? null : ONE,
      });
      retyped++;
    }
  }
  for (const t of renewal ? renewal.credits : c.interestCredits) {
    await repo.updateTransaction(db, t.id, { type: "INTEREST", instrumentId: instrument.id });
    retyped++;
  }

  // Renewal handover: no bank row exists for it, so write the two legs ourselves. MATURITY of the
  // first deposit and BUY of the second on the same day net to zero cash, which is exactly what
  // happened inside the bank. Tagged with the statement's batch so a re-import deletion removes them.
  let partnerResult: AdoptResult | undefined;
  if (c.renewedInto && partner && partner.reference === c.renewedInto && c.maturityAmount) {
    const batchId = c.bookings[0]?.importBatchId ?? null;
    const groupId = `renewal:${c.reference}:${partner.reference}`;
    const handover = maturityDate;
    await repo.createTransaction(db, {
      accountId: c.accountId,
      instrumentId: instrument.id,
      type: "MATURITY",
      tradeDate: handover,
      quantity: null,
      price: null,
      amount: c.maturityAmount,
      fees: ZERO,
      taxes: ZERO,
      currency: c.bookings[0]!.currency,
      narration: `${c.kind === "rd" ? "RD" : "FD"} ${c.reference} matured; proceeds renewed into ${partner.reference} (no cash movement)`,
      notes: c.closureEstimated ? "Handover date estimated from the amounts; edit if the deposit advice says otherwise." : null,
      groupId,
      importBatchId: batchId,
    });
    retyped++;
    const partnerTotal = partner.principal.plus(partner.interestCredits.reduce((s, t) => s.plus(t.amount), ZERO));
    const partnerTerms = partner.closedDate
      ? settleRate({ kind: "fd", principal: partner.principal, startDate: handover, maturityDate: partner.closedDate, compounding: "quarterly", payout: "cumulative", unit: "deposit", ...(opts.issuer ? { issuer: opts.issuer } : {}) }, partnerTotal)
      : null;
    partnerResult = await adoptRenewedLeg(db, partner, { issuer: opts.issuer, startDate: handover, ...(partnerTerms ? { ratePct: partnerTerms.rate } : {}) }, instrument, groupId, batchId, partnerTerms ? { ...(partnerTerms.convention ? { convention: partnerTerms.convention } : {}), ...(partnerTerms.rounding ? { rounding: partnerTerms.rounding } : {}), maturityAmount: partnerTotal } : {});
  }
  if (renewal) partnerResult = await bookRenewedTerms(db, c, instrument, terms, opts);
  if (settleAfter) await settleClosedRate(db, instrument, { force: true });
  const settled = (await repo.getInstrument(db, instrument.id))!;
  const priceRows = await rebuildAccrualPrices(db, settled, asOf);
  return { instrument: settled, retyped, priceRows, ...(partnerResult ? { partner: partnerResult } : {}) };
}

/**
 * The later terms of a deposit renewed under its own number. Each ended term gets a MATURITY of
 * its principal on the day its interest was paid out, and the next term a BUY of it the same day (no
 * cash moves: the bank kept the principal); each term's rate is the one that grows the principal into
 * principal + the interest it paid. The last term takes the deposit's closure, or stays open (renewing
 * again when its maturity has passed).
 */
async function bookRenewedTerms(db: Db, c: DepositCandidate, first: Instrument, firstTerms: FixedIncomeTerms, opts: AdoptOptions): Promise<AdoptResult | undefined> {
  const renewals = c.renewals ?? [];
  const currency = c.bookings[0]!.currency;
  const batchId = c.bookings[0]?.importBatchId ?? null;
  const asOf = opts.asOf ?? todayIso();
  const results: AdoptResult[] = [];
  let prev = first;
  for (let i = 0; i < renewals.length; i++) {
    const r = renewals[i]!;
    const next = renewals[i + 1];
    const groupId = `renewal:${c.reference}:${r.date}`;
    await repo.createTransaction(db, {
      accountId: c.accountId,
      instrumentId: prev.id,
      type: "MATURITY",
      tradeDate: r.date,
      quantity: null,
      price: null,
      amount: c.principal,
      fees: ZERO,
      taxes: ZERO,
      currency,
      narration: `FD ${c.reference}: term ended, interest paid out, principal renewed under the same number (no cash movement)`,
      notes: null,
      groupId,
      importBatchId: batchId,
    });
    const closingInterest = next ? next.credits : c.interestCredits.filter((t) => !renewals.some((x) => x.credits.includes(t)));
    const end = next?.date ?? c.closedDate;
    // the last term may have been withdrawn in parts: then its units are rupees and each part a SELL of them
    const parts = !next && (c.principalCredits.length > 1 || (!c.closedDate && c.principalCredits.length > 0));
    let terms: FixedIncomeTerms = { ...firstTerms, startDate: r.date, maturityDate: end ?? opts.maturityDate ?? addMonths(r.date, r.termMonths), termMonths: next?.termMonths ?? r.termMonths };
    delete terms.maturityAmount;
    delete terms.autoRenew;
    delete terms.termDays;
    delete terms.assumed;
    // a term that ended gets its rate from what the bank paid, once its rows are booked
    terms.rate = end ? firstTerms.rate : (opts.ratePct ?? firstTerms.rate);
    if (!end) {
      // the term still open: the user's rate and maturity, or assumptions
      if (!opts.ratePct || opts.assumed?.includes("rate")) terms = markAssumed(terms, "rate", true);
      if (!opts.maturityDate || opts.assumed?.includes("maturityDate")) terms = markAssumed(terms, "maturityDate", true);
    }
    if (!end && terms.maturityDate <= asOf) {
      // no closure since: the bank renewed it again
      terms.autoRenew = true;
      terms.maturityDate = rolledMaturity(terms, asOf);
    }
    const instrument = await repo.createInstrument(db, {
      kind: "fd",
      name: `${first.name} · renewed ${r.date}`,
      symbol: `${first.symbol ?? `FD-${c.reference.slice(-5)}`}-R${i + 1}`,
      isin: null,
      exchange: null,
      currency,
      assetClass: "debt",
      subClass: "FD",
      geography: "india",
      liquidity: "locked",
      identifiers: serialiseTerms({ ...terms, unit: parts ? "rupee" : "deposit" }),
      priceSource: "accrual",
      manualValued: true,
      notes: t("fixedincome.note.renewedTerm", { number: i + 2, reference: asWritten(c.reference), date: r.date, interest: money(r.interest, currency) }),
    });
    await repo.createTransaction(db, {
      accountId: c.accountId,
      instrumentId: instrument.id,
      type: "BUY",
      tradeDate: r.date,
      quantity: parts ? c.principal : ONE,
      price: parts ? ONE : c.principal,
      amount: c.principal,
      fees: ZERO,
      taxes: ZERO,
      currency,
      narration: `FD ${c.reference} renewed for another term with its principal (no cash movement)`,
      notes: null,
      groupId,
      importBatchId: batchId,
    });
    let retyped = 1;
    if (!next) {
      for (const [k, t] of c.principalCredits.entries()) {
        // a part withdrawn is a SELL of that many rupee units; only the credit that closes the deposit takes all that is left
        const last = k === c.principalCredits.length - 1 && c.closedDate !== null;
        await repo.updateTransaction(db, t.id, { type: last ? "MATURITY" : "SELL", instrumentId: instrument.id, quantity: last ? null : t.amount, price: last ? null : ONE });
        retyped++;
      }
    }
    for (const t of closingInterest) {
      await repo.updateTransaction(db, t.id, { type: "INTEREST", instrumentId: instrument.id });
      retyped++;
    }
    if (end) await settleClosedRate(db, instrument, { force: true });
    const settled = (await repo.getInstrument(db, instrument.id))!;
    const priceRows = await rebuildAccrualPrices(db, settled, asOf);
    results.push({ instrument: settled, retyped, priceRows });
    prev = settled;
  }
  return results.reduceRight<AdoptResult | undefined>((acc, x) => ({ ...x, ...(acc ? { partner: acc } : {}) }), undefined);
}

/**
 * A deposit added as one holding whose rows show it renewed under its own number (booked as a
 * "yearly payout" by an earlier version) is split into its terms in place: the holding becomes the first
 * term, the later terms are created and the closure rows move to the last. Nothing happens when the
 * terms were booked already or the rows are spread over other holdings.
 */
export async function splitRenewedDeposit(db: Db, c: DepositCandidate): Promise<AdoptResult | null> {
  const renewal = c.renewals?.[0];
  if (!c.adopted || !renewal || c.kind !== "fd") return null;
  const ownerId = c.bookings.find((t) => t.instrumentId)?.instrumentId;
  const owner = ownerId ? await repo.getInstrument(db, ownerId) : undefined;
  const t0 = owner ? termsOf(owner) : null;
  if (!owner || !t0 || t0.kind !== "fd" || t0.unit === "rupee") return null;
  if ([...c.principalCredits, ...c.interestCredits].some((t) => t.instrumentId !== owner.id)) return null;
  const own = (await repo.listTransactions(db, { instrumentId: owner.id }, { limit: 100_000, offset: 0 })).rows;
  if (own.some((t) => t.groupId?.startsWith(`renewal:${c.reference}:`))) return null;
  let terms: FixedIncomeTerms = { ...t0, payout: "cumulative", maturityDate: renewal.date, termMonths: renewal.termMonths };
  delete terms.autoRenew;
  delete terms.maturityAmount;
  delete terms.termDays;
  terms = markAssumed(terms, "rate", false);
  const settled = settleRate(terms, c.principal.plus(renewal.interest));
  if (settled) terms = { ...settled, maturityAmount: c.principal.plus(renewal.interest) };
  const updated = await repo.updateInstrument(db, owner.id, {
    identifiers: withTerms(owner.identifiers, terms),
    notes: withNote(owner.notes, t("fixedincome.note.firstTerm", { terms: c.renewals!.length + 1, date: renewal.date })),
  });
  const partnerResult = await bookRenewedTerms(db, c, updated, terms, t0.issuer ? { issuer: t0.issuer } : {});
  const priceRows = await rebuildAccrualPrices(db, updated);
  return { instrument: updated, retyped: 0, priceRows, ...(partnerResult ? { partner: partnerResult } : {}) };
}

/**
 * Book a closure credit found later (a narration the scanner did not know at the time, or a
 * number that differs from the booking's) against the open deposit it belongs to: principal
 * credits become MATURITY (the last one) / SELL, interest credits INTEREST, all on that
 * instrument; cash is unchanged and the accrual series is rebuilt.
 */
export async function adoptClosure(db: Db, o: OrphanClosure, instrumentId: string): Promise<{ instrument: Instrument; retyped: number; reopened?: IsoDate }> {
  let instrument = await repo.getInstrument(db, instrumentId);
  if (!instrument) throw new Error(t("fixedincome.error.instrumentGone"));
  let terms = termsOf(instrument);
  let retyped = 0;
  // the deposit was booked closed before these credits: that closing credit was a part withdrawn
  const first = o.principalCredits.reduce<IsoDate | null>((m, t) => (m === null || t.tradeDate < m ? t.tradeDate : m), null);
  const own = (await repo.listTransactions(db, { instrumentId }, { limit: 100_000, offset: 0 })).rows;
  const earlier = first ? own.filter((t) => t.type === "MATURITY" && t.tradeDate < first) : [];
  let reopened: IsoDate | undefined;
  if (earlier.length > 0) {
    if (earlier.some((t) => t.groupId?.startsWith("renewal:"))) throw new Error(t("fixedincome.error.termRenewed", { name: instrument.name }));
    if (!closedShort(own, earlier.reduce((m, t) => (t.tradeDate > m ? t.tradeDate : m), earlier[0]!.tradeDate))) throw new Error(t("fixedincome.error.paidInFull", { name: instrument.name }));
    // units become rupees of principal: the booking, any part already out, and the earlier "closing" credit as a part
    if (terms && terms.unit !== "rupee") {
      for (const b of own.filter((t) => t.type === "BUY" || t.type === "OPENING_BALANCE")) {
        await repo.updateTransaction(db, b.id, { quantity: b.amount, price: ONE });
        retyped++;
      }
    }
    for (const m of earlier) {
      await repo.updateTransaction(db, m.id, { type: "SELL", quantity: m.amount, price: ONE });
      retyped++;
    }
    reopened = earlier[earlier.length - 1]!.tradeDate;
    if (terms) {
      const last = o.principalCredits.reduce((m, t) => (t.tradeDate > m ? t.tradeDate : m), first!);
      const next: FixedIncomeTerms = { ...terms, unit: "rupee", maturityDate: last };
      delete next.maturityAmount;
      delete next.autoRenew;
      instrument = await repo.updateInstrument(db, instrument.id, {
        identifiers: withTerms(instrument.identifiers, next),
        notes: withNote(instrument.notes, t("fixedincome.note.partWithdrawn", { credit: reopened, date: last })),
      });
      terms = next;
    }
  }
  // a closure paid in parts on a deposit booked as one unit: units become rupees of principal, so a part withdrawn
  // leaves the rest on deposit instead of emptying the holding at the first credit
  if (reopened === undefined && o.principalCredits.length > 1 && terms && terms.unit !== "rupee") {
    for (const b of own.filter((t) => t.type === "BUY" || t.type === "OPENING_BALANCE")) {
      await repo.updateTransaction(db, b.id, { quantity: b.amount, price: ONE });
      retyped++;
    }
    const next: FixedIncomeTerms = { ...terms, unit: "rupee" };
    instrument = await repo.updateInstrument(db, instrument.id, { identifiers: withTerms(instrument.identifiers, next) });
    terms = next;
  }
  const rupeeUnits = terms?.unit === "rupee";
  for (const [i, t] of o.principalCredits.entries()) {
    const last = i === o.principalCredits.length - 1;
    await repo.updateTransaction(db, t.id, {
      type: last ? "MATURITY" : "SELL",
      instrumentId: instrument.id,
      quantity: last ? null : rupeeUnits ? t.amount : null,
      price: last ? null : ONE,
    });
    retyped++;
  }
  for (const t of o.interestCredits) {
    await repo.updateTransaction(db, t.id, { type: "INTEREST", instrumentId: instrument.id });
    retyped++;
  }
  // closed now: what the bank paid settles the rate unless the terms already pay exactly that
  await settleClosedRate(db, instrument, { force: reopened !== undefined });
  const settled = (await repo.getInstrument(db, instrument.id))!;
  await rebuildAccrualPrices(db, settled);
  return { instrument: settled, retyped, ...(reopened ? { reopened } : {}) };
}

/**
 * A closed deposit whose terms do not pay what the bank paid on its closing date gets the rate that does,
 * solved on its own value function and convention, and matures on that date. Terms that already
 * reproduce the payment (a printed rate on a deposit that ran its term) are kept; payout deposits are
 * valued from their credits instead. Returns true when the terms changed.
 */
export async function settleClosedRate(db: Db, instrument: Instrument, opts: { force?: boolean; paid?: Dec } = {}): Promise<boolean> {
  const t = termsOf(instrument);
  if (!t || t.kind === "bond" || (t.kind === "fd" && t.payout !== "cumulative" && t.payout !== "at_maturity")) return false;
  const own = (await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 100_000, offset: 0 })).rows;
  const booked = closureOf(own);
  // `paid`: what it is known to have paid in all, where its closing row carries only a part of it
  const closure = booked && opts.paid ? { ...booked, proceeds: opts.paid, paid: opts.paid } : booked;
  if (!closure || (!opts.force && reproducesEvidence(t, closure))) return false;
  const settled = settleRate({ ...t, maturityDate: closure.date }, closure.paid);
  if (!settled) return false;
  const rate = settled.rate;
  const next: FixedIncomeTerms = markAssumed({ ...settled, maturityAmount: closure.paid }, "rate", false);
  delete next.autoRenew;
  await repo.updateInstrument(db, instrument.id, {
    identifiers: withTerms(instrument.identifiers, next),
    notes: withNote(instrument.notes, rateSetNote(rate, closure.proceeds, instrument.currency, closure.date)),
  });
  return true;
}

/**
 * Instalments (or top-ups) imported after a deposit was added: link them to it as BUYs of rupee
 * units, so the position keeps growing with the money paid in; cash is unchanged. A closed RD
 * takes those dated before its closure that its schedule is missing and its rate is settled again.
 */
export async function adoptInstalments(db: Db, c: DepositCandidate): Promise<{ instrument: Instrument; linked: number }> {
  const owner = c.bookings.find((t) => t.instrumentId)?.instrumentId;
  if (!owner) throw new Error(t("fixedincome.error.notAddedYet", { reference: c.reference }));
  const instrument = await repo.getInstrument(db, owner);
  if (!instrument) throw new Error(t("fixedincome.error.instrumentGone"));
  const terms = termsOf(instrument);
  if (terms?.unit !== "rupee") throw new Error(t("fixedincome.error.oneUnit", { name: instrument.name }));
  const closure = closureOf((await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 100_000, offset: 0 })).rows);
  if (closure && (c.lateBookings ?? []).some((t) => t.tradeDate > closure.date)) throw new Error(t("fixedincome.error.alreadyMatured", { name: instrument.name }));
  let linked = 0;
  // an RD added by hand: each debit takes the place of the hand row the app typed for its month, so it is not held twice
  const own = (await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 100_000, offset: 0 })).rows;
  for (const id of handInstalmentsTaken(c.lateBookings ?? [], own.filter((r) => r.accountId === c.accountId))) await repo.deleteTransaction(db, id);
  for (const t of c.lateBookings ?? []) {
    await repo.updateTransaction(db, t.id, { type: "BUY", instrumentId: instrument.id, quantity: t.amount, price: ONE });
    linked++;
  }
  if (linked > 0) {
    if (closure) await settleClosedRate(db, instrument);
    await rebuildAccrualPrices(db, (await repo.getInstrument(db, instrument.id))!);
  }
  return { instrument, linked };
}

/** After an import: link every instalment that belongs to a deposit already added (no decision to make). Returns how many rows. */
export async function linkLateBookings(db: Db): Promise<number> {
  return (await linkLateBookingsDetailed(db)).linked;
}

/**
 * After an import (and in healDeposits): link every instalment that belongs to a deposit already added, and give a
 * deposit booked closed by a credit short of its principal the rest that came back under its number later (the earlier
 * credit becomes a part withdrawn). Nothing to decide, cash unchanged; `lines` say what was done, for the banner.
 */
export async function linkLateBookingsDetailed(db: Db): Promise<{ linked: number; lines: string[] }> {
  const txns = await repo.allTransactions(db);
  const instruments = await repo.listInstruments(db);
  let n = 0;
  const lines: string[] = [];
  const scan = scanDepositsDetailed(txns, instruments);
  for (const c of scan.candidates) {
    if (!c.adopted || !c.lateBookings?.length) continue;
    const owner = c.bookings.find((t) => t.instrumentId)?.instrumentId;
    const inst = owner ? instruments.find((i) => i.id === owner) : undefined;
    if (!inst || termsOf(inst)?.unit !== "rupee") continue;
    const linked = (await adoptInstalments(db, c)).linked;
    n += linked;
    if (linked > 0) lines.push(t("fixedincome.after.instalmentsLinked", { name: inst.name, count: linked }));
  }
  for (const o of scan.orphans) {
    if (!o.closes?.reopens) continue;
    await adoptClosure(db, o, o.closes.instrumentId);
    n += o.principalCredits.length + o.interestCredits.length;
    lines.push(t("fixedincome.after.restClosed", { name: o.closes.name, date: o.closes.reopens, amount: money(o.principal.plus(o.interest), instruments.find((i) => i.id === o.closes!.instrumentId)?.currency ?? "INR"), closed: o.date }));
  }
  return { linked: n, lines };
}

export interface HealReport {
  /** Instalments linked to deposits already added (an Axis RD's "FUNDING TO ACC" first instalment), and the rest of deposits closed short. */
  linked: number;
  /** What linking did, one line per deposit. */
  linkedLines: string[];
  /** Deposits split into their terms (renewed under the same number, booked as one payout deposit by an earlier version). */
  split: string[];
  /** Closed deposits whose rate was settled on what the bank paid. */
  settled: string[];
  /** Bonds that had no terms and got them from their evidence. */
  bonds: string[];
  /** Accrual series rebuilt. */
  rebuilt: number;
}

/**
 * Bonds held with no terms get terms read from their own evidence: face from the acquisition price, coupon
 * from the symbol, frequency from the coupons paid, maturity from the redemption or the symbol's year; the accrual
 * series then prices them. Terms read this way are read again on every run: coupons and a redemption that
 * arrive later (bank statements imported after the broker's report, a redemption booked from its bank credit) reach the terms and
 * the series. A bond with market prices of its own is left to them; terms the user saved are theirs.
 */
export async function priceBondsFromEvidence(db: Db): Promise<string[]> {
  const txns = await repo.allTransactions(db);
  const out: string[] = [];
  for (const i of await repo.listInstruments(db)) {
    if (i.kind !== "bond" && i.kind !== "sdi") continue;
    const before = isEvidenceDerived(i.identifiers);
    if (termsOf(i) && !before) continue;
    const derived = deriveBondTerms(i, txns.filter((t) => t.instrumentId === i.id));
    // evidence that no longer settles the terms (a part-redemption since): what was read stays
    if (!derived) continue;
    if (!before && (await repo.pricesFor(db, i.id)).some((p) => p.source !== "accrual")) continue;
    const identifiers: Record<string, string> = { ...withTerms(i.identifiers, derived.terms), [EVIDENCE_KEY]: "evidence", [EVIDENCE_SEEN_KEY]: derived.seen };
    const keys = new Set([...Object.keys(identifiers), ...Object.keys(i.identifiers)]);
    if ([...keys].every((k) => identifiers[k] === i.identifiers[k])) continue;
    const updated = await repo.updateInstrument(db, i.id, {
      identifiers,
      ...(i.priceSource ? {} : { priceSource: "accrual" }),
      ...(before ? {} : { notes: withNote(i.notes, t("fixedincome.note.evidenceTerms", { basis: derived.basis })) }),
    });
    await rebuildAccrualPrices(db, updated);
    out.push(i.name);
  }
  return out;
}

/**
 * Bring deposits added by earlier versions up to the present rules, from the ledger alone: link instalments
 * the scanner now recognises, split deposits renewed under their own number into terms, settle each
 * closed deposit's rate on what the bank paid, give term-less bonds terms from their evidence, and rebuild
 * every series (conventions, rolling terms, payout and coupon credits, anchoring). Idempotent; meant to run
 * once per database as a maintenance task.
 */
export async function healDeposits(db: Db, asOf: IsoDate = todayIso()): Promise<HealReport> {
  const { linked, lines: linkedLines } = await linkLateBookingsDetailed(db);
  const split: string[] = [];
  for (const c of scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db)).candidates) {
    if (!c.adopted || !c.renewals?.length) continue;
    const r = await splitRenewedDeposit(db, c);
    if (r) split.push(r.instrument.name);
  }
  const settled: string[] = [];
  for (const i of await repo.listInstruments(db)) if (i.kind === "fd" && (await settleClosedRate(db, i))) settled.push(i.name);
  const bonds = await priceBondsFromEvidence(db);
  let rebuilt = 0;
  for (const i of await repo.listInstruments(db)) if (isFixedIncomeKind(i.kind)) rebuilt += (await rebuildAccrualPrices(db, i, asOf)) > 0 ? 1 : 0;
  return { linked, linkedLines, split, settled, bonds, rebuilt };
}

/** The second leg of a renewal: a BUY funded by the first leg's maturity, then its own closure rows. */
async function adoptRenewedLeg(db: Db, c: DepositCandidate, opts: AdoptOptions & { startDate: IsoDate }, from: Instrument, groupId: string, batchId: string | null, settled: Pick<FixedIncomeTerms, "convention" | "rounding" | "maturityAmount"> = {}): Promise<AdoptResult> {
  const maturityDate = c.closedDate ?? opts.maturityDate ?? addMonths(opts.startDate, 12);
  const rate = opts.ratePct ?? c.impliedRatePct ?? D(7);
  // withdrawn in parts: rupee units, each part a SELL of them
  const parts = c.principalCredits.length > 1 || (!c.closedDate && c.principalCredits.length > 0);
  const terms: FixedIncomeTerms = { ...baseTerms({ ...c, startDate: opts.startDate }, maturityDate), rate, compounding: "quarterly", unit: parts ? "rupee" : "deposit", ...settled };
  if (opts.issuer) terms.issuer = opts.issuer;
  const tail = c.reference.slice(-5);
  const currency = c.principalCredits[0]?.currency ?? "INR";
  const instrument = await repo.createInstrument(db, {
    kind: "fd",
    name: `FD ${tail}${opts.issuer ? ` · ${opts.issuer}` : ""}`,
    symbol: `FD-${tail}`,
    isin: null,
    exchange: null,
    currency,
    assetClass: "debt",
    subClass: "FD",
    geography: "india",
    liquidity: "locked",
    identifiers: serialiseTerms(terms),
    priceSource: "accrual",
    manualValued: true,
    notes: `Renewal of ${from.name} (${c.renewedFrom}); start date estimated from the amounts.`,
  });
  await repo.createTransaction(db, {
    accountId: c.accountId,
    instrumentId: instrument.id,
    type: "BUY",
    tradeDate: opts.startDate,
    quantity: parts ? c.principal : ONE,
    price: parts ? ONE : c.principal,
    amount: c.principal,
    fees: ZERO,
    taxes: ZERO,
    currency,
    narration: `FD ${c.reference} opened with the maturity proceeds of ${c.renewedFrom} (no cash movement)`,
    notes: null,
    groupId,
    importBatchId: batchId,
  });
  let retyped = 1;
  for (const [i, t] of c.principalCredits.entries()) {
    const last = i === c.principalCredits.length - 1 && c.closedDate !== null;
    await repo.updateTransaction(db, t.id, { type: last ? "MATURITY" : "SELL", instrumentId: instrument.id, quantity: last ? null : t.amount, price: last ? null : ONE });
    retyped++;
  }
  for (const t of c.interestCredits) {
    await repo.updateTransaction(db, t.id, { type: "INTEREST", instrumentId: instrument.id });
    retyped++;
  }
  // its rate from what the bank paid on its own ledger (the parts and the closure), when it closed
  if (c.closedDate && parts) await settleClosedRate(db, instrument, { force: true });
  const booked = (await repo.getInstrument(db, instrument.id))!;
  const priceRows = await rebuildAccrualPrices(db, booked, opts.asOf);
  return { instrument: booked, retyped, priceRows };
}

/**
 * HDFC pays the interest of all payout-type deposits as one consolidated quarterly credit
 * ("INTEREST PAID TILL 30-SEP-2026") with no deposit number, so it cannot be attributed to a
 * holding from the statement alone. These stay as bank interest income; listed for information.
 */
export function scanUnassignedInterest(txns: readonly Transaction[]): Transaction[] {
  return txns.filter((t) => t.instrumentId === null && CREDIT_TYPES.has(t.type) && /\bINTEREST\s+PAID\s+TILL\b/i.test(t.narration ?? "")).sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : 1));
}

export const IGNORED_DEPOSITS_KEY = "deposits.ignored";

export async function ignoredDeposits(db: Db): Promise<Set<string>> {
  return new Set((await repo.getSetting<string[]>(db, IGNORED_DEPOSITS_KEY)) ?? []);
}

export async function setDepositIgnored(db: Db, reference: string, ignored: boolean): Promise<void> {
  const cur = await ignoredDeposits(db);
  if (ignored) cur.add(reference);
  else cur.delete(reference);
  await repo.setSetting(db, IGNORED_DEPOSITS_KEY, [...cur]);
}
