// A payout deposit's interest, found in the bank.
//
// A deposit that pays its interest out (monthly, quarterly…) and is held outside a bank account (an FD platform, an NBFC) pays
// into the holder's bank. The bank's statement shows the credit and nothing that says which deposit it is for: the narration
// carries the issuer's bank code and often only the holder's own name. What says it is the deposit's interest is the terms:
// the same sender credits, once a period while the deposit runs, what the terms say a period pays.
//
// A credit is a period's interest when it is within 5% of what the terms give: principal × rate ÷ periods a year, or, for a
// monthly payout, the quarter's interest discounted to the month (principal × ((1 + rate ÷ 4)^(1/3) − 1), as Indian banks pay
// monthly interest); or nine tenths of either, which is the interest less 10% tax deducted at source (booked at the terms'
// figure, the difference as `taxes`, so the cash is what the bank received). The credits of one sender (the bank account, the
// words of the narration and its bank code, references and month names left out) that fit, no two nearer than a period less
// ten days, are the deposit's when there are at least three of them, or the narration names the issuer or the platform. A
// deposit has one sender: the one with the most such credits. One smaller credit from that sender before the first, between
// half and double the interest of the days since the deposit started, is the first broken period's. The deposit's interest
// already booked otherwise (a credit the user typed as its interest, a report's line matched) is a period it has: no credit
// nearer to it than a period less ten days is taken, and it counts among its sender's credits, toward the three and the most.
//
// A credit that is the interest as the terms give it is preferred to one read as the interest less tax: every deposit
// first takes the credits that fit as they are, oldest deposit first, and only then the ones read less tax. Of two credits of
// one sender on one day, the one nearer the terms' figure is taken. Each credit goes to one deposit, so two deposits of the same
// terms paid on the same day each get one credit a period; which of two equal credits is which deposit's follows the order the
// bank printed them: the figures are the same either way.
//
// The bank row becomes INTEREST of the deposit (as a dividend's credit becomes DIVIDEND of its share): the money stays in
// the bank exactly as printed, the income counts in the deposit's return, and the deposit is valued from what it actually
// paid. Everything is worked out again at each run from the rows as they are: a row this rule typed that no longer
// follows (the deposit deleted, its terms corrected) is what the bank printed again. A row the user has since changed by hand
// is left as they made it, except that its cash is kept at what the bank printed. A credit the bank's own type rule had read
// as interest (a preset's "FD INT") is read too, and goes back to that when released. A credit that a transfer between the
// user's own accounts would claim is left to the Transfers page, whichever statement came first.
//
// A bond's coupons, the same way. A bond held on a platform, or in a demat no report has yet listed coupons for, pays
// its coupons to the bank under its issuer's name. A credit is the bond's coupon when its narration names the issuer (the
// distinctive words of the bond's or the issuer's name, or the words the coupons a report attributed to it share), it
// lands within four days of one of the bond's coupon dates (counted back from its maturity by its coupon frequency, as bonds
// are scheduled), and it is between half and one and a quarter times the coupon the terms give on the units then held: the
// rate on record may be the yield the platform quoted, tax may have been deducted, a month may be short; a principal
// instalment or a one-rupee test credit is far outside. Of all the credits and coupon dates that could go together, the
// nearest date goes first, then the nearest amount; a coupon date takes one credit, and a date the bond already has a coupon
// for (a report's line, a redemption's coupon) takes none. The coupon is booked as received (no tax is worked back: the gross
// is not known). A reported line that later names the same credit takes it over, with its gross and its tax.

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
import { rebuildAccrualPrices } from "./book";
import { termsOf, type FixedIncomeTerms } from "./terms";

export { PAYOUT_MARK } from "./paidToBank";
/** How far a credit may be from what the terms give: the issuer's rounding and its small adjustments. */
const FIT = D("0.05");
/** Tax deducted at source on a deposit's interest. */
const TDS = D("0.1");
/** Days a credit may come after the deposit ends, and how much nearer than a period two credits of one deposit may be. */
const GRACE_DAYS = 10;
/** Credits from one sender that fit before they are taken for the deposit's, when nothing names the issuer. */
const MIN_SERIES = 3;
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

