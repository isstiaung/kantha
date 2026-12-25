// Booking fixed-income holdings into the ledger: instrument with terms, the opening
// position, and the accrual price series. Core-level (DB, no UI) so it is testable
// with testDb() and reusable by importers.

import { MANUAL_SOURCE } from "@/core/market/types";
import type { Db } from "@/core/db/drizzle";
import type { Checkpoint, Instrument, Price, Transaction } from "@/core/db/schema";
import { ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, minDate, today as todayIso, type IsoDate } from "@/core/model/dates";
import type { InstrumentKind } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { depositValueOn, unitValueOn, accrualPriceSeriesFor, priceDecimals, fitConvention, maturityGap, maturityValue, monthsPerPeriod, periodEnds, rdInstalmentDates, settleRate, yearFractionBy } from "./accrual";
import { buildPositionBook } from "@/core/engine/positions";
import { t } from "@/strings";
import { money, percent, quantity } from "@/strings/format";

/**
 * A note the app writes on an instrument when it changes its terms: added after whatever the notes already say. It is kept
 * as written, in the words and the formats of the day it was written (money with its sign, a day as a day): the notes are the
 * reader's own field, nothing reads a note back, and it cannot be worded again later.
 */
export const withNote = (notes: string | null | undefined, note: string): string => (notes ? `${notes} ${note}` : note);
/** An interest rate to every decimal it has: "7.25%". */
export const rateText = (rate: Dec): string => percent(rate, rate.decimalPlaces());

// The check lines, worded here: inside the checks `t` is a deposit's terms. Amounts are in the deposit's currency.
const maturityDiffers = (printed: Dec, gap: Dec, currency: string): string => {
  const values = { printed: money(printed, currency), given: money(printed.plus(gap), currency), difference: money(gap.abs(), currency) };
  return gap.gt(0) ? t("fixedincome.check.maturityOver", { ...values }) : t("fixedincome.check.maturityUnder", { ...values });
};
const instalmentsMissing = (count: number, ledger: Dec, expected: Dec, instalment: Dec, missing: Dec, currency: string): string =>
  t("fixedincome.check.instalmentsMissing", { count, ledger: money(ledger, currency), expected: money(expected, currency), instalment: money(instalment, currency), missing: quantity(missing, 2) });
const instalmentsOver = (count: number, ledger: Dec, expected: Dec, instalment: Dec, currency: string): string =>
  t("fixedincome.check.instalmentsOver", { count, ledger: money(ledger, currency), expected: money(expected, currency), instalment: money(instalment, currency) });
import { rdInstalmentsToBook } from "./rdBooking";
import { atPurchaseYield } from "./bondYield";
import { couponCreditsPerUnit, EVIDENCE_KEY, EVIDENCE_SEEN_KEY, observedCouponSeries } from "./bondEvidence";
import { conventionOf, depositTerm, markAssumed, rolledMaturity, serialiseTerms, termsOf, withTerms, type FixedIncomeTerms, parseTerms, referenceMatches } from "./terms";

export type Booking = "opening_balance" | "buy";

export interface NewFixedIncomeHolding {
  accountId: string;
  name: string;
  terms: FixedIncomeTerms;
  isin?: string | null;
  /** Bonds: number of units held. FDs are always one unit. */
  units?: Dec;
  /**
   * "opening_balance": position at cost, no cash leg (the money left the bank directly, which the bank
   * statement already shows). "buy": also debits the account's cash, for platforms that hold a wallet.
   */
  booking: Booking;
  tradeDate?: IsoDate;
  currency?: string;
  /** Use "sdi" for Wint-style securitised debt; otherwise derived from terms.kind. */
  instrumentKind?: Extract<InstrumentKind, "fd" | "bond" | "sdi">;
  notes?: string | null;
  /** The day it is added (a decision's own day): an RD books the instalments due by it. Today when not given. */
  asOf?: IsoDate;
}

export interface BookedHolding {
  instrument: Instrument;
  transaction: Transaction;
  priceRows: number;
}

function slug(s: string | undefined, fallback: string): string {
  const t = (s ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "").slice(0, 12);
  return t || fallback;
}

/** Stable symbol when there is no ISIN: FD-<ISSUER>-<start> / BOND-<ISSUER>-<maturity>. */
export function fixedIncomeSymbol(t: FixedIncomeTerms, isin?: string | null): string {
  if (isin && isin.trim()) return isin.trim().toUpperCase();
  return t.kind === "fd" ? `FD-${slug(t.issuer, "FD")}-${t.startDate}` : `BOND-${slug(t.issuer, "BOND")}-${t.maturityDate}`;
}

/**
 * A bank's printed terms (its deposit summary) replace what an open deposit was booked with
 * (defaults, an implied rate) when they differ, and the accrual series is rebuilt. The printed
 * maturity amount and term come along, and the convention that reproduces the amount. A
 * deposit already closed in the ledger keeps what the bank paid: it takes the printed terms only when
 * they reproduce that payment on that date (it ran its printed term at the printed rate); otherwise it
 * keeps an implied rate, solved again on the printed convention. Returns true when something changed.
 */
