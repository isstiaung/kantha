// A payout deposit's interest, found in the bank.
//
// A deposit that pays its interest out (monthly, quarterly…) and is held outside a bank account (an FD platform, an NBFC) pays
// into the holder's bank. The bank's statement shows the credit and nothing that says which deposit it is for: the narration
// carries the issuer's bank code and often only the holder's own name. What says it is the deposit's interest is the terms:
// the same sender credits, once a period while the deposit runs, what the terms say a period pays.
//
// A credit is a period's interest when it is within 5% of what the terms give: principal × rate ÷ periods a year, or, for a
// monthly payout, the quarter's interest discounted to the month (principal × ((1 + rate ÷ 4)^(1/3) − 1), as Indian banks pay
// monthly interest). It is booked exactly as it arrived: no tax is read into a smaller credit (a credit nine tenths
// of the interest is not taken to be the interest less tax). The credits of one sender (the bank
// account, the words of the narration and its bank code, references and month names left out) that fit, no two nearer than a
// period less ten days, are the deposit's on their own only when the narration names the issuer or the platform. Credits from
// a sender that names neither, at least three of them, are a suggestion on To settle ("these credits look like the interest
// of …"): the user confirms the sender (its credits are typed, now and whenever it pays again) or rejects it (never suggested
// for that deposit again); both are recorded decisions a replay applies again (payoutVerdicts.ts). A sender whose credits the
// user typed as the deposit's interest by hand, or a report's line was matched to, is one they confirmed. Of two senders that
// could be the deposit's, the one that names the issuer or the platform wins, whatever the other's count; of two that both
// name it, the one with more credits, then the one that started paying first. A sender the deposit has (named, confirmed, or
// typed by hand) is trusted: its credit on the deposit's payout schedule (within ten days of a day it was paid on, moved by whole
// periods, one a period, below the principal) is that period's interest at whatever arrived, as when tax starts being deducted
// at source and 903 becomes 813; the 5% band only decides whether an unconfirmed sender is suggested. One smaller credit from the deposit's sender
// before the first, between half and double the interest of the days since the deposit started, is the first broken period's.
// The deposit's interest already booked otherwise (a credit the user typed as its interest, a report's line matched) is a
// period it has: no credit nearer to it than a period less ten days is taken.
//
// Of two credits of one sender on one day, the one nearer the terms' figure is taken. Each credit goes to one deposit, so two
// deposits of the same terms paid on the same day each get one credit a period; which of two equal credits is which deposit's
// follows the order the bank printed them: the figures are the same either way.
//
// The bank row becomes INTEREST of the deposit (as a dividend's credit becomes DIVIDEND of its share): the money stays in
// the bank exactly as printed, the income counts in the deposit's return, and the deposit is valued from what it actually
// paid. Everything is worked out again at each run from the rows as they are: a row this rule typed that no longer
// follows (the deposit deleted, its terms corrected, its sender not confirmed) is what the bank printed again; one an earlier
// version booked at a figure with a tax worked back is booked again at what arrived. A row the user has since changed by hand
// is left as they made it, except that its cash is kept at what the bank printed. A credit the bank's own type rule had read
// as interest (a preset's "FD INT") is read too, and goes back to that when released. A credit that a transfer between the
// user's own accounts would claim is left to the Transfers page, whichever statement came first.
//
// A bond's coupons, the same way. A bond held on a platform, or in a demat no report has yet listed coupons for, pays
// its coupons to the bank under its issuer's name. A credit is the bond's coupon when it lands within four days of one of the
// bond's coupon dates (counted back from its maturity by its coupon frequency, as bonds are scheduled) and it is between half
// and one and a quarter times the coupon the terms give on the units then held: the rate on record may be the yield the
// platform quoted, tax may have been deducted, a month may be short; a principal instalment or a one-rupee test credit is far
// outside. It is typed on its own when its narration names the issuer or the platform (the distinctive words of the bond's or
// the issuer's name, the words the coupons a report attributed to it share, or the platform's name), or the user
// confirmed its sender; credits of a sender that names neither, on at least three coupon dates, are a suggestion on To settle
// as a deposit's are. Of all the credits and coupon dates that could go together, the nearest date goes first, then the
// nearest amount; a coupon date takes one credit, and a date the bond already has a coupon for (a report's line, a
// redemption's coupon) takes none. The coupon is booked as received (no tax is worked back: the gross is not known). A
// reported line that later names the same credit takes it over, with its gross and its tax.

