// Deposits reconstructed from bank statements. A bank prints the whole life of a fixed or
// recurring deposit in the savings account: the booking debit (with the deposit number), the
// monthly RD instalments, and the maturity or premature-closure credits. Grouping those rows by
// deposit number gives principal, dates and the maturity amount, and from those the rate the
// deposit actually earned. Adopting a candidate turns the statement rows into the holding's
// own ledger entries in place, so bank cash is untouched and nothing needs transfer matching.
//
// Narration vocabulary verified on a real HDFC statement; other banks' wording is
// added here as their statements arrive.

import type { Db } from "@/core/db/drizzle";
import type { Instrument, Transaction } from "@/core/db/schema";
import { D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { addMonths, rdValueOn, yearFraction } from "./accrual";
import { rebuildAccrualPrices } from "./book";
import { parseTerms, referenceMatches, serialiseTerms, termsOf, type FixedIncomeTerms } from "./terms";

export type DepositKind = "fd" | "rd";

interface Rule {
  re: RegExp;
  role: "booking" | "instalment" | "principal" | "interest";
  kind?: DepositKind;
}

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
  { re: /(\d{6,})\s*-\s*LAST\s+PART\s+OF\s+DEPOSIT/i, role: "principal" },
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
}

export interface KnownDeposit {
  instrumentId: string;
  name: string;
  ratePct: Dec;
  startDate: IsoDate;
  maturityDate: IsoDate;
  /** As the instrument carries it, possibly masked by the bank ("12345XXXXX67890"). */
  reference: string;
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
  if (c.kind === "rd") c.impliedRatePct = impliedRdRate(baseTerms(c, c.closedDate), total);
  else if (c.payout !== "cumulative") {
    // paid-out interest does not compound: simple rate on the principal over the term
    c.impliedRatePct = years.gt("0.02") ? interestCredits.div(c.principal).div(years).times(100).toDecimalPlaces(2) : null;
  } else c.impliedRatePct = impliedFdRate(c.principal, total, years);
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
  /** A deposit already booked and still open whose number this closure carries: it is that deposit's closure. */
  closes?: { instrumentId: string; name: string };
}

export interface DepositScan {
  candidates: DepositCandidate[];
  orphans: OrphanClosure[];
}

function match(narration: string): { rule: Rule; reference: string } | null {
  for (const rule of RULES) {
    const m = rule.re.exec(narration);
    if (m?.[1]) return { rule, reference: m[1] };
  }
  return null;
}

/** Rate (% p.a., quarterly compounding) that grows `principal` into `total` over `years`. */
export function impliedFdRate(principal: Dec, total: Dec, years: Dec): Dec | null {
  if (principal.lte(0) || total.lte(0) || years.lte("0.02")) return null;
  const periods = years.times(4).toNumber();
  const ratio = total.div(principal).toNumber();
  if (!(ratio > 0)) return null;
  const perPeriod = Math.pow(ratio, 1 / periods) - 1;
  return D(perPeriod * 4 * 100).toDecimalPlaces(2);
}

/** Rate (% p.a.) at which the RD schedule ends with `total` on `closedDate`; bisection on the accrual model. */
export function impliedRdRate(base: Omit<FixedIncomeTerms, "rate">, total: Dec): Dec | null {
  if (total.lte(base.principal) || !base.instalment || !base.months) return null;
  const valueAt = (pct: number) => rdValueOn({ ...base, rate: D(pct) }, base.maturityDate).toNumber();
  const target = total.toNumber();
  let lo = 0;
  let hi = 40;
  if (valueAt(hi) < target) return null;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (valueAt(mid) < target) lo = mid;
    else hi = mid;
  }
  return D((lo + hi) / 2).toDecimalPlaces(2);
}