export async function applyPrintedTerms(db: Db, instrument: Instrument, printed: Record<string, string>): Promise<boolean> {
  const current = termsOf(instrument);
  const parsed = parseTerms(printed, current?.kind ?? (instrument.kind === "bond" || instrument.kind === "sdi" ? "bond" : "fd"));
  if (!parsed) return false;
  // known so far without terms (a depository statement names a bond and its units, never its coupon or maturity): it takes
  // the printed ones whole
  if (!current) {
    const next = parsed.convention ? parsed : fitConvention(parsed);
    const updated = await repo.updateInstrument(db, instrument.id, {
      identifiers: withTerms(instrument.identifiers, next),
      // valued from its terms from now on, as a bond the platform's file creates is (fixedIncomeDefaults)
      ...(instrument.priceSource ? {} : { priceSource: "accrual", manualValued: true }),
      notes: withNote(instrument.notes, t("fixedincome.note.platformTerms", { rate: rateText(next.rate), date: next.maturityDate })),
    });
    await rebuildAccrualPrices(db, updated);
    return true;
  }
  const next = parsed.convention ? parsed : fitConvention({ ...parsed, issuer: parsed.issuer ?? current.issuer });
  const own = await ownTransactions(db, instrument.id);
  const closure = closureOf(own);
  // keep the ledger's full deposit number when the printed one only masks it
  const reference = current.reference && next.reference && referenceMatches(current.reference, next.reference) && !current.reference.includes("X") ? current.reference : (next.reference ?? current.reference);
  let merged: FixedIncomeTerms;
  if (closure) {
    const ranToTerm = next.maturityDate === closure.date && maturityValue({ ...next, unit: current.unit }).toDecimalPlaces(2).eq(closure.paid);
    if (ranToTerm) merged = printedOnto(current, next, reference);
    else {
      if (!next.convention) return false;
      merged = { ...current, convention: next.convention, ...(next.rounding ? { rounding: next.rounding } : {}) };
      const settled = settleRate({ ...merged, maturityDate: closure.date }, closure.paid);
      if (settled) merged = markAssumed({ ...settled, maturityAmount: closure.paid }, "rate", false);
    }
  } else merged = printedOnto(current, next, reference);
  if (sameTerms(current, merged)) return false;
  const updated = await repo.updateInstrument(db, instrument.id, {
    identifiers: withTerms(instrument.identifiers, merged),
    notes: withNote(
      instrument.notes,
      closure && merged.rate !== next.rate
        ? t("fixedincome.note.closedPrinted", { date: closure.date, amount: money(closure.proceeds, instrument.currency), rate: rateText(next.rate), matures: next.maturityDate })
        : next.maturityAmount
          ? t("fixedincome.note.printedTermsWithAmount", { rate: rateText(next.rate), date: next.maturityDate, amount: money(next.maturityAmount, instrument.currency) })
          : t("fixedincome.note.printedTerms", { rate: rateText(next.rate), date: next.maturityDate }),
    ),
  });
  await rebuildAccrualPrices(db, updated);
  return true;
}

function printedOnto(current: FixedIncomeTerms, next: FixedIncomeTerms, reference: string | undefined): FixedIncomeTerms {
  let merged: FixedIncomeTerms = {
    ...current,
    kind: next.kind,
    principal: next.principal,
    rate: next.rate,
    startDate: next.startDate,
    maturityDate: next.maturityDate,
    payout: next.payout,
    compounding: next.compounding,
    ...(next.instalment !== undefined ? { instalment: next.instalment } : {}),
    ...(next.months !== undefined ? { months: next.months } : {}),
    ...(next.unit !== undefined ? { unit: next.unit } : {}),
    ...(reference ? { reference } : {}),
    ...(next.convention ? { convention: next.convention } : {}),
    ...(next.rounding ? { rounding: next.rounding } : {}),
    ...(next.termMonths !== undefined ? { termMonths: next.termMonths } : {}),
    ...(next.termDays !== undefined ? { termDays: next.termDays } : {}),
  };
  if (next.maturityAmount) merged.maturityAmount = next.maturityAmount;
  else delete merged.maturityAmount;
  // the bank printed when this deposit matures: it is believed over an assumed renewal
  delete merged.autoRenew;
  // what the bank printed is no longer an assumption
  merged = markAssumed(markAssumed(merged, "rate", false), "maturityDate", false);
  if (next.termMonths !== undefined || next.termDays !== undefined) merged = markAssumed(merged, "termMonths", false);
  return merged;
}

function sameTerms(a: FixedIncomeTerms, b: FixedIncomeTerms): boolean {
  const x = serialiseTerms(a);
  const y = serialiseTerms(b);
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
  for (const k of keys) if (x[k] !== y[k]) return false;
  return true;
}

async function ownTransactions(db: Db, instrumentId: string): Promise<Transaction[]> {
  return (await repo.listTransactions(db, { instrumentId }, { limit: 100_000, offset: 0 })).rows;
}