/** How a credit fits a period's interest: booked as `amount` and `taxes`; `taxed` when read as the interest less tax; `off` how far it is, as a share. */
interface Fit {
  amount: Dec;
  taxes: Dec;
  taxed: boolean;
  off: Dec;
}

function fitOf(net: Dec, t: PayingTerms, allowTaxed = true): Fit | null {
  const expected = expectedPayouts(t);
  let plain: Dec | null = null;
  for (const e of expected) {
    if (!fits(net, e)) continue;
    const off = net.minus(e).abs().div(e);
    if (plain === null || off.lt(plain)) plain = off;
  }
  if (plain !== null) return { amount: net, taxes: ZERO, taxed: false, off: plain };
  if (!allowTaxed) return null;
  for (const e of expected) {
    const less = e.times(ONE.minus(TDS));
    if (!fits(net, less)) continue;
    const gross = e.toDecimalPlaces(2);
    if (gross.gt(net)) return { amount: gross, taxes: gross.minus(net), taxed: true, off: net.minus(less).abs().div(less) };
  }
  return null;
}

/** How a credit of `net` is booked as a period's interest, or null when it is not one. */
export function asPayout(net: Dec, t: PayingTerms): { amount: Dec; taxes: Dec } | null {
  const f = fitOf(net, t);
  return f && { amount: f.amount, taxes: f.taxes };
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
async function asPrinted(db: Db, t: Transaction): Promise<Transaction> {
  return repo.updateTransaction(db, t.id, { type: printedTypeOf(t), instrumentId: null, amount: t.amount.minus(t.taxes), taxes: ZERO, raw: unmarked(t) });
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
 * A row the rule typed that the user has since typed a plain deposit again keeps the tax the rule worked back, and a plain
 * deposit's cash is its whole amount: the bank would show more than it printed. Such a row is given what the bank printed,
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
 * is given back as printed first: the answer is then the same whichever statement came first. Returns the claimed credits'
 * ids and the rows given back (as they were before).
 */
async function transfersInWaiting(db: Db, txns: Transaction[], banks: Set<string>, linked: Set<string>): Promise<{ claimed: Set<string>; given: Map<string, Transaction> }> {
  const given = new Map<string, Transaction>();
  const typed = txns.filter((t) => banks.has(t.accountId) && isPayoutRow(t) && printedTypeOf(t) === "DEPOSIT" && !linked.has(t.id));
  if (typed.length > 0) {
    const outs = txns.filter((t) => isOutflowLeg(t) && !linked.has(t.id) && t.flowClass !== "internal");
    const fx = new FxIndex(await repo.allFxRates(db));
    for (const t of typed) {
      const view: Transaction = { ...t, type: "DEPOSIT", instrumentId: null, amount: cashOf(t), taxes: ZERO };
      if (outs.some((o) => o.accountId !== t.accountId && Math.abs(daysBetween(o.tradeDate, t.tradeDate)) <= DEFAULT_MAX_DAYS && matchAmount(o, view, fx, DEFAULT_FX_TOLERANCE_PCT) !== null)) given.set(t.id, t);
    }
    for (const t of given.values()) await asPrinted(db, t);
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

/** Of two picks, the better: the interest as the terms give it before the interest less tax, then the nearer figure, then the bank's order. */
const better = (a: Picked, b: Picked) => (a.fit.taxed !== b.fit.taxed ? !a.fit.taxed : !a.fit.off.eq(b.fit.off) ? a.fit.off.lt(b.fit.off) : byPrinted(a.c, b.c) < 0);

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
  sender?: string;
  /** The credits this run takes for it. */
  series: Picked[];
  /** Its interest already booked otherwise (typed by hand, a report's line): the periods it has, which take no other credit. */
  occupied: Picked[];
  /** Of those in a bank, how many each sender paid. */
  byHand: Map<string, number>;
}

/**
 * Type the bank credits that are payout deposits' interest and bonds' coupons, and undo what no longer follows.
 * Returns the lines for the import's done card.
 */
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

export async function attributeInterestPaidToBank(db: Db): Promise<string[]> {
  const [accounts, instruments, read, links, reported] = await Promise.all([repo.listAccounts(db), repo.listInstruments(db), repo.allTransactions(db), db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks), repo.allReportedIncome(db)]);
  const banks = new Set(accounts.filter((a: Account) => a.type === "bank").map((a) => a.id));
  const linked = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
  // a credit a reported line was matched to is that line's: never this rule's to type or to undo
  for (const r of reported) if (r.matchedTxnId) linked.add(r.matchedTxnId);
  // rows corrected to the bank's cash (and the adjustments sized again with them) are read as they are now
  const loaded = (await keepPrintedCash(db, read, banks)) ? await repo.allTransactions(db) : read;
  const { claimed, given } = await transfersInWaiting(db, loaded, banks, linked);
  // the rows given back are read again: they are what the bank printed now
  const txns: Transaction[] = [];
  for (const t of loaded) txns.push(given.has(t.id) ? ((await repo.getTransaction(db, t.id)) ?? t) : t);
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

  // payout deposits held outside a bank account (a bank's own deposit is read from its statement by its number), oldest first
  const deposits: PayingDeposit[] = [];
  for (const i of instruments) {
    const terms = termsOf(i);
    if (i.kind !== "fd" || !pays(terms)) continue;
    const held = (own.get(i.id) ?? []).filter((t) => !mine(t));
    const opened = held.filter((t) => t.type === "BUY" || t.type === "OPENING_BALANCE");
    if (opened.length === 0 || opened.some((t) => banks.has(t.accountId))) continue;
    const closed = held.filter((t) => t.type === "MATURITY" || t.type === "SELL").map((t) => t.tradeDate).sort().pop();
    const minGap = Math.round(30.4375 * monthsPerPeriod(terms.payout)) - GRACE_DAYS;
    // its interest the rule did not type (the user typed it, a report's line was matched to it): a period it has been paid for
    const paid = held.filter((t) => t.type === "INTEREST");
    const occupied = paid.map((c) => ({ c, fit: { amount: c.amount, taxes: c.taxes, taxed: false, off: ZERO } }));
    const byHand = new Map<string, number>();
    for (const t of paid) if (banks.has(t.accountId)) byHand.set(senderKey(t), (byHand.get(senderKey(t)) ?? 0) + 1);
    deposits.push({ instrument: i, terms, until: closed !== undefined && closed < terms.maturityDate ? closed : terms.maturityDate, minGap, series: [], occupied, byHand });
  }
  deposits.sort((a, b) => a.terms.startDate.localeCompare(b.terms.startDate) || a.instrument.name.localeCompare(b.instrument.name) || a.instrument.id.localeCompare(b.instrument.id));

  // a credit the user has since typed otherwise is theirs, and still one the sender paid: taking one out does not leave the
  // others too few to be the deposit's
  const takenBack = new Map<string, number>();
  for (const t of txns) {
    const of = rawOf(t)[PAYOUT_MARK];
    if (typeof of === "string" && banks.has(t.accountId) && !mine(t)) takenBack.set(`${of}|${senderKey(t)}`, (takenBack.get(`${of}|${senderKey(t)}`) ?? 0) + 1);
  }
  const plan = new Map<string, Booked>();
  const inLife = (d: PayingDeposit) => credits.filter((c) => !plan.has(c.id) && c.currency === d.instrument.currency && c.tradeDate > d.terms.startDate && daysBetween(d.until, c.tradeDate) <= GRACE_DAYS);
  const bySenderOf = (rows: Transaction[]) => {
    const m = new Map<string, Transaction[]>();
    for (const c of rows) m.set(senderKey(c), [...(m.get(senderKey(c)) ?? []), c]);
    return m;
  };
  const book = (d: PayingDeposit, picks: Picked[]) => {
    for (const { c, fit } of picks) if (!plan.has(c.id)) plan.set(c.id, { instrumentId: d.instrument.id, amount: fit.amount, taxes: fit.taxes });
  };
  /** One sender's credits for the deposit, beside the periods it already has (those of `fixed` it is not taking are left out). */
  const freshSeries = (d: PayingDeposit, rows: Transaction[], allowTaxed: boolean, fixed: readonly Picked[]) => {
    const had = new Set(d.occupied.map((x) => x.c.id));
    return seriesOf(rows, (c) => fitOf(cashOf(c), d.terms, allowTaxed), d.minGap, [...d.occupied, ...fixed]).filter((x) => !had.has(x.c.id));
  };
  /**
   * The deposit's sender and its credits, of those still free: the sender with the most credits that fit, its interest typed by
   * hand counted; of as many, the one that started paying first.
   */
  const chooseSender = (d: PayingDeposit, allowTaxed: boolean) => {
    let best: { key: string; series: Picked[]; count: number } | null = null;
    for (const [key, rows] of [...bySenderOf(inLife(d))].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const series = freshSeries(d, rows, allowTaxed, []);
      const named = series.some(({ c }) => [d.terms.issuer, d.terms.platform].some((n) => n !== undefined && n.trim() !== "" && narrationNamesInstitution(c.narration, n)));
      const byHand = d.byHand.get(key) ?? 0;
      if (series.length === 0 || (series.length + byHand + (takenBack.get(`${d.instrument.id}|${key}`) ?? 0) < MIN_SERIES && !named)) continue;
      const count = series.length + byHand;
      if (!best || count > best.count || (count === best.count && series[0]!.c.tradeDate < best.series[0]!.c.tradeDate)) best = { key, series, count };
    }
    if (!best) return;
    d.sender = best.key;
    d.series = best.series;
    book(d, best.series);
  };
  // first the credits that are the interest as the terms give it, every deposit, oldest first
  for (const d of deposits) chooseSender(d, false);
  // then those read as the interest less tax: from the sender a deposit already has, else as a sender of their own
  for (const d of deposits) {
    if (d.sender === undefined) {
      chooseSender(d, true);
      continue;
    }
    const rows = inLife(d).filter((c) => senderKey(c) === d.sender);
    d.series = freshSeries(d, rows, true, d.series);
    book(d, d.series);
  }
  // the first, broken period: one smaller credit from the same sender before the first one it has
  for (const d of deposits) {
    if (d.sender === undefined || d.series.length === 0) continue;
    const first = [...d.series, ...d.occupied].reduce((m, x) => (byPrinted(x.c, m.c) < 0 ? x : m)).c;
    const { terms } = d;
    const whole = expectedPayouts(terms).reduce((m, e) => (e.gt(m) ? e : m), ZERO);
    const proRata = (c: Transaction) => terms.principal.times(terms.rate.div(100)).times(daysBetween(terms.startDate, c.tradeDate)).div(365);
    const stub = inLife(d)
      .filter((c) => senderKey(c) === d.sender && c.tradeDate < first.tradeDate && cashOf(c).lt(whole) && cashOf(c).gte(proRata(c).div(2)) && cashOf(c).lte(proRata(c).times(2)))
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
    if (names.length === 0 && words.length === 0) continue;
    bonds.push({
      instrument: i,
      terms,
      dates,
      paidBy: (narration) => names.some((w) => narrationNames(narration, w)) || (words.length > 0 && words.every((w) => partyWords(narration).has(w))),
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
  // every credit and coupon date that could go together; the nearest date first, then the nearest amount, then the bank's order
  const pairs: { c: Transaction; b: number; date: IsoDate; days: number; off: Dec }[] = [];
  for (const c of credits) {
    if (plan.has(c.id)) continue;
    for (const [b, bond] of bonds.entries()) {
      if (c.currency !== bond.instrument.currency || !bond.paidBy(c.narration)) continue;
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
  pairs.sort((x, y) => x.days - y.days || x.off.cmp(y.off) || byPrinted(x.c, y.c) || x.b - y.b || x.date.localeCompare(y.date));
  for (const p of pairs) {
    const key = `${bonds[p.b]!.instrument.id}|${p.date}`;
    if (plan.has(p.c.id) || couponTaken.has(key)) continue;
    couponTaken.add(key);
    plan.set(p.c.id, { instrumentId: bonds[p.b]!.instrument.id, amount: cashOf(p.c), taxes: ZERO });
  }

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
  return [...found].map(([id, f]) => `${byId.get(id)?.name ?? "A holding"}: ${f.n} interest payment${f.n === 1 ? "" : "s"} found in the bank (${f.total.toFixed(2)})`);
}