import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Account, type Instrument, type Transaction } from "@/core/db/schema";
import { FxIndex } from "@/core/engine/market";
import { D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { resizeAdjustments } from "@/core/importers/opening";
import { suggestTransfers } from "@/core/transfers";
import { AUTO_CONFIRM_SCORE, DEFAULT_FX_TOLERANCE_PCT, DEFAULT_MAX_DAYS, isOutflowLeg, matchAmount, narrationNamesAccount, narrationNamesInstitution } from "@/core/transfers/match";
import { buildPositionBook } from "@/core/engine/positions";
import { expectedCoupon, nameWords, narrationNames, partyWords } from "@/core/holdings/redemptions";
import { addMonths, monthsPerPeriod, periodsPerYear } from "./accrual";
import { carriesPayoutMark, isPayoutRow, PAYOUT_MARK, PAYOUT_PRINTED, PAYOUT_PRIOR_TYPE, printedTypeOf } from "./paidToBank";
import { loadPayoutVerdicts, verdictIndex, type PayoutVerdictRow } from "./payoutVerdicts";
import { rebuildAccrualPrices } from "./book";
import { lastMaturity } from "./life";
import { termsOf, type FixedIncomeTerms } from "./terms";
import { t } from "@/strings";
import { money } from "@/strings/format";

export { PAYOUT_MARK } from "./paidToBank";
/** How far a credit may be from what the terms give: the issuer's rounding and its small adjustments. */
const FIT = D("0.05");
/** Days a credit may come after the deposit ends, and how much nearer than a period two credits of one deposit may be. */
const GRACE_DAYS = 10;
/** Credits (coupon dates, for a bond) from one sender that fit before they are suggested, when nothing names the issuer. */
export const MIN_SERIES = 3;
/** Days a bond's coupon may land from its coupon date (a weekend, a holiday, a payer a few days early). */
const COUPON_DAYS = 4;
/** A coupon credit against the coupon the terms give: the rate on record may be a yield, tax may be deducted, a month short. */
const COUPON_LOW = D("0.5");
const COUPON_HIGH = D("1.25");
/** A collection mandate (ACH, NACH): never a transfer between the user's own accounts (as for a dividend). */
const MANDATE_RE = /\bN?ACH\b/i;

type PayingTerms = FixedIncomeTerms & { payout: Exclude<FixedIncomeTerms["payout"], "cumulative" | "at_maturity"> };

function pays(t: FixedIncomeTerms | null): t is PayingTerms {
  return t !== null && t.kind === "fd" && t.payout !== "cumulative" && t.payout !== "at_maturity";
}

/** What one period pays by the terms: the plain share of a year's interest, and for a monthly payout the discounted one. */
export function expectedPayouts(t: PayingTerms): Dec[] {
  const r = t.rate.div(100);
  const simple = t.principal.times(r).div(periodsPerYear(t.payout));
  if (t.payout !== "monthly") return [simple];
  const discounted = t.principal.times(ONE.plus(r.div(4)).pow(ONE.div(3)).minus(ONE));
  return [simple, discounted];
}

const fits = (credit: Dec, expected: Dec) => credit.minus(expected).abs().lte(expected.times(FIT));

/** How a credit fits a period's interest: booked as `amount` (what arrived); `off` how far it is from the nearer figure, as a share. */
interface Fit {
  amount: Dec;
  off: Dec;
}

function fitOf(net: Dec, t: PayingTerms): Fit | null {
  let off: Dec | null = null;
  for (const e of expectedPayouts(t)) {
    if (!fits(net, e)) continue;
    const o = net.minus(e).abs().div(e);
    if (off === null || o.lt(off)) off = o;
  }
  return off === null ? null : { amount: net, off };
}

/** How a credit of `net` is booked as a period's interest (as it arrived, no tax), or null when it is not one. */
export function asPayout(net: Dec, t: PayingTerms): { amount: Dec; taxes: Dec } | null {
  const f = fitOf(net, t);
  return f && { amount: f.amount, taxes: ZERO };
}

/** A bank's branch code (IFSC): its first four letters say the bank. */
const BRANCH_CODE_RE = /^([A-Z]{4})0[A-Z0-9]{6}$/;
/** Month names a payer prints for the period it pays ("PAYOUT FOR FEB"): they change every time, as a reference does. */
const MONTH_WORDS = new Set(["JAN", "JANUARY", "FEB", "FEBRUARY", "MAR", "MARCH", "APR", "APRIL", "MAY", "JUN", "JUNE", "JUL", "JULY", "AUG", "AUGUST", "SEP", "SEPT", "SEPTEMBER", "OCT", "OCTOBER", "NOV", "NOVEMBER", "DEC", "DECEMBER"]);

/** Who sent a credit, as far as the narration says: its words and its bank code, without the references and month names that change each time. */
export function senderKey(t: Pick<Transaction, "accountId" | "narration">): string {
  const words = (t.narration ?? "")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .map((w) => w.match(BRANCH_CODE_RE)?.[1] ?? (/^[A-Z]+$/.test(w) && !MONTH_WORDS.has(w) ? w : ""))
    .filter(Boolean);
  return `${t.accountId}|${words.join(" ")}`;
}

/** A sender key's two parts: the bank account it paid into, and the narration's words. */
export function senderParts(sender: string): { accountId: string; words: string } {
  const at = sender.indexOf("|");
  return at < 0 ? { accountId: sender, words: "" } : { accountId: sender.slice(0, at), words: sender.slice(at + 1) };
}

const rawOf = (t: Transaction) => (t.raw as Record<string, unknown> | null) ?? {};
const printed = (t: Transaction) => `${t.tradeDate}|${t.narration ?? ""}|${t.sourceRowHash ?? ""}`;
const byPrinted = (a: Transaction, b: Transaction) => (printed(a) < printed(b) ? -1 : printed(a) > printed(b) ? 1 : a.id.localeCompare(b.id));
/** The cash a credit brought: a plain deposit its amount, an interest credit its amount less the tax on it. */
const cashOf = (t: Transaction) => (t.type === "DEPOSIT" ? t.amount : t.amount.minus(t.taxes));

/** `raw` without this rule's keys. */
function unmarked(t: Transaction): Record<string, unknown> {
  const { [PAYOUT_MARK]: _mark, [PAYOUT_PRINTED]: _printed, [PAYOUT_PRIOR_TYPE]: _prior, ...raw } = rawOf(t);
  return raw;
}

/** The credit as the bank printed it: what arrived, typed as it was before the rule typed it. */
function printedView(t: Transaction): Transaction {
  return { ...t, type: printedTypeOf(t), instrumentId: null, amount: t.amount.minus(t.taxes), taxes: ZERO, raw: unmarked(t) };
}

async function asPrinted(db: Db, t: Transaction): Promise<Transaction> {
  const v = printedView(t);
  return repo.updateTransaction(db, t.id, { type: v.type, instrumentId: null, amount: v.amount, taxes: ZERO, raw: v.raw });
}

/** Before a deposit is deleted: the bank credits typed as its interest are plain deposits again, so nothing of the bank's is held by it. */
export async function releaseDepositPayouts(db: Db, instrumentId: string): Promise<number> {
  const rows = (await repo.listTransactions(db, { instrumentId }, { limit: 1_000_000, offset: 0 })).rows.filter(isPayoutRow);
  for (const t of rows) await asPrinted(db, t);
  return rows.length;
}

/** The words two sets share; the second alone when there is no first yet. */
const both = (a: Set<string> | null, b: Set<string>): Set<string> => (a === null ? b : new Set([...a].filter((x) => b.has(x))));

interface Booked {
  instrumentId: string;
  amount: Dec;
  taxes: Dec;
}

/**
 * A row the rule typed that the user has since typed a plain deposit again keeps the tax an earlier version worked back, and a
 * plain deposit's cash is its whole amount: the bank would show more than it printed. Such a row is given what the bank printed,
 * when its figures are still the rule's (a figure the user changed is theirs). The account's cash changes with it, so a
 * statement gap's adjustment after the row, sized on the wrong cash, is sized again: the account reaches its statement's
 * balance. Returns whether any row was corrected.
 */
async function keepPrintedCash(db: Db, txns: Transaction[], banks: Set<string>): Promise<boolean> {
  const from = new Map<string, IsoDate>();
  for (const t of txns) {
    if (!banks.has(t.accountId) || !carriesPayoutMark(t) || isPayoutRow(t) || t.type !== "DEPOSIT" || !t.taxes.gt(0)) continue;
    const was = rawOf(t)[PAYOUT_PRINTED];
    const printedAmount = typeof was === "string" ? D(was) : t.amount.minus(t.taxes);
    if (!t.amount.minus(t.taxes).eq(printedAmount)) continue;
    await repo.updateTransaction(db, t.id, { amount: printedAmount, taxes: ZERO });
    const f = from.get(t.accountId);
    if (f === undefined || t.tradeDate < f) from.set(t.accountId, t.tradeDate);
  }
  for (const [accountId, date] of [...from].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) await resizeAdjustments(db, accountId, date);
  return from.size > 0;
}

/**
 * Credits a transfer between the user's own accounts would claim, left for the Transfers page: the pair the page
 * offers would be confirmed on its own, or the credit names the paying account (a collection mandate excepted). A row this rule
 * typed is no transfer leg to that page, so one with a debit of what it brought in another account within the transfer window
 * is given back as printed first (`write`; else only read so): the answer is then the same whichever statement came first.
 * Returns the claimed credits' ids and the rows given back (as they were before).
 */
async function transfersInWaiting(db: Db, txns: Transaction[], banks: Set<string>, linked: Set<string>, write: boolean): Promise<{ claimed: Set<string>; given: Map<string, Transaction> }> {
  const given = new Map<string, Transaction>();
  const typed = txns.filter((t) => banks.has(t.accountId) && isPayoutRow(t) && printedTypeOf(t) === "DEPOSIT" && !linked.has(t.id));
  if (typed.length > 0) {
    const outs = txns.filter((t) => isOutflowLeg(t) && !linked.has(t.id) && t.flowClass !== "internal");
    const fx = new FxIndex(await repo.allFxRates(db));
    for (const t of typed) {
      const view: Transaction = { ...t, type: "DEPOSIT", instrumentId: null, amount: cashOf(t), taxes: ZERO };
      if (outs.some((o) => o.accountId !== t.accountId && Math.abs(daysBetween(o.tradeDate, t.tradeDate)) <= DEFAULT_MAX_DAYS && matchAmount(o, view, fx, DEFAULT_FX_TOLERANCE_PCT) !== null)) given.set(t.id, t);
    }
    if (write) for (const t of given.values()) await asPrinted(db, t);
  }
  const claimed = new Set<string>();
  for (const s of await suggestTransfers(db)) {
    if (MANDATE_RE.test(s.to.narration ?? "")) continue;
    if (s.score >= AUTO_CONFIRM_SCORE || narrationNamesAccount(s.to.narration, s.fromAccount)) claimed.add(s.to.id);
  }
  return { claimed, given };
}

interface Picked {
  c: Transaction;
  fit: Fit;
}

/** Of two picks, the better: the nearer figure, then the bank's order. */
const better = (a: Picked, b: Picked) => (!a.fit.off.eq(b.fit.off) ? a.fit.off.lt(b.fit.off) : byPrinted(a.c, b.c) < 0);

/**
 * One sender's credits that are a deposit's, no two nearer than `minGap` days, alongside those it already has (`fixed`). Of a
 * day's credits that fit, the better is taken.
 */
function seriesOf(rows: readonly Transaction[], fitFor: (c: Transaction) => Fit | null, minGap: number, fixed: readonly Picked[] = []): Picked[] {
  const chosen = [...fixed];
  const far = (c: Transaction) => chosen.every((x) => Math.abs(daysBetween(x.c.tradeDate, c.tradeDate)) >= minGap);
  const held = new Set(fixed.map((x) => x.c.id));
  const open: Picked[] = [];
  for (const c of [...rows].sort(byPrinted)) {
    if (held.has(c.id)) continue;
    const fit = fitFor(c);
    if (fit) open.push({ c, fit });
  }
  for (const head of open) {
    if (!far(head.c)) continue;
    const day = open.filter((x) => x.c.tradeDate === head.c.tradeDate && far(x.c));
    chosen.push(day.reduce((b, x) => (better(x, b) ? x : b)));
  }
  return chosen.sort((a, b) => byPrinted(a.c, b.c));
}

interface PayingDeposit {
  instrument: Instrument;
  terms: PayingTerms;
  until: IsoDate;
  minGap: number;
  /** The senders whose credits it takes this run: those the user confirmed, and the one naming the issuer or the platform. */
  senders: Set<string>;
  /** The credits this run takes for it. */
  series: Picked[];
  /** Its interest already booked otherwise (typed by hand, a report's line): the periods it has, which take no other credit. */
  occupied: Picked[];
  /** Of those in a bank, how many each sender paid: a sender the user (or a report) said pays it. */
  byHand: Map<string, number>;
}

/** Credits from one sender that look like a holding's interest or coupons, for the user to confirm on To settle. */
export interface PayoutSuggestion {
  instrumentId: string;
  /** A deposit's interest, or a bond's coupons. */
  holding: "deposit" | "bond";
  /** `senderKey` of the credits. */
  sender: string;
  /** The bank account they arrived in. */
  accountId: string;
  /** In the bank's order. */
  credits: Transaction[];
  total: Dec;
  currency: string;
}

interface PlanInput {
  accounts: readonly Account[];
  instruments: readonly Instrument[];
  /** Every row, rows the run gives back read as printed. */
  txns: readonly Transaction[];
  /** Transfer legs and credits a reported line has. */
  linked: ReadonlySet<string>;
  /** Credits a transfer between own accounts would claim. */
  claimed: ReadonlySet<string>;
  verdicts: readonly PayoutVerdictRow[];
}

interface Plan {
  /** The credits read, in the bank's order. */
  credits: Transaction[];
  /** What each credit the rule types is booked as. */
  plan: Map<string, Booked>;
  suggestions: PayoutSuggestion[];
}

/** What the rule makes of the rows as they are: what it types, and what it can only suggest. Pure: nothing is written. */
function planPayouts(input: PlanInput): Plan {
  const { accounts, instruments, txns, linked, claimed } = input;
  const { accepted, rejected } = verdictIndex(input.verdicts);
  const banks = new Set(accounts.filter((a: Account) => a.type === "bank").map((a) => a.id));
  const own = new Map<string, Transaction[]>();
  for (const t of txns) if (t.instrumentId) own.set(t.instrumentId, [...(own.get(t.instrumentId) ?? []), t]);
  const mine = isPayoutRow;
  const credits = txns
    .filter(
      (t) =>
        banks.has(t.accountId) &&
        !linked.has(t.id) &&
        !claimed.has(t.id) &&
        t.flowClass !== "internal" &&
        cashOf(t).gt(0) &&
        (mine(t) || (t.instrumentId === null && (t.type === "DEPOSIT" || t.type === "INTEREST") && !carriesPayoutMark(t) && rawOf(t).mirrorOf === undefined)),
    )
    .sort(byPrinted);
  const senders = new Map(credits.map((c) => [c.id, senderKey(c)]));
  const senderOf = (c: Transaction) => senders.get(c.id) ?? senderKey(c);

  // payout deposits held outside a bank account (a bank's own deposit is read from its statement by its number), oldest first
  const deposits: PayingDeposit[] = [];
  for (const i of instruments) {
    const terms = termsOf(i);
    if (i.kind !== "fd" || !pays(terms)) continue;
    const held = (own.get(i.id) ?? []).filter((t) => !mine(t));
    const opened = held.filter((t) => t.type === "BUY" || t.type === "OPENING_BALANCE");
    if (opened.length === 0 || opened.some((t) => banks.has(t.accountId))) continue;
    // its interest is looked for up to the last row that paid principal back: a part withdrawn (SELL) ends it here too, which
    // `holdingLife` does not say (that deposit runs on)
    const ends = [lastMaturity(held), ...held.filter((t) => t.type === "SELL").map((t) => t.tradeDate)].filter((d) => d !== null).sort();
    const closed = ends.pop();
    const minGap = Math.round(30.4375 * monthsPerPeriod(terms.payout)) - GRACE_DAYS;
    // its interest the rule did not type (the user typed it, a report's line was matched to it): a period it has been paid for
    const paid = held.filter((t) => t.type === "INTEREST");
    const occupied = paid.map((c) => ({ c, fit: { amount: c.amount, off: ZERO } }));
    const byHand = new Map<string, number>();
    for (const t of paid) if (banks.has(t.accountId)) byHand.set(senderKey(t), (byHand.get(senderKey(t)) ?? 0) + 1);
    deposits.push({ instrument: i, terms, until: closed !== undefined && closed < terms.maturityDate ? closed : terms.maturityDate, minGap, senders: new Set(), series: [], occupied, byHand });
  }
  deposits.sort((a, b) => a.terms.startDate.localeCompare(b.terms.startDate) || a.instrument.name.localeCompare(b.instrument.name) || a.instrument.id.localeCompare(b.instrument.id));

  // a credit the user has since typed otherwise is theirs, and still one the sender paid: taking one out does not leave the
  // others too few to be suggested
  const takenBack = new Map<string, number>();
  for (const t of txns) {
    const of = rawOf(t)[PAYOUT_MARK];
    if (typeof of === "string" && banks.has(t.accountId) && !mine(t)) takenBack.set(`${of}|${senderKey(t)}`, (takenBack.get(`${of}|${senderKey(t)}`) ?? 0) + 1);
  }
  const plan = new Map<string, Booked>();
  const inLife = (d: PayingDeposit) => credits.filter((c) => !plan.has(c.id) && c.currency === d.instrument.currency && c.tradeDate > d.terms.startDate && daysBetween(d.until, c.tradeDate) <= GRACE_DAYS);
  const bySenderOf = (rows: Transaction[]): [string, Transaction[]][] => {
    const m = new Map<string, Transaction[]>();
    for (const c of rows) m.set(senderKey(c), [...(m.get(senderKey(c)) ?? []), c]);
    return [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  };
  const book = (d: PayingDeposit, key: string, picks: Picked[]) => {
    d.senders.add(key);
    d.series.push(...picks);
    for (const { c, fit } of picks) if (!plan.has(c.id)) plan.set(c.id, { instrumentId: d.instrument.id, amount: fit.amount, taxes: ZERO });
  };
  /** One sender's credits for the deposit, beside the periods it already has and those it takes this run: the new ones only. */
  const freshSeries = (d: PayingDeposit, rows: Transaction[]) => {
    const had = new Set([...d.occupied, ...d.series].map((x) => x.c.id));
    return seriesOf(rows, (c) => fitOf(cashOf(c), d.terms), d.minGap, [...d.occupied, ...d.series]).filter((x) => !had.has(x.c.id));
  };
  const namesHolder = (terms: FixedIncomeTerms, c: Transaction) => [terms.issuer, terms.platform].some((n) => n !== undefined && n.trim() !== "" && narrationNamesInstitution(c.narration, n));

  for (const d of deposits) {
    const id = d.instrument.id;
    const paying = bySenderOf(inLife(d)).filter(([key]) => !rejected(id, key));
    // the senders the user said pay it: confirmed on To settle, or whose credits they typed as its interest (or a report's line
    // was matched to)
    for (const [key, rows] of paying) {
      if (!accepted(id, key) && !d.byHand.has(key)) continue;
      const series = freshSeries(d, rows);
      // its sender whatever this run takes from it: its credits on the schedule are trusted below
      d.senders.add(key);
      if (series.length > 0) book(d, key, series);
    }
    // the sender whose narration names the issuer or the platform, whatever another's count; of several, the one with the
    // most credits, then the one that started paying first
    let best: { key: string; series: Picked[] } | null = null;
    for (const [key, rows] of paying) {
      if (d.senders.has(key)) continue;
      const series = freshSeries(d, rows);
      if (series.length === 0 || !series.some(({ c }) => namesHolder(d.terms, c))) continue;
      if (!best || series.length > best.series.length || (series.length === best.series.length && series[0]!.c.tradeDate < best.series[0]!.c.tradeDate)) best = { key, series };
    }
    if (best) book(d, best.key, best.series);
  }
  // a sender it has is trusted: its credit on the deposit's payout schedule is the period's
  // interest at whatever arrived (tax deducted at source from some month on, a short month paid by its days), never with a tax
  // worked back. On the schedule: within ten days of a day the deposit was paid on (a credit that fits the terms, or interest it
  // already has), moved by whole periods; a period it has is not paid twice; and below its principal, which is the money
  // coming back, not interest. Every deposit's credits that fit its terms are taken first, so one sender paying two deposits
  // gives each its own; of a period's credits, the one nearest the schedule, then nearest the terms' figure, is taken. Deposits
  // one sender pays on the same schedule day share that day's credits jointly: when the day brings as many credits
  // as deposits, they go by size, the smallest credit to the deposit whose terms' figure is smallest, whatever the order the
  // deposits are read in (a tax deducted from all of them keeps their order, though it moves each away from its terms).
  type Open = { c: Transaction; days: number; slot: IsoDate; off: Dec };
  const trusted: { d: PayingDeposit; expected: Dec; open: Open[] }[] = [];
  for (const d of deposits) {
    if (d.senders.size === 0) continue;
    const months = monthsPerPeriod(d.terms.payout);
    const period = 30.4375 * months;
    const anchors = [...d.series, ...d.occupied].map((x) => x.c.tradeDate);
    if (anchors.length === 0) continue;
    /** How far a date is from the deposit's schedule, and the schedule's day it is nearest (the earliest of equals). */
    const onSchedule = (date: IsoDate): { days: number; slot: IsoDate } => {
      let best = { days: Infinity, slot: date };
      for (const a of anchors) {
        const k0 = Math.round(daysBetween(a, date) / period);
        for (const k of [k0 - 1, k0, k0 + 1]) {
          const slot = addMonths(a, k * months);
          const days = Math.abs(daysBetween(slot, date));
          if (days < best.days || (days === best.days && slot < best.slot)) best = { days, slot };
        }
      }
      return best;
    };
    const expected = expectedPayouts(d.terms)[0]!;
    const open = inLife(d)
      .filter((c) => d.senders.has(senderOf(c)) && cashOf(c).lt(d.terms.principal))
      .map((c) => ({ c, ...onSchedule(c.tradeDate), off: cashOf(c).minus(expected).abs().div(expected) }))
      .filter((x) => x.days <= GRACE_DAYS && anchors.every((t) => Math.abs(daysBetween(t, x.c.tradeDate)) >= d.minGap));
    trusted.push({ d, expected, open });
  }
  // the credits a schedule day of one sender shares among its deposits; a credit near two such days is left to the rule below
  const shared = new Map<string, { d: (typeof trusted)[number]; c: Transaction }[]>();
  for (const t of trusted) for (const x of t.open) shared.set(`${senderOf(x.c)}|${x.slot}`, [...(shared.get(`${senderOf(x.c)}|${x.slot}`) ?? []), { d: t, c: x.c }]);
  const dayCount = new Map<string, number>();
  for (const xs of shared.values()) for (const id of new Set(xs.map((x) => x.c.id))) dayCount.set(id, (dayCount.get(id) ?? 0) + 1);
  const reserved = new Map<string, PayingDeposit>();
  for (const xs of shared.values()) {
    const ds = [...new Set(xs.map((x) => x.d))].sort((a, b) => a.expected.cmp(b.expected) || deposits.indexOf(a.d) - deposits.indexOf(b.d));
    const cs = [...new Map(xs.map((x) => [x.c.id, x.c])).values()].sort((a, b) => cashOf(a).cmp(cashOf(b)) || byPrinted(a, b));
    if (ds.length < 2 || cs.length !== ds.length || cs.some((c) => dayCount.get(c.id) !== 1)) continue;
    if (!ds.every((t, k) => xs.some((x) => x.d === t && x.c.id === cs[k]!.id))) continue;
    ds.forEach((t, k) => reserved.set(cs[k]!.id, t.d));
  }
  for (const { d, open: all } of trusted) {
    const mineFirst = (x: Open) => (reserved.get(x.c.id) === d ? 0 : 1);
    const open = all
      .filter((x) => !plan.has(x.c.id) && (reserved.get(x.c.id) ?? d) === d)
      .sort((x, y) => mineFirst(x) - mineFirst(y) || x.days - y.days || x.off.cmp(y.off) || byPrinted(x.c, y.c));
    const chosen = [...d.series, ...d.occupied].map((x) => x.c.tradeDate);
    const extra: Picked[] = [];
    for (const x of open) {
      if (!chosen.every((t) => Math.abs(daysBetween(t, x.c.tradeDate)) >= d.minGap)) continue;
      chosen.push(x.c.tradeDate);
      extra.push({ c: x.c, fit: { amount: cashOf(x.c), off: x.off } });
    }
    if (extra.length > 0) {
      d.series.push(...extra);
      for (const { c } of extra) plan.set(c.id, { instrumentId: d.instrument.id, amount: cashOf(c), taxes: ZERO });
    }
  }
  // the first, broken period: one smaller credit from a sender it has, before the first credit it has
  for (const d of deposits) {
    if (d.senders.size === 0 || d.series.length === 0) continue;
    const first = [...d.series, ...d.occupied].reduce((m, x) => (byPrinted(x.c, m.c) < 0 ? x : m)).c;
    const { terms } = d;
    const whole = expectedPayouts(terms).reduce((m, e) => (e.gt(m) ? e : m), ZERO);
    const proRata = (c: Transaction) => terms.principal.times(terms.rate.div(100)).times(daysBetween(terms.startDate, c.tradeDate)).div(365);
    const stub = inLife(d)
      .filter((c) => d.senders.has(senderKey(c)) && c.tradeDate < first.tradeDate && cashOf(c).lt(whole) && cashOf(c).gte(proRata(c).div(2)) && cashOf(c).lte(proRata(c).times(2)))
      .sort((a, b) => cashOf(a).minus(proRata(a)).abs().cmp(cashOf(b).minus(proRata(b)).abs()) || byPrinted(a, b))[0];
    if (stub) plan.set(stub.id, { instrumentId: d.instrument.id, amount: cashOf(stub), taxes: ZERO });
  }

  // bonds: who pays each, from its name and from the coupons a report attributed to it
  const byReport = txns.filter((t) => banks.has(t.accountId) && t.instrumentId !== null && (t.type === "INTEREST" || t.type === "COUPON") && !carriesPayoutMark(t));
  let common: Set<string> | null = null;
  if (new Set(byReport.map((t) => t.instrumentId)).size >= 2) {
    // words every such credit shares whoever pays it (the holder's own name) name nobody
    for (const t of byReport) {
      const w = partyWords(t.narration);
      common = both(common, w);
    }
  }
  interface Bond {
    instrument: Instrument;
    terms: FixedIncomeTerms;
    dates: IsoDate[];
    paidBy: (narration: string | null) => boolean;
    held: (before: IsoDate) => Dec;
  }
  const bonds: Bond[] = [];
  for (const i of instruments) {
    const terms = termsOf(i);
    if ((i.kind !== "bond" && i.kind !== "sdi") || !terms || terms.kind !== "bond") continue;
    const freq = terms.couponFrequency;
    if (!freq || freq === "at_maturity" || !(terms.couponRate ?? terms.rate).gt(0)) continue;
    const rows = (own.get(i.id) ?? []).filter((t) => !banks.has(t.accountId));
    if (!rows.some((t) => t.quantity !== null && t.quantity.gt(0))) continue;
    const dates: IsoDate[] = [];
    for (let k = 0; ; k++) {
      const d = addMonths(terms.maturityDate, -k * monthsPerPeriod(freq));
      if (d <= terms.startDate) break;
      dates.push(d);
    }
    const names = [...new Set([...nameWords(terms.issuer), ...nameWords(i.name)])];
    let shared: Set<string> | null = null;
    for (const c of byReport.filter((t) => t.instrumentId === i.id)) {
      const w = partyWords(c.narration);
      shared = both(shared, w);
    }
    const words = [...((shared as Set<string> | null) ?? [])].filter((w) => !(common as Set<string> | null)?.has(w));
    const platform = terms.platform?.trim() ?? "";
    bonds.push({
      instrument: i,
      terms,
      dates,
      paidBy: (narration) => names.some((w) => narrationNames(narration, w)) || (words.length > 0 && words.every((w) => partyWords(narration).has(w))) || (platform !== "" && narrationNamesInstitution(narration, platform)),
      held: (before) =>
        buildPositionBook(rows, addDays(before, -1))
          .positions()
          .filter((p) => p.instrumentId === i.id)
          .reduce((sum, p) => sum.plus(p.quantity), ZERO),
    });
  }
  bonds.sort((a, b) => a.terms.startDate.localeCompare(b.terms.startDate) || a.instrument.name.localeCompare(b.instrument.name) || a.instrument.id.localeCompare(b.instrument.id));
  // a coupon date the bond already has a coupon for (a report's line matched to a bank credit, a redemption's coupon, one the
  // user typed) takes no other
  const couponTaken = new Set<string>();
  for (const bond of bonds) {
    for (const t of own.get(bond.instrument.id) ?? []) {
      if ((t.type !== "INTEREST" && t.type !== "COUPON") || mine(t)) continue;
      let nearest: { date: IsoDate; days: number } | null = null;
      for (const date of bond.dates) {
        const days = Math.abs(daysBetween(date, t.tradeDate));
        if (days <= COUPON_DAYS && (!nearest || days < nearest.days)) nearest = { date, days };
      }
      if (nearest) couponTaken.add(`${bond.instrument.id}|${nearest.date}`);
    }
  }
  type Pair = { c: Transaction; b: number; date: IsoDate; days: number; off: Dec };
  /** Every free credit and coupon date of the bonds that could go together, of the credits `which` lets through. */
  const pairsOf = (which: (c: Transaction, bond: Bond) => boolean, only?: number): Pair[] => {
    const pairs: Pair[] = [];
    for (const c of credits) {
      if (plan.has(c.id)) continue;
      for (const [b, bond] of bonds.entries()) {
        if ((only !== undefined && b !== only) || c.currency !== bond.instrument.currency || !which(c, bond) || rejected(bond.instrument.id, senderOf(c))) continue;
        for (const date of bond.dates) {
          const days = Math.abs(daysBetween(date, c.tradeDate));
          if (days > COUPON_DAYS || couponTaken.has(`${bond.instrument.id}|${date}`)) continue;
          const held = bond.held(date < c.tradeDate ? date : c.tradeDate);
          if (!held.gt(0)) continue;
          const expected = expectedCoupon(bond.terms, held, date);
          const net = cashOf(c);
          if (!expected.gt(0) || net.lt(expected.times(COUPON_LOW)) || net.gt(expected.times(COUPON_HIGH))) continue;
          pairs.push({ c, b, date, days, off: net.div(expected).minus(ONE).abs() });
        }
      }
    }
    // the nearest date first, then the nearest amount, then the bank's order
    return pairs.sort((x, y) => x.days - y.days || x.off.cmp(y.off) || byPrinted(x.c, y.c) || x.b - y.b || x.date.localeCompare(y.date));
  };
  // a credit that names the issuer or the platform, or whose sender the user confirmed, is the coupon on its own
  for (const p of pairsOf((c, bond) => bond.paidBy(c.narration) || accepted(bond.instrument.id, senderOf(c)))) {
    const key = `${bonds[p.b]!.instrument.id}|${p.date}`;
    if (plan.has(p.c.id) || couponTaken.has(key)) continue;
    couponTaken.add(key);
    plan.set(p.c.id, { instrumentId: bonds[p.b]!.instrument.id, amount: cashOf(p.c), taxes: ZERO });
  }

  // what is left to suggest: a deposit with no sender of its own, the sender whose credits fit it most often (at least three)
  const suggestions: PayoutSuggestion[] = [];
  const suggested = new Set<string>();
  const suggest = (instrumentId: string, holding: PayoutSuggestion["holding"], sender: string, rows: Transaction[], currency: string) => {
    const sorted = [...rows].sort(byPrinted);
    for (const c of sorted) suggested.add(c.id);
    suggestions.push({ instrumentId, holding, sender, accountId: senderParts(sender).accountId, credits: sorted, total: sorted.reduce((s, c) => s.plus(cashOf(c)), ZERO), currency });
  };
  for (const d of deposits) {
    if (d.senders.size > 0) continue;
    const id = d.instrument.id;
    let best: { key: string; series: Picked[]; count: number } | null = null;
    for (const [key, rows] of bySenderOf(inLife(d).filter((c) => !suggested.has(c.id)))) {
      if (rejected(id, key)) continue;
      const series = freshSeries(d, rows);
      const count = series.length + (takenBack.get(`${id}|${key}`) ?? 0);
      if (series.length === 0 || count < MIN_SERIES) continue;
      if (!best || count > best.count || (count === best.count && series[0]!.c.tradeDate < best.series[0]!.c.tradeDate)) best = { key, series, count };
    }
    if (best) suggest(id, "deposit", best.key, best.series.map((x) => x.c), d.instrument.currency);
  }
  // a bond, the sender whose credits fit the most of its coupon dates (at least three), one credit a date
  for (const [b, bond] of bonds.entries()) {
    const id = bond.instrument.id;
    const bySender = new Map<string, Pair[]>();
    for (const p of pairsOf((c) => !suggested.has(c.id) && !bond.paidBy(c.narration) && !accepted(id, senderOf(c)), b)) bySender.set(senderOf(p.c), [...(bySender.get(senderOf(p.c)) ?? []), p]);
    let best: { key: string; rows: Transaction[]; count: number } | null = null;
    for (const [key, pairs] of [...bySender].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
      const dates = new Set<string>();
      const rows: Transaction[] = [];
      for (const p of pairs) {
        if (p.b !== b || dates.has(p.date) || rows.some((c) => c.id === p.c.id)) continue;
        dates.add(p.date);
        rows.push(p.c);
      }
      const count = rows.length + (takenBack.get(`${id}|${key}`) ?? 0);
      if (rows.length === 0 || count < MIN_SERIES) continue;
      const first = (r: Transaction[]) => r.reduce((m, c) => (c.tradeDate < m ? c.tradeDate : m), r[0]!.tradeDate);
      if (!best || count > best.count || (count === best.count && first(rows) < first(best.rows))) best = { key, rows, count };
    }
    if (best) suggest(id, "bond", best.key, best.rows, bond.instrument.currency);
  }
  return { credits, plan, suggestions };
}

/** The rows the rule reads, as they are, with the credits a reported line or a transfer has set aside. */
async function readState(db: Db) {
  const [accounts, instruments, read, links, reported, verdicts] = await Promise.all([
    repo.listAccounts(db),
    repo.listInstruments(db),
    repo.allTransactions(db),
    db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks),
    repo.allReportedIncome(db),
    loadPayoutVerdicts(db),
  ]);
  const banks = new Set(accounts.filter((a: Account) => a.type === "bank").map((a) => a.id));
  const linked = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
  // a credit a reported line was matched to is that line's: never this rule's to type or to undo
  for (const r of reported) if (r.matchedTxnId) linked.add(r.matchedTxnId);
  return { accounts, instruments, read, banks, linked, verdicts };
}

/**
 * Credits from a sender that names neither the issuer nor the platform, that look like a deposit's interest or a bond's
 * coupons, waiting for the user's word on To settle. Reads only: the rows a run would give back are read as printed.
 */
export async function listPayoutSuggestions(db: Db): Promise<PayoutSuggestion[]> {
  const { accounts, instruments, read, banks, linked, verdicts } = await readState(db);
  const { claimed, given } = await transfersInWaiting(db, read, banks, linked, false);
  const txns = read.map((t) => (given.has(t.id) ? printedView(t) : t));
  return planPayouts({ accounts, instruments, txns, linked, claimed, verdicts }).suggestions;
}

/**
 * The fixed-income holdings that rows about to be deleted belong to (their interest credits, their own rows), so their valued
 * series (which stands on the credits it sees) can be written again once the rows are gone: `revalueAfterDeletion`.
 */
export async function holdingsOfRows(db: Db, rows: readonly Transaction[]): Promise<string[]> {
  const ids = [...new Set(rows.map((t) => t.instrumentId).filter((id): id is string => id !== null))];
  const out: string[] = [];
  for (const id of ids) {
    const inst = await repo.getInstrument(db, id);
    if (inst && termsOf(inst)) out.push(id);
  }
  return out;
}

/** Writes the valued series of each holding again that is still there, after rows of it went (a bank import, an account, a row). */
export async function revalueAfterDeletion(db: Db, instrumentIds: readonly string[]): Promise<void> {
  for (const id of instrumentIds) {
    const inst = await repo.getInstrument(db, id);
    if (inst && termsOf(inst)) await rebuildAccrualPrices(db, inst);
  }
}

/**
 * Type the bank credits that are payout deposits' interest and bonds' coupons, and undo what no longer follows.
 * Returns the lines for the import's done card (with what waits for the user's word on To settle).
 */
export async function attributeInterestPaidToBank(db: Db): Promise<string[]> {
  const { accounts, instruments, read, banks, linked, verdicts } = await readState(db);
  // rows corrected to the bank's cash (and the adjustments sized again with them) are read as they are now
  const loaded = (await keepPrintedCash(db, read, banks)) ? await repo.allTransactions(db) : read;
  const { claimed, given } = await transfersInWaiting(db, loaded, banks, linked, true);
  // the rows given back are read again: they are what the bank printed now
  const txns: Transaction[] = [];
  for (const t of loaded) txns.push(given.has(t.id) ? ((await repo.getTransaction(db, t.id)) ?? t) : t);
  const { credits, plan, suggestions } = planPayouts({ accounts, instruments, txns, linked, claimed, verdicts });
  const mine = isPayoutRow;

  const changed = new Set<string>();
  const found = new Map<string, { n: number; total: Dec }>();
  for (const c of credits) {
    const want = plan.get(c.id);
    // as the row stood before this run (a row given back above stood typed)
    const was = given.get(c.id) ?? c;
    if (!want) {
      if (given.has(c.id)) changed.add(was.instrumentId!);
      if (!mine(c)) continue;
      // no longer a holding's interest: the credit as the bank printed it
      await asPrinted(db, c);
      changed.add(c.instrumentId!);
      continue;
    }
    const same = mine(was) && was.instrumentId === want.instrumentId && was.amount.eq(want.amount) && was.taxes.eq(want.taxes);
    if (same && !given.has(c.id) && rawOf(c)[PAYOUT_PRINTED] !== undefined) continue;
    if (!same) {
      if (mine(was)) changed.add(was.instrumentId!);
      else {
        const f = found.get(want.instrumentId) ?? { n: 0, total: ZERO };
        found.set(want.instrumentId, { n: f.n + 1, total: f.total.plus(want.amount) });
      }
      changed.add(want.instrumentId);
    }
    const printedType = mine(c) ? printedTypeOf(c) : c.type;
    const raw = { ...unmarked(c), [PAYOUT_MARK]: want.instrumentId, [PAYOUT_PRINTED]: cashOf(c).toFixed(), ...(printedType === "INTEREST" ? { [PAYOUT_PRIOR_TYPE]: "INTEREST" } : {}) };
    await repo.updateTransaction(db, c.id, { type: "INTEREST", instrumentId: want.instrumentId, amount: want.amount, taxes: want.taxes, raw });
  }
  // a row given back that is no longer a credit to read (a transfer claims it) was a holding's: its series changes
  for (const [id, t] of given) if (!credits.some((c) => c.id === id)) changed.add(t.instrumentId!);
  // a deposit that pays out, and a bond, are valued from what they paid
  const byId = new Map(instruments.map((i) => [i.id, i]));
  for (const id of changed) {
    const i = byId.get(id);
    if (i) await rebuildAccrualPrices(db, i);
  }
  const accountName = new Map(accounts.map((a) => [a.id, `${a.institution} · ${a.name}`]));
  return [
    ...[...found].map(([id, f]) => t("fixedincome.after.interestFound", { name: byId.get(id)?.name ?? t("fixedincome.after.aHolding"), count: f.n, total: money(f.total, byId.get(id)?.currency ?? "INR") })),
    ...suggestions.map((s) => {
      const values = { name: byId.get(s.instrumentId)?.name ?? t("fixedincome.after.aHolding"), count: s.credits.length, account: accountName.get(s.accountId) ?? t("fixedincome.after.aBankAccount"), total: money(s.total, s.currency) };
      return s.holding === "bond" ? t("fixedincome.after.looksLikeCoupons", { ...values }) : t("fixedincome.after.looksLikeInterest", { ...values });
    }),
  ];
}