/** A closed deposit's closing date and what the bank paid out of it. */
export interface Closure {
  date: IsoDate;
  /** Everything paid out: principal and interest credits. */
  proceeds: Dec;
  /**
   * What the whole deposit (its terms' principal) was paid on the closing date: the proceeds, unless a part was
   * withdrawn earlier, when the closing payment for the units left is scaled to the whole principal, the
   * rate those units earned. The evidence a closed deposit's rate is settled on and its series ends at.
   */
  paid: Dec;
}

/** The deposit's closure from its own ledger rows (a MATURITY row closes it); null while it is open. */
export function closureOf(own: readonly Transaction[]): Closure | null {
  const maturities = own.filter((t) => t.type === "MATURITY");
  if (maturities.length === 0) return null;
  const date = maturities.reduce((m, t) => (t.tradeDate > m ? t.tradeDate : m), maturities[0]!.tradeDate);
  const credits = own.filter((t) => t.type === "MATURITY" || t.type === "SELL" || t.type === "INTEREST");
  const proceeds = credits.reduce((s, t) => s.plus(t.amount), ZERO);
  // parts withdrawn before the closing day: SELLs of rupee units
  const parts = own.filter((t) => t.type === "SELL" && t.tradeDate < date && t.quantity && t.quantity.gt(0));
  if (parts.length === 0) return { date, proceeds, paid: proceeds };
  const bought = own.filter((t) => t.type === "BUY" && t.quantity).reduce((s, t) => s.plus(t.quantity!), ZERO);
  const left = bought.minus(parts.reduce((s, t) => s.plus(t.quantity!), ZERO));
  if (left.lte(0)) return { date, proceeds, paid: proceeds };
  // what was paid on the closing day for the units left (a payout before it is that period's, not the closure's)
  const closing = credits.filter((t) => t.tradeDate === date).reduce((s, t) => s.plus(t.amount), ZERO);
  return { date, proceeds, paid: closing.times(bought).div(left) };
}

/**
 * The terms reproduce the bank's own figures: the printed maturity amount, or, once closed, what the
 * bank paid on the closing date (to the rupee). A series built from such terms needs no anchoring.
 */
export function reproducesEvidence(t: FixedIncomeTerms, closure: Closure | null): boolean {
  if (closure) return t.maturityDate === closure.date && depositValueOn(t, closure.date).minus(closure.paid).abs().lt("0.5");
  const gap = maturityGap(t);
  return gap !== null && gap.isZero();
}

export async function createFixedIncomeHolding(db: Db, input: NewFixedIncomeHolding): Promise<BookedHolding> {
  const t = input.terms;
  const currency = input.currency ?? "INR";
  // an RD is an FD-kind instrument whose terms say "rd"
  const kind: InstrumentKind = input.instrumentKind ?? (t.kind === "rd" ? "fd" : t.kind);
  const quantity = t.kind === "fd" ? ONE : (input.units ?? ONE);
  const instrument = await repo.createInstrument(db, {
    kind,
    name: input.name,
    symbol: fixedIncomeSymbol(t, input.isin),
    isin: input.isin?.trim() ? input.isin.trim().toUpperCase() : null,
    exchange: null,
    currency,
    assetClass: "debt",
    subClass: t.kind === "fd" ? "FD" : t.kind === "rd" ? "RD" : kind === "sdi" ? "SDIs" : "Bonds",
    geography: "india",
    liquidity: t.kind === "fd" || t.kind === "rd" ? "locked" : "illiquid",
    identifiers: serialiseTerms(t),
    priceSource: "accrual",
    // valued from its accrual series; a valuation typed by hand wins while it is newer than the series' latest day
    manualValued: true,
    notes: input.notes ?? null,
  });
  const tradeDate = input.tradeDate ?? t.startDate;
  // an RD added by hand: one row of rupee units per instalment paid by the day it was added, never the whole schedule at once
  const rows =
    t.kind === "rd"
      ? rdInstalmentsToBook(t, input.asOf ?? todayIso()).map((x) => ({ tradeDate: x.date, quantity: x.amount, price: ONE, amount: x.amount, narration: `RD ${input.name}: instalment ${x.n} of ${t.months ?? "?"}` }))
      : [{ tradeDate, quantity, price: t.principal.div(quantity), amount: t.principal, narration: `${t.kind === "fd" ? "FD" : "Bond"} ${input.name}${t.issuer ? ` (${t.issuer})` : ""}` }];
  let transaction: Transaction | null = null;
  for (const r of rows) {
    const written = await repo.createTransaction(db, {
      accountId: input.accountId,
      instrumentId: instrument.id,
      type: input.booking === "buy" ? "BUY" : "OPENING_BALANCE",
      tradeDate: r.tradeDate,
      quantity: r.quantity,
      price: r.price,
      amount: r.amount,
      fees: ZERO,
      taxes: ZERO,
      currency,
      narration: r.narration,
      notes: null,
    });
    transaction ??= written;
  }
  const priceRows = await rebuildAccrualPrices(db, instrument);
  return { instrument, transaction: transaction!, priceRows };
}

