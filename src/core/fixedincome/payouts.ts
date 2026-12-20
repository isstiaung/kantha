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

import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Instrument, type Transaction } from "@/core/db/schema";
import { D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import { daysBetween, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { narrationNamesInstitution } from "@/core/transfers/match";
import { monthsPerPeriod, periodsPerYear } from "./accrual";
import { rebuildAccrualPrices } from "./book";
import { termsOf, type FixedIncomeTerms } from "./terms";

/** `raw` key on a bank row this rule typed: the deposit's instrument id. */
export const PAYOUT_MARK = "payoutOf";
/** How far a credit may be from what the terms give: the issuer's rounding and its small adjustments. */
const FIT = D("0.05");
/** Tax deducted at source on a deposit's interest. */
const TDS = D("0.1");
/** Days a credit may come after the deposit ends, and how much nearer than a period two credits of one deposit may be. */
const GRACE_DAYS = 10;
/** Credits from one sender that fit before they are taken for the deposit's, when nothing names the issuer. */
const MIN_SERIES = 3;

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

/** A row this rule typed and nobody has changed since. */
const isPayoutRow = (t: Transaction) => typeof rawOf(t)[PAYOUT_MARK] === "string" && t.type === "INTEREST" && t.instrumentId === rawOf(t)[PAYOUT_MARK];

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

interface Booked {
  instrumentId: string;
  amount: Dec;
  taxes: Dec;
}

/**
 * Type the bank credits that are payout deposits' interest, and undo what no longer follows. Returns the lines for the
 * import's done card.
 */
export async function attributeDepositPayouts(db: Db): Promise<string[]> {
  const [accounts, instruments, txns, links] = await Promise.all([repo.listAccounts(db), repo.listInstruments(db), repo.allTransactions(db), db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks)]);
  const banks = new Set(accounts.filter((a) => a.type === "bank").map((a) => a.id));
  const linked = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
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

  const changed = new Set<string>();
  const found = new Map<string, { n: number; total: Dec }>();
  for (const c of credits) {
    const want = plan.get(c.id);
    if (!want) {
      if (!mine(c)) continue;
      // no longer a deposit's interest: the credit as the bank printed it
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
  // a deposit that pays out is valued from what it paid
  const byId = new Map(instruments.map((i) => [i.id, i]));
  for (const id of changed) {
    const i = byId.get(id);
    if (i) await rebuildAccrualPrices(db, i);
  }
  return [...found].map(([id, f]) => `${byId.get(id)?.name ?? "A deposit"}: ${f.n} interest payment${f.n === 1 ? "" : "s"} found in the bank (${f.total.toFixed(2)})`);
}
