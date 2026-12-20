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
// words of the narration and its bank code, references left out) that fit, no two nearer than a period less ten days, are the
// deposit's when there are at least three of them, or the narration names the issuer or the platform. A deposit has one
// sender: the one with the most such credits. One smaller credit from that sender before the first, between half and double
// the interest of the days since the deposit started, is the first broken period's.
//
// Deposits are taken oldest first and each credit goes to one deposit, so two deposits of the same terms paid on the same day
// each get one credit a period. Which of two equal credits is which deposit's follows the order the bank printed them: the
// figures are the same either way.
//
// The bank row becomes INTEREST of the deposit (as a dividend's credit becomes DIVIDEND of its share): the money stays in
// the bank exactly as printed, the income counts in the deposit's return, and the deposit is valued from what it actually
// paid. Everything is worked out again at each run from the rows as they are: a row this rule typed that no longer
// follows (the deposit deleted, its terms corrected) is a plain deposit again. A row the user has since changed by hand is
// left as they made it.
//
// A bond's coupons, the same way. A bond held on a platform, or in a demat no report has yet listed coupons for, pays
// its coupons to the bank under its issuer's name. A credit is the bond's coupon when its narration names the issuer (the
// distinctive words of the bond's or the issuer's name, or the words the coupons a report attributed to it share), it
// lands within four days of one of the bond's coupon dates (counted back from its maturity by its coupon frequency, as bonds
// are scheduled), and it is between half and one and a quarter times the coupon the terms give on the units then held: the
// rate on record may be the yield the platform quoted, tax may have been deducted, a month may be short; a principal
// instalment or a one-rupee test credit is far outside. Of two bonds of one issuer, the nearer coupon date takes the credit,
// then the nearer amount; a coupon date takes one credit. The coupon is booked as received (no tax is worked back: the
// gross is not known). A reported line that later names the same credit takes it over, with its gross and its tax.