/** Replace terms (and optionally name/ISIN) and rewrite the accrual series. */
export async function updateFixedIncomeHolding(
  db: Db,
  instrumentId: string,
  patch: { name?: string; isin?: string | null; terms: FixedIncomeTerms; notes?: string | null },
): Promise<{ instrument: Instrument; priceRows: number }> {
  const existing = await repo.getInstrument(db, instrumentId);
  if (!existing) throw new Error(t("fixedincome.error.instrumentGone"));
  let terms = patch.terms;
  const before = termsOf(existing);
  // a closed deposit's rate is the one that pays what the bank paid: a new convention (and the same
  // rate) means solving it again on that convention, so the series still ends at the proceeds
  if (before && terms.rate.eq(before.rate) && (conventionOf(terms) !== conventionOf(before) || terms.rounding !== before.rounding)) {
    const closure = closureOf(await ownTransactions(db, instrumentId));
    if (closure && terms.kind !== "bond") {
      const settled = settleRate({ ...terms, maturityDate: closure.date }, closure.paid);
      if (settled) terms = { ...settled, maturityAmount: closure.paid };
    }
  }
  // terms the user saved are theirs: no longer re-read from the evidence
  const { [EVIDENCE_KEY]: _derived, [EVIDENCE_SEEN_KEY]: _seen, ...kept } = existing.identifiers;
  const instrument = await repo.updateInstrument(db, instrumentId, {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.isin !== undefined ? { isin: patch.isin?.trim() ? patch.isin.trim().toUpperCase() : null } : {}),
    ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
    identifiers: withTerms(kept, terms),
  });
  const priceRows = await rebuildAccrualPrices(db, instrument);
  return { instrument, priceRows };
}

/**
 * Write the daily accrual series from start to maturity. Returns the number of rows written (0 when
 * terms are incomplete). The series is the terms' model, except:
 *  - an auto-renewing deposit whose term has run out rolls into its next term by its kept term length;
 *  - a payout deposit with interest credits in the ledger accrues toward each actual credit, at the rate
 *    that credit implies, and is back at its principal on the day it lands;
 *  - a cumulative deposit whose terms do not reproduce the bank's own figure (printed maturity amount, or
 *    what it paid at closure) is steered through the printed balances that state an accrued value.
 */