function median(values: readonly Dec[]): Dec {
  const sorted = [...values].sort((a, b) => a.comparedTo(b));
  return sorted[Math.floor(sorted.length / 2)] ?? ZERO;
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
  const groups = new Map<string, { accountId: string; kind: DepositKind | null; bookings: Transaction[]; principal: Transaction[]; interest: Transaction[]; adopted: boolean }>();
  for (const t of txns) {
    const hit = match(t.narration ?? "");
    if (!hit) continue;
    const key = `${t.accountId}|${hit.reference}`;
    let g = groups.get(key);
    if (!g) {
      g = { accountId: t.accountId, kind: null, bookings: [], principal: [], interest: [], adopted: false };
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
        if (credit) g.principal.push(t);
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
  for (const t of txns) {
    if (!t.instrumentId) continue;
    taken.add(t.instrumentId);
    if (t.type === "MATURITY") {
      closedInstruments.add(t.instrumentId);
      const prev = closedOn.get(t.instrumentId);
      if (!prev || t.tradeDate > prev) closedOn.set(t.instrumentId, t.tradeDate);
    }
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
      if (owner && !closedInstruments.has(owner) && latePrincipal.length > 0) {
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
    const closedDate = g.principal.length ? g.principal[g.principal.length - 1]!.tradeDate : adoptedId ? (closedOn.get(adoptedId) ?? null) : null;
    const principalBack = g.principal.reduce((s, t) => s.plus(t.amount), ZERO);
    const interestCredits = g.interest.reduce((s, t) => s.plus(t.amount), ZERO);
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
    if (g.adopted && adoptedId && !closedInstruments.has(adoptedId)) {
      // only while the deposit is open: a booking after its closure is not its instalment (a duplicate row from an overlapping import, most likely)
      const late = g.bookings.filter((t) => !t.instrumentId);
      if (late.length > 0) c.lateBookings = late;
    }
    if (kind === "fd" && g.interest.length >= 2) {
      // Interest arriving as a series of credits means it was paid out, not compounded.
      const years = yearFraction(startDate, closedDate ?? g.interest[g.interest.length - 1]!.tradeDate).toNumber();
      const perYear = years > 0 ? g.interest.length / years : 0;
      c.payout = perYear >= 10 ? "monthly" : perYear >= 3 ? "quarterly" : perYear >= 1.5 ? "half_yearly" : "yearly";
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
    const idx = orphans.findIndex((o) => !o.closes && o.accountId === c.accountId && o.date > lastBooking && o.principal.gte(c.principal) && o.principal.lte(c.principal.times("1.6")));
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
  name?: string;
  issuer?: string;
  /** Overrides the implied rate (required for an open deposit, whose rate the statement cannot tell). */
  ratePct?: Dec;
  /** For an open deposit; a closed one matures on its closing date. */
  maturityDate?: IsoDate;
  compounding?: FixedIncomeTerms["compounding"];
}

export interface AdoptResult {
  instrument: Instrument;
  retyped: number;
  priceRows: number;
  /** The other leg of a renewal, booked in the same call. */
  partner?: AdoptResult;
}

/**
 * Turn a candidate into a holding inside the same bank account: create the instrument with the
 * derived terms and retype the statement rows in place (booking → BUY, principal credit →
 * MATURITY/SELL, interest → INTEREST on the instrument). Cash totals do not change, so the
 * account still reconciles; the deposit now has a position, an accrual value and a return.
 */
export async function adoptDeposit(db: Db, c: DepositCandidate, opts: AdoptOptions = {}, partner?: DepositCandidate): Promise<AdoptResult> {
  if (c.adopted) throw new Error(`Deposit ${c.reference} is already linked to a holding`);
  // A renewal is booked from its first leg so the handover rows are written once, in order.
  if (c.renewedFrom && partner && partner.reference === c.renewedFrom) {
    const first = await adoptDeposit(db, partner, { ...(opts.maturityDate ? { maturityDate: opts.maturityDate } : {}), issuer: opts.issuer }, c);
    return { ...first.partner!, partner: first };
  }
  // A renewal's handover date may be edited by the user; the first leg matures then, and both legs' rates follow.
  const maturityDate = (c.renewedInto ? opts.maturityDate : undefined) ?? c.closedDate ?? opts.maturityDate ?? c.known?.maturityDate ?? addMonths(c.startDate, 12);
  // A closed deposit's own figures beat the printed rate (a premature closure earns less); an open one takes the printed rate.
  let rate = opts.ratePct ?? (c.closedDate ? c.impliedRatePct : null) ?? c.known?.ratePct ?? c.impliedRatePct ?? D(7);
  if (c.renewedInto && c.maturityAmount && !opts.ratePct) {
    rate = (c.kind === "rd" ? impliedRdRate(baseTerms(c, maturityDate), c.maturityAmount) : impliedFdRate(c.principal, c.maturityAmount, yearFraction(c.startDate, maturityDate))) ?? D(7);
  }
  const existing = c.known ? await repo.getInstrument(db, c.known.instrumentId) : undefined;
  const printedTerms = existing ? termsOf(existing) : null;
  // A printed deposit keeps its printed schedule (an RD's 36 instalments, not the three seen so far);
  // the ledger settles only the rate and the maturity.
  const terms: FixedIncomeTerms = printedTerms
    ? { ...printedTerms, rate, maturityDate, ...(opts.compounding ? { compounding: opts.compounding } : {}) }
    : { ...baseTerms(c, maturityDate), rate, compounding: opts.compounding ?? "quarterly" };
  if (opts.issuer) terms.issuer = opts.issuer;

  // One booking, one closing credit: the deposit is one unit priced at its whole value.
  // Several bookings (RD instalments, top-ups) or partial withdrawals: units are rupees of principal.
  const rupeeUnits = printedTerms ? printedTerms.unit === "rupee" : c.kind === "rd" || c.bookings.length > 1 || c.principalCredits.length > 1;
  const tail = c.reference.slice(-5);
  const instrument = existing
    ? await repo.updateInstrument(db, existing.id, {
        ...(opts.name ? { name: opts.name } : {}),
        identifiers: {
          ...existing.identifiers,
          // keep the printed (masked) number unless the statement's own number agrees with it digit for digit
          ...serialiseTerms({ ...terms, reference: referenceMatches(c.reference, c.known!.reference) ? c.reference : c.known!.reference, unit: printedTerms?.unit ?? (rupeeUnits ? "rupee" : "deposit") }),
        },
        notes: `Terms from the bank's deposit summary; rows linked from the bank statement (booking reference ${c.reference}).`,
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
    notes: `Reconstructed from the bank statement (deposit ${c.reference}${c.renewedInto ? `; matured ${c.closedDate} into ${c.renewedInto}, handover date estimated` : ""}).`,
  });

  let retyped = 0;
  for (const t of c.bookings) {
    await repo.updateTransaction(db, t.id, {
      type: "BUY",
      instrumentId: instrument.id,
      quantity: rupeeUnits ? t.amount : ONE,
      price: rupeeUnits ? ONE : t.amount,
    });
    retyped++;
  }
  for (const [i, t] of c.principalCredits.entries()) {
    const last = i === c.principalCredits.length - 1;
    await repo.updateTransaction(db, t.id, {
      type: last ? "MATURITY" : "SELL",
      instrumentId: instrument.id,
      // the final credit closes whatever is left (quantity null → engine takes the whole position);
      // an earlier partial credit is taken as principal only
      quantity: last ? null : rupeeUnits ? t.amount : null,
      price: last ? null : ONE,
    });
    retyped++;
  }
  for (const t of c.interestCredits) {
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
    const partnerRate = partner.closedDate ? impliedFdRate(partner.principal, partnerTotal, yearFraction(handover, partner.closedDate)) : null;
    partnerResult = await adoptRenewedLeg(db, partner, { issuer: opts.issuer, startDate: handover, ...(partnerRate ? { ratePct: partnerRate } : {}) }, instrument, groupId, batchId);
  }
  const priceRows = await rebuildAccrualPrices(db, instrument);
  return { instrument, retyped, priceRows, ...(partnerResult ? { partner: partnerResult } : {}) };
}

/**
 * Book a closure credit found later (a narration the scanner did not know at the time, or a
 * number that differs from the booking's) against the open deposit it belongs to: principal
 * credits become MATURITY (the last one) / SELL, interest credits INTEREST, all on that
 * instrument; cash is unchanged and the accrual series is rebuilt.
 */
export async function adoptClosure(db: Db, o: OrphanClosure, instrumentId: string): Promise<{ instrument: Instrument; retyped: number }> {
  const instrument = await repo.getInstrument(db, instrumentId);
  if (!instrument) throw new Error("Instrument not found");
  const terms = termsOf(instrument);
  const rupeeUnits = terms?.unit === "rupee";
  let retyped = 0;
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
  await rebuildAccrualPrices(db, instrument);
  return { instrument, retyped };
}

/**
 * Instalments (or top-ups) imported after a deposit was added: link them to it as BUYs of rupee
 * units, so the position keeps growing with the money paid in; cash is unchanged.
 */
export async function adoptInstalments(db: Db, c: DepositCandidate): Promise<{ instrument: Instrument; linked: number }> {
  const owner = c.bookings.find((t) => t.instrumentId)?.instrumentId;
  if (!owner) throw new Error(`Deposit ${c.reference} has not been added yet`);
  const instrument = await repo.getInstrument(db, owner);
  if (!instrument) throw new Error("Instrument not found");
  const terms = termsOf(instrument);
  if (terms?.unit !== "rupee") throw new Error(`${instrument.name} is booked as one unit; a further booking cannot be added to it`);
  const closed = (await repo.listTransactions(db, { instrumentId: instrument.id, type: "MATURITY" }, { limit: 1, offset: 0 })).total > 0;
  if (closed) throw new Error(`${instrument.name} has already matured; a booking after that is not its instalment`);
  let linked = 0;
  for (const t of c.lateBookings ?? []) {
    await repo.updateTransaction(db, t.id, { type: "BUY", instrumentId: instrument.id, quantity: t.amount, price: ONE });
    linked++;
  }
  if (linked > 0) await rebuildAccrualPrices(db, instrument);
  return { instrument, linked };
}

/** After an import: link every instalment that belongs to a deposit already added (no decision to make). Returns how many rows. */
export async function linkLateBookings(db: Db): Promise<number> {
  const txns = await repo.allTransactions(db);
  const instruments = await repo.listInstruments(db);
  let n = 0;
  for (const c of scanDepositsDetailed(txns, instruments).candidates) {
    if (!c.adopted || !c.lateBookings?.length) continue;
    const owner = c.bookings.find((t) => t.instrumentId)?.instrumentId;
    const inst = owner ? instruments.find((i) => i.id === owner) : undefined;
    if (!inst || termsOf(inst)?.unit !== "rupee") continue;
    n += (await adoptInstalments(db, c)).linked;
  }
  return n;
}

/** The second leg of a renewal: a BUY funded by the first leg's maturity, then its own closure rows. */
async function adoptRenewedLeg(db: Db, c: DepositCandidate, opts: AdoptOptions & { startDate: IsoDate }, from: Instrument, groupId: string, batchId: string | null): Promise<AdoptResult> {
  const maturityDate = c.closedDate ?? opts.maturityDate ?? addMonths(opts.startDate, 12);
  const rate = opts.ratePct ?? c.impliedRatePct ?? D(7);
  const terms: FixedIncomeTerms = { ...baseTerms({ ...c, startDate: opts.startDate }, maturityDate), rate, compounding: "quarterly", unit: "deposit" };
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
    quantity: ONE,
    price: c.principal,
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
    const last = i === c.principalCredits.length - 1;
    await repo.updateTransaction(db, t.id, { type: last ? "MATURITY" : "SELL", instrumentId: instrument.id, quantity: null, price: last ? null : ONE });
    retyped++;
  }
  for (const t of c.interestCredits) {
    await repo.updateTransaction(db, t.id, { type: "INTEREST", instrumentId: instrument.id });
    retyped++;
  }
  const priceRows = await rebuildAccrualPrices(db, instrument);
  return { instrument, retyped, priceRows };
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