import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Instrument, type Transaction } from "@/core/db/schema";
import { D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { narrationNamesInstitution } from "@/core/transfers/match";
import { buildPositionBook } from "@/core/engine/positions";
import { expectedCoupon, nameWords, narrationNames, partyWords } from "@/core/holdings/redemptions";
import { addMonths, monthsPerPeriod, periodsPerYear } from "./accrual";
import { isPayoutRow, PAYOUT_MARK } from "./paidToBank";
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

/** How a credit of `net` is booked as a period's interest, or null when it is not one. */
export function asPayout(net: Dec, t: PayingTerms): { amount: Dec; taxes: Dec } | null {
  const expected = expectedPayouts(t);
  if (expected.some((e) => fits(net, e))) return { amount: net, taxes: ZERO };
  for (const e of expected) {
    if (!fits(net, e.times(ONE.minus(TDS)))) continue;
    const gross = e.toDecimalPlaces(2);
    if (gross.gt(net)) return { amount: gross, taxes: gross.minus(net) };
  }
  return null;
}

/** A bank's branch code (IFSC): its first four letters say the bank. */
const BRANCH_CODE_RE = /^([A-Z]{4})0[A-Z0-9]{6}$/;

/** Who sent a credit, as far as the narration says: its words and its bank code, without the references that change each time. */
export function senderKey(t: Pick<Transaction, "accountId" | "narration">): string {
  const words = (t.narration ?? "")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .map((w) => w.match(BRANCH_CODE_RE)?.[1] ?? (/^[A-Z]+$/.test(w) ? w : ""))
    .filter(Boolean);
  return `${t.accountId}|${words.join(" ")}`;
}

const rawOf = (t: Transaction) => (t.raw as Record<string, unknown> | null) ?? {};
const printed = (t: Transaction) => `${t.tradeDate}|${t.narration ?? ""}|${t.sourceRowHash ?? ""}`;
const byPrinted = (a: Transaction, b: Transaction) => (printed(a) < printed(b) ? -1 : printed(a) > printed(b) ? 1 : a.id.localeCompare(b.id));

/** The credit as the bank printed it: a plain deposit of what arrived. */
async function asPrinted(db: Db, t: Transaction): Promise<void> {
  const { [PAYOUT_MARK]: _was, ...raw } = rawOf(t);
  await repo.updateTransaction(db, t.id, { type: "DEPOSIT", instrumentId: null, amount: t.amount.minus(t.taxes), taxes: ZERO, raw });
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
 * Type the bank credits that are payout deposits' interest and bonds' coupons, and undo what no longer follows.
 * Returns the lines for the import's done card.
 */
export async function attributeInterestPaidToBank(db: Db): Promise<string[]> {
  const [accounts, instruments, txns, links, reported] = await Promise.all([repo.listAccounts(db), repo.listInstruments(db), repo.allTransactions(db), db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks), repo.allReportedIncome(db)]);
  const banks = new Set(accounts.filter((a) => a.type === "bank").map((a) => a.id));
  const linked = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
  // a credit a reported line was matched to is that line's: never this rule's to type or to undo
  for (const r of reported) if (r.matchedTxnId) linked.add(r.matchedTxnId);
  const own = new Map<string, Transaction[]>();
  for (const t of txns) if (t.instrumentId) own.set(t.instrumentId, [...(own.get(t.instrumentId) ?? []), t]);
  const mine = isPayoutRow;
  const net = (t: Transaction) => (mine(t) ? t.amount.minus(t.taxes) : t.amount);
  const credits = txns
    .filter((t) => banks.has(t.accountId) && !linked.has(t.id) && t.flowClass !== "internal" && t.amount.gt(0) && (mine(t) || (t.type === "DEPOSIT" && t.instrumentId === null && rawOf(t)[PAYOUT_MARK] === undefined && rawOf(t).mirrorOf === undefined)))
    .sort(byPrinted);

  // payout deposits held outside a bank account (a bank's own deposit is read from its statement by its number), oldest first
  const deposits: { instrument: Instrument; terms: PayingTerms; until: IsoDate }[] = [];
  for (const i of instruments) {
    const terms = termsOf(i);
    if (i.kind !== "fd" || !pays(terms)) continue;
    const held = (own.get(i.id) ?? []).filter((t) => !mine(t));
    const opened = held.filter((t) => t.type === "BUY" || t.type === "OPENING_BALANCE");
    if (opened.length === 0 || opened.some((t) => banks.has(t.accountId))) continue;
    const closed = held.filter((t) => t.type === "MATURITY" || t.type === "SELL").map((t) => t.tradeDate).sort().pop();
    deposits.push({ instrument: i, terms, until: closed !== undefined && closed < terms.maturityDate ? closed : terms.maturityDate });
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
  for (const { instrument, terms, until } of deposits) {
    const minGap = Math.round(30.4375 * monthsPerPeriod(terms.payout)) - GRACE_DAYS;
    const inLife = credits.filter((c) => !plan.has(c.id) && c.currency === instrument.currency && c.tradeDate > terms.startDate && daysBetween(until, c.tradeDate) <= GRACE_DAYS);
    const bySender = new Map<string, Transaction[]>();
    for (const c of inLife) bySender.set(senderKey(c), [...(bySender.get(senderKey(c)) ?? []), c]);
    let best: { key: string; series: { c: Transaction; as: { amount: Dec; taxes: Dec } }[] } | null = null;
    for (const [key, rows] of [...bySender].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const series: { c: Transaction; as: { amount: Dec; taxes: Dec } }[] = [];
      for (const c of rows) {
        const as = asPayout(net(c), terms);
        const last = series[series.length - 1];
        if (!as || (last && daysBetween(last.c.tradeDate, c.tradeDate) < minGap)) continue;
        series.push({ c, as });
      }
      const named = series.length > 0 && [terms.issuer, terms.platform].some((n) => n !== undefined && n.trim() !== "" && narrationNamesInstitution(series[0]!.c.narration, n));
      if (series.length === 0 || (series.length + (takenBack.get(`${instrument.id}|${key}`) ?? 0) < MIN_SERIES && !named)) continue;
      // the sender with the most credits that fit; of two as many, the one that started paying first
      if (!best || series.length > best.series.length || (series.length === best.series.length && series[0]!.c.tradeDate < best.series[0]!.c.tradeDate)) best = { key, series };
    }
    if (!best) continue;
    for (const { c, as } of best.series) plan.set(c.id, { instrumentId: instrument.id, ...as });
    // the first, broken period: one smaller credit from the same sender before the first whole one
    const first = best.series[0]!.c;
    const whole = expectedPayouts(terms).reduce((m, e) => (e.gt(m) ? e : m), ZERO);
    const proRata = (c: Transaction) => terms.principal.times(terms.rate.div(100)).times(daysBetween(terms.startDate, c.tradeDate)).div(365);
    const stub = (bySender.get(best.key) ?? [])
      .filter((c) => !plan.has(c.id) && c.tradeDate < first.tradeDate && net(c).lt(whole) && net(c).gte(proRata(c).div(2)) && net(c).lte(proRata(c).times(2)))
      .sort((a, b) => net(a).minus(proRata(a)).abs().cmp(net(b).minus(proRata(b)).abs()) || byPrinted(a, b))[0];
    if (stub) plan.set(stub.id, { instrumentId: instrument.id, amount: net(stub), taxes: ZERO });
  }

  // bonds: who pays each, from its name and from the coupons a report attributed to it
  const byReport = txns.filter((t) => banks.has(t.accountId) && t.instrumentId !== null && (t.type === "INTEREST" || t.type === "COUPON") && rawOf(t)[PAYOUT_MARK] === undefined);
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
  const couponTaken = new Set<string>();
  for (const c of credits) {
    if (plan.has(c.id)) continue;
    let best: { bond: Bond; date: IsoDate; days: number; off: Dec } | null = null;
    for (const bond of bonds) {
      if (c.currency !== bond.instrument.currency || !bond.paidBy(c.narration)) continue;
      for (const date of bond.dates) {
        const days = Math.abs(daysBetween(date, c.tradeDate));
        if (days > COUPON_DAYS || couponTaken.has(`${bond.instrument.id}|${date}`)) continue;
        const held = bond.held(date < c.tradeDate ? date : c.tradeDate);
        if (!held.gt(0)) continue;
        const expected = expectedCoupon(bond.terms, held, date);
        if (!expected.gt(0) || net(c).lt(expected.times(COUPON_LOW)) || net(c).gt(expected.times(COUPON_HIGH))) continue;
        const off = net(c).div(expected).minus(ONE).abs();
        // the nearer coupon date, then the nearer amount; bonds are in a fixed order, so the first of equals stands
        if (!best || days < best.days || (days === best.days && off.lt(best.off))) best = { bond, date, days, off };
      }
    }
    if (!best) continue;
    couponTaken.add(`${best.bond.instrument.id}|${best.date}`);
    plan.set(c.id, { instrumentId: best.bond.instrument.id, amount: net(c), taxes: ZERO });
  }

  const changed = new Set<string>();
  const found = new Map<string, { n: number; total: Dec }>();
  for (const c of credits) {
    const want = plan.get(c.id);
    if (!want) {
      if (!mine(c)) continue;
      // no longer a holding's interest: the credit as the bank printed it
      await asPrinted(db, c);
      changed.add(c.instrumentId!);
      continue;
    }
    if (mine(c) && c.instrumentId === want.instrumentId && c.amount.eq(want.amount) && c.taxes.eq(want.taxes)) continue;
    if (mine(c)) changed.add(c.instrumentId!);
    else {
      const f = found.get(want.instrumentId) ?? { n: 0, total: ZERO };
      found.set(want.instrumentId, { n: f.n + 1, total: f.total.plus(want.amount) });
    }
    await repo.updateTransaction(db, c.id, { type: "INTEREST", instrumentId: want.instrumentId, amount: want.amount, taxes: want.taxes, raw: { ...rawOf(c), [PAYOUT_MARK]: want.instrumentId } });
    changed.add(want.instrumentId);
  }
  // a deposit that pays out, and a bond, are valued from what they paid
  const byId = new Map(instruments.map((i) => [i.id, i]));
  for (const id of changed) {
    const i = byId.get(id);
    if (i) await rebuildAccrualPrices(db, i);
  }
  return [...found].map(([id, f]) => `${byId.get(id)?.name ?? "A holding"}: ${f.n} interest payment${f.n === 1 ? "" : "s"} found in the bank (${f.total.toFixed(2)})`);
}