export async function rebuildAccrualPrices(db: Db, instrument: Instrument, asOf: IsoDate = todayIso()): Promise<number> {
  let t = termsOf(instrument);
  if (!t) return 0;
  // an auto-renewing deposit whose term has run out is in its next term; the rolled maturity and the
  // term it rolled by are written back, so the next roll uses the same term (not the rolled span)
  if (t.autoRenew && t.maturityDate <= asOf) {
    const term = depositTerm(t);
    t = markAssumed({ ...t, maturityDate: rolledMaturity(t, asOf), termMonths: term.months, ...(term.days > 0 ? { termDays: term.days } : {}) }, "termMonths", term.assumed);
    if (term.days === 0) delete t.termDays;
    // the bank's figure was for the term that ended: it is not the new term's maturity amount (nor evidence to steer by)
    delete t.maturityAmount;
    instrument = await repo.updateInstrument(db, instrument.id, { identifiers: withTerms(instrument.identifiers, t) });
  }
  const terms = t;
  const own = await ownTransactions(db, instrument.id);
  let rows = accrualPriceSeriesFor(terms, instrument.id, instrument.currency, terms.startDate, terms.maturityDate);
  const payout = !(terms.payout === "cumulative" || terms.payout === "at_maturity");
  const coupons = terms.kind === "bond" ? couponCreditsPerUnit(instrument.id, own).filter((c) => c.date > terms.startDate && c.date <= terms.maturityDate) : [];
  // the first day a bond's printed value (a market figure) takes over from the model, if one does
  let firstPrinted: IsoDate | null = null;
  if (coupons.length > 0) {
    // a bond valued from the coupons it actually paid, like a payout deposit
    rows = observedCouponSeries(terms, rows, coupons);
  } else if (terms.kind === "fd" && payout) {
    const credits = own.filter((x) => x.type === "INTEREST" && x.tradeDate > terms.startDate && x.tradeDate <= terms.maturityDate).map((x) => ({ date: x.tradeDate, amount: x.amount }));
    // a closing credit of principal and the last period's interest together: what it pays over the principal booked is that day's interest
    const closure = closureOf(own);
    if (closure && closure.date > terms.startDate && closure.date <= terms.maturityDate) {
      const principalBack = own.filter((x) => x.type === "MATURITY" || x.type === "SELL").reduce((s, x) => s.plus(x.amount), ZERO);
      const booked = own.filter((x) => x.type === "BUY" || x.type === "OPENING_BALANCE").reduce((s, x) => s.plus(x.amount), ZERO);
      const parted = own.some((x) => x.type === "SELL" && x.tradeDate < closure.date && x.quantity);
      if (parted) {
        // withdrawn in parts: the closing day is what the bank paid for the units left, as the whole deposit
        const onClose = credits.filter((c) => c.date === closure.date).reduce((s, c) => s.plus(c.amount), ZERO);
        const extra = closure.paid.minus(terms.principal).minus(onClose);
        if (!extra.isZero()) credits.push({ date: closure.date, amount: extra });
      } else if (principalBack.gt(booked)) credits.push({ date: closure.date, amount: principalBack.minus(booked) });
    }
    rows = observedPayoutSeries(terms, rows, credits);
  } else if (!payout && !reproducesEvidence(terms, closureOf(own))) {
    const printed = (await repo.allCheckpoints(db)).filter((c) => c.kind === "holding" && c.instrumentId === instrument.id && c.value !== null && c.value.gt(0) && c.date >= terms.startDate && c.date <= terms.maturityDate);
    // the units the ledger actually holds on each printed date (an RD: the instalments really paid), so the printed value lands on the right per-unit price
    const anchors = printed.map((c) => {
      const pos = buildPositionBook(own, c.date).positions().find((p) => p.instrumentId === instrument.id);
      return { date: c.date, value: c.value!, ...(pos && pos.quantity.gt(0) ? { units: pos.quantity } : {}) };
    });
    // a bond's printed value is a market figure, taken as is, unless it is only the bond's face value (no figure of the
    // market's at all); a deposit's may be a balance that only steps at its credit dates
    const market = terms.kind === "bond" ? anchors.filter((a, i) => !printsFaceValue(terms, a.value, [printed[i]!.quantity, a.units])) : anchors;
    rows = anchorAccrualSeries(terms, rows, terms.kind === "bond" ? market : accruedAnchors(terms, anchors));
    if (terms.kind === "bond") firstPrinted = market.reduce<IsoDate | null>((m, a) => (m === null || a.date < m ? a.date : m), null);
  }
  if (terms.kind === "bond") {
    // units bought above or below the series' figure are worth what was paid, growing at the yield it bought,
    // up to the first value a statement printed, which is taken as is from its day on
    const yielded = atPurchaseYield(terms, rows, own, coupons, priceDecimals(terms));
    const before = rows;
    rows = firstPrinted === null ? yielded : yielded.map((r, i) => (r.date < firstPrinted! ? r : before[i]!));
  }
  rows = [...beforeTheTerm(terms, instrument, own, rows, terms.kind === "fd" ? await repo.allCheckpoints(db) : []), ...rows];
  // a price the user typed for a day stands: the series leaves that day alone
  const typed = new Set((await repo.pricesFor(db, instrument.id)).filter((p) => p.source === MANUAL_SOURCE).map((p) => p.date));
  if (typed.size > 0) rows = rows.filter((r) => !typed.has(r.date));
  // the old series goes first: terms that shortened the maturity must not leave stale prices past it
  await repo.deletePricesBySource(db, instrument.id, "accrual");
  if (rows.length > 0) await repo.upsertPrices(db, rows);
  return rows.length;
}

/**
 * Whether a value a statement prints for a bond is only its face value. A depository values a debenture that has no
 * market price (unlisted, or not traded) at its face: the face value times the units, to the paisa, whatever was paid for it
 * and whatever interest it has earned since. That is no figure of the market's, and the bond is not valued by it. `units` are
 * the counts the print may have multiplied: the statement's own, and the ledger's that day (a bond that repaid part of its
 * principal is counted whole by the depository at a smaller face, and by the ledger as fewer units at the face it was issued
 * at: the same figure). The face is the terms' own, or, where the terms state none, what they repay a unit at maturity
 * (the principal), which is the face the series itself is built on. A bond that really trades at exactly its face is read the
 * same way and loses nothing by it: it carries on at the yield it was bought at.
 */
export function printsFaceValue(t: Pick<FixedIncomeTerms, "kind" | "faceValue" | "principal">, value: Dec, units: readonly (Dec | null | undefined)[]): boolean {
  if (t.kind !== "bond") return false;
  const face = t.faceValue ?? t.principal;
  return units.some((u) => u !== null && u !== undefined && u.gt(0) && value.eq(face.times(u)));
}

/**
 * After rows of an account are written: the series of every bond with terms the account has rows of is written again, since a
 * bond's value rests on what its units cost and a purchase or sale changes that. Returns how many were written.
 */
export async function rebuildBondsOf(db: Db, accountId: string): Promise<number> {
  const ids = new Set((await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0 })).rows.map((t) => t.instrumentId).filter((id): id is string => id !== null));
  let n = 0;
  for (const i of await repo.listInstruments(db)) {
    if ((i.kind !== "bond" && i.kind !== "sdi") || !ids.has(i.id) || !termsOf(i)) continue;
    await rebuildAccrualPrices(db, i);
    n++;
  }
  return n;
}

/**
 * The days before the term the terms describe. A deposit that has renewed is often known only by its current term:
 * the bank shows the principal and dates of this term, and the ledger holds the one row that opened it years earlier. Its
 * value on those earlier days is not what was paid in (that would put every year's interest into the day the term starts):
 * it lies on the path from what was paid in to the term's principal, taken at the one rate that joins the two. Only when
 * that is all there is to go by: one row opening it before the term, nothing else booked to it before the term, and a
 * principal no less than what was paid in. Anything else (an instalment, a part withdrawal, interest paid out, a principal
 * that fell) has a history this cannot tell, and stays as it was.
 */
function beforeTheTerm(terms: FixedIncomeTerms, instrument: Instrument, own: readonly Transaction[], rows: readonly Price[], checkpoints: readonly Checkpoint[]): Price[] {
  if (terms.kind !== "fd") return [];
  const first = rows[0];
  if (!first || first.date !== terms.startDate) return [];
  const before = own.filter((x) => x.tradeDate < terms.startDate);
  const [opened] = before;
  if (before.length !== 1 || !opened || (opened.type !== "BUY" && opened.type !== "OPENING_BALANCE")) return [];
  if (!opened.quantity || !opened.quantity.gt(0) || !opened.amount.gt(0)) return [];
  const units = opened.quantity;
  const paid = opened.amount.div(units);
  if (first.price.lt(paid)) return [];
  if (daysBetween(opened.tradeDate, terms.startDate) <= 0) return [];
  // the values the bank printed for the deposit between the opening and the term: the path passes
  // through each, a unit's share of it (the units the one opening row holds). A day with two printed values that disagree
  // tells nothing for certain and is no point of the path; the rule reads the set of prints, not their order.
  const byDay = new Map<IsoDate, Dec[]>();
  for (const c of checkpoints) {
    if (c.kind !== "holding" || c.instrumentId !== instrument.id || !c.value || !c.value.gt(0)) continue;
    if (c.date <= opened.tradeDate || c.date >= terms.startDate) continue;
    byDay.set(c.date, [...(byDay.get(c.date) ?? []), c.value]);
  }
  const printed = [...byDay.entries()]
    .filter(([, vs]) => vs.every((v) => v.eq(vs[0]!)))
    .map(([date, vs]) => ({ date, price: vs[0]!.div(units) }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const points = [{ date: opened.tradeDate, price: paid }, ...printed, { date: terms.startDate, price: first.price }];
  const places = priceDecimals(terms);
  const out: Price[] = [];
  // between two points, the one rate that joins them (value on day k of n = from × (to ÷ from)^(k/n)); a day's factor is
  // taken once a stretch and multiplied along, not raised to a power each day (forty digits: the drift is far below a paisa)
  for (let s = 0; s + 1 < points.length; s++) {
    const from = points[s]!;
    const to = points[s + 1]!;
    const n = daysBetween(from.date, to.date);
    const step = to.price.div(from.price).pow(ONE.div(n));
    let value = from.price;
    for (let k = 0; k < n; k++) {
      out.push({ instrumentId: instrument.id, date: addDays(from.date, k), price: value.toDecimalPlaces(places), currency: instrument.currency, source: "accrual" });
      value = value.times(step);
    }
  }
  return out;
}

/**
 * A payout deposit valued from the interest it was actually paid: between two credits (or the
 * start and the first) its value climbs from the principal to principal + the next credit, linearly in
 * days, i.e. at the rate that credit implies; on a credit's own day it is back at the principal (the
 * interest is cash in the bank that day), except on the closing day, when it is what the bank paid
 * (principal + that day's interest). After the last credit the modelled rate runs from that credit on.
 */
export function observedPayoutSeries(t: FixedIncomeTerms, rows: Price[], credits: readonly { date: IsoDate; amount: Dec }[]): Price[] {
  if (credits.length === 0) return rows;
  const byDate = new Map<IsoDate, Dec>();
  for (const c of credits) byDate.set(c.date, (byDate.get(c.date) ?? ZERO).plus(c.amount));
  const dates = [...byDate.keys()].sort();
  const p = t.principal;
  const places = priceDecimals(t);
  const toUnit = (v: Dec) => (t.unit === "rupee" ? v.div(p) : v).toDecimalPlaces(places);
  const lastCredit = dates[dates.length - 1]!;
  const r = t.rate.div(100);
  const months = monthsPerPeriod(t.payout as Exclude<FixedIncomeTerms["payout"], "cumulative" | "at_maturity">);
  // rows are in date order: walk the credits alongside them
  let i = 0;
  return rows.map((row) => {
    const d = row.date;
    while (i < dates.length && dates[i]! < d) i++;
    const onDay = byDate.get(d);
    if (onDay) return { ...row, price: toUnit(d >= t.maturityDate ? p.plus(onDay) : p) };
    const next = dates[i];
    if (next) {
      const prev = i > 0 ? dates[i - 1]! : t.startDate;
      const accrued = byDate.get(next)!.times(daysBetween(prev, d)).div(daysBetween(prev, next));
      return { ...row, price: toUnit(p.plus(accrued)) };
    }
    // past the last credit: the contract rate from that credit on, reset every payout period
    const resets = periodEnds(lastCredit, d, months);
    const from = resets[resets.length - 1] ?? lastCredit;
    return { ...row, price: toUnit(from === d && d < t.maturityDate ? p : p.times(ONE.plus(r.times(yearFractionBy(conventionOf(t), from, d))))) };
  });
}

/**
 * Which printed balances state the deposit's accrued value. A bank that credits interest only on
 * certain dates (Axis: calendar quarter-ends) prints the same interest every month-end in between: that
 * figure is the accrued value on the date it changed, and stale after. When the printed interest (the
 * balance less the principal paid in) repeats across consecutive prints, only the prints where it changes
 * are anchors, each compared with the model on its own date (the credit date); the first print counts
 * only when it follows the start within a month. A single print, or one that changes every time, is
 * taken as accrued as printed.
 */
export function accruedAnchors<A extends { date: IsoDate; value: Dec; units?: Dec }>(t: FixedIncomeTerms, printed: readonly A[]): A[] {
  const sorted = [...printed].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (sorted.length < 2) return sorted;
  const interest = sorted.map((a) => a.value.minus(paidIn(t, a)));
  const steps = interest.some((x, i) => i > 0 && x.eq(interest[i - 1]!));
  if (!steps) return sorted;
  return sorted.filter((a, i) => {
    const before = i > 0 ? interest[i - 1]! : daysBetween(t.startDate, a.date) <= 31 ? ZERO : null;
    return before !== null && !interest[i]!.eq(before);
  });
}

/** Principal in the deposit on a printed date: the ledger's rupee units, else the schedule's instalments, else the principal. */
function paidIn(t: FixedIncomeTerms, a: { date: IsoDate; units?: Dec }): Dec {
  if (t.unit === "rupee" || t.kind === "rd") {
    if (a.units) return a.units;
    if (t.kind === "rd") return (t.instalment ?? ZERO).times(rdInstalmentDates(t).filter((d) => d <= a.date).length);
  }
  return t.principal;
}

/**
 * The date whose accrued value a printed balance states: its last credit date when the deposit's prints
 * only step at credits, else the print's own date. Reconcile compares the engine on this date.
 */
export function accruedAsOf<A extends { date: IsoDate; value: Dec; units?: Dec }>(t: FixedIncomeTerms, printed: readonly A[], date: IsoDate): IsoDate {
  const upTo = printed.filter((a) => a.date <= date);
  const anchors = accruedAnchors(t, upTo);
  if (anchors.length === upTo.length) return date;
  return anchors.filter((a) => a.date <= date).map((a) => a.date).sort().pop() ?? t.startDate;
}

/**
 * How Reconcile should read a deposit's printed holding value. `date`: the day whose accrued value the
 * print states (its last credit date when the bank's prints only step at credits, else its own date); compare
 * the engine on that day plus `paidIn`, the principal paid into the deposit after it up to the print (an RD's
 * later instalments, which the print includes). `verified`: the terms already reproduce the bank's contractual
 * figure (printed maturity amount, or what it paid at closure), so a month-end book balance, which the bank
 * credits on its own calendar (Axis: calendar quarter-ends), is information rather than a check.
 */
export function printedValueBasis(instrument: Pick<Instrument, "id" | "kind" | "identifiers">, checkpoints: readonly Checkpoint[], own: readonly Transaction[], date: IsoDate): { date: IsoDate; paidIn: Dec; verified: boolean } {
  const t = termsOf(instrument);
  if (!t || t.kind === "bond" || !(t.payout === "cumulative" || t.payout === "at_maturity")) return { date, paidIn: ZERO, verified: false };
  const printed = checkpoints
    .filter((c) => c.kind === "holding" && c.instrumentId === instrument.id && c.value !== null && c.value.gt(0) && c.date >= t.startDate && c.date <= date)
    .map((c) => {
      const pos = buildPositionBook(own, c.date).positions().find((p) => p.instrumentId === instrument.id);
      return { date: c.date, value: c.value!, ...(pos && pos.quantity.gt(0) ? { units: pos.quantity } : {}) };
    });
  const basis = accruedAsOf(t, printed, date);
  const paidIn = t.unit === "rupee" || t.kind === "rd" ? own.filter((x) => x.type === "BUY" && x.tradeDate > basis && x.tradeDate <= date).reduce((s, x) => s.plus(x.quantity ?? x.amount), ZERO) : ZERO;
  return { date: basis, paidIn, verified: reproducesEvidence(t, closureOf(own)) };
}

/** A check of a deposit against the bank's own figures, for the Deposits panel and Reconcile. */
export interface DepositCheck {
  instrumentId: string;
  name: string;
  kind: "rd_instalments_missing" | "maturity_amount_differs";
  message: string;
  expected: Dec;
  actual: Dec;
}

/**
 * An RD's ledger must hold every instalment its terms schedule (instalment × instalments due by its
 * closing date, or by ten days ago while it runs), and a printed maturity amount must be what the
 * terms give. Each miss is a check line saying what to do.
 */
export function depositChecks(instrument: Pick<Instrument, "id" | "name" | "kind" | "identifiers"> & { currency?: string }, own: readonly Transaction[], asOf: IsoDate): DepositCheck[] {
  const t = termsOf(instrument);
  if (!t || t.kind === "bond") return [];
  const currency = instrument.currency ?? "INR";
  const out: DepositCheck[] = [];
  const gap = maturityGap(t);
  if (gap && !gap.isZero()) {
    out.push({
      instrumentId: instrument.id,
      name: instrument.name,
      kind: "maturity_amount_differs",
      message: maturityDiffers(t.maturityAmount!, gap, currency),
      expected: t.maturityAmount!,
      actual: t.maturityAmount!.plus(gap),
    });
  }
  if (t.kind === "rd" && t.instalment) {
    const closure = closureOf(own);
    const by = closure ? closure.date : minDate(addDays(asOf, -10), t.maturityDate);
    const due = rdInstalmentDates(t).filter((d) => d <= by).length;
    const expected = t.instalment.times(due);
    // an instalment is a purchase of rupee units, or, for an RD added by hand from another account, its opening balance
    const ledger = own.filter((x) => (x.type === "BUY" || (x.type === "OPENING_BALANCE" && x.instrumentId !== null)) && x.tradeDate <= by).reduce((s, x) => s.plus(x.quantity ?? x.amount), ZERO);
    if (!ledger.eq(expected) && due > 0) {
      const missing = expected.minus(ledger).div(t.instalment);
      out.push({
        instrumentId: instrument.id,
        name: instrument.name,
        kind: "rd_instalments_missing",
        message: missing.gt(0) ? instalmentsMissing(due, ledger, expected, t.instalment, missing, currency) : instalmentsOver(due, ledger, expected, t.instalment, currency),
        expected,
        actual: ledger,
      });
    }
  }
  return out;
}

/** Every deposit's checks, for Reconcile / data health and the Deposits panel. */
export async function allDepositChecks(db: Db, asOf: IsoDate = todayIso()): Promise<DepositCheck[]> {
  const txns = await repo.allTransactions(db);
  const out: DepositCheck[] = [];
  for (const i of await repo.listInstruments(db)) {
    if (i.kind !== "fd") continue;
    out.push(...depositChecks(i, txns.filter((x) => x.instrumentId === i.id), asOf));
  }
  return out;
}

/**
 * The bank's printed month-end values (holding checkpoints) are the truth for a deposit's value:
 * from each such date on, the modelled series is scaled so it passes through the printed figure
 * and keeps accruing at the contract rate from there. Dates before the first anchor keep the
 * model. Unit prices are scaled, so the whole deposit (units × price) hits the printed value.
 */
export function anchorAccrualSeries(t: FixedIncomeTerms, rows: Price[], anchors: readonly { date: IsoDate; value: Dec; units?: Dec }[]): Price[] {
  // a payout deposit prints its principal as the balance; scaling by that would value it below principal after each payout
  if (anchors.length === 0 || !(t.payout === "cumulative" || t.payout === "at_maturity")) return rows;
  const sorted = [...anchors].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const scales: { from: IsoDate; factor: Dec }[] = [];
  for (const a of sorted) {
    // with the ledger's units known, aim the per-unit price at value ÷ units; else at the modelled whole-deposit value
    const modelUnit = unitValueOn(t, a.date);
    const model = a.units ? modelUnit.times(a.units) : depositValueOn(t, a.date);
    if (model.lte(0) || modelUnit.lte(0)) continue;
    scales.push({ from: a.date, factor: a.value.div(model) });
  }
  if (scales.length === 0) return rows;
  return rows.map((r) => {
    let factor: Dec | null = null;
    for (const s of scales) if (s.from <= r.date) factor = s.factor;
    return factor === null ? r : { ...r, price: r.price.times(factor).toDecimalPlaces(priceDecimals(t)) };
  });
}

/**
 * What the engine values a fixed-income holding at on a date: the latest stored price (the anchored
 * accrual series) times the units, else the latest valuation, else the bare model. The Fixed
 * income page shows this, so it agrees with net worth and the Accounts page.
 */
export async function holdingValueOn(db: Db, instrument: Instrument, quantity: Dec, asOf: IsoDate): Promise<Dec | null> {
  const prices = (await repo.pricesFor(db, instrument.id)).filter((p) => p.date <= asOf).sort((a, b) => b.date.localeCompare(a.date));
  const v = (await repo.allValuations(db)).filter((x) => x.instrumentId === instrument.id && x.date <= asOf).sort((a, b) => b.date.localeCompare(a.date))[0];
  // the newer of the two, a valuation on a tie, as the engine picks
  if (prices[0] && (!v || prices[0].date > v.date)) return prices[0].price.times(quantity);
  if (v) return v.value;
  const t = termsOf(instrument);
  return t ? unitValueOn(t, asOf).times(quantity) : null;
}
