// "It was paid out": a matured deposit or bond closed with the bank credit that paid it, on the user's word. Until then the
// holding counts at its value and the credit counts as cash, the same money twice.
//
// The word is kept on the credit (`raw.paysOut`: which holding, in which account), and the rows it needs in the holding's account
// are worked out from it, again whenever that account's rows change (`settlePaidOut`): the closing row, and the money leaving for
// the bank. Each is the account's own statement's row where the statement shows it, else one the app writes (`raw.standsOn`),
// which gives way when the statement comes in and is back when the statement goes.
import { eq, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Account, type Instrument, type Transaction } from "@/core/db/schema";
import { buildPositionBook } from "@/core/engine/positions";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { resizeAdjustments } from "@/core/importers/opening";
import { narrationNames, nameWords } from "@/core/holdings/redemptions";
import { addDays, daysBetween, type IsoDate } from "@/core/model/dates";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { t } from "@/strings";
import { confirmTransfer, isCreatedSide, isKeptLink, linkMadeBy, listDeclined, namedAccounts, pairKey, rowIdentity, undeclinePair, unlinkTransfer } from "@/core/transfers";
import { writtenByApp } from "@/core/transfers/coverage";
import { DEFAULT_MAX_DAYS, isOutflowLeg } from "@/core/transfers/match";
import { maturityValue } from "./accrual";
import { rebuildAccrualPrices } from "./book";
import { holdingLife } from "./life";
import { settleClosedRate } from "./scan";
import { isFixedIncomeKind, termsOf, withTerms, type FixedIncomeTerms } from "./terms";

/** How long before and after the maturity date its credit is looked for: a bank's clock, a holiday, a slow platform. */
export const PAID_OUT_DAYS = { before: 7, after: 90 } as const;
/** How far below the principal (tax deducted, a last charge) and above the maturity value (its last interest) a credit may be. */
const PAID_OUT_RANGE = { low: D("0.9"), high: D("1.1") } as const;

/** What the user holds of it in the account, and what they put in; `without` a closing row already there. */
async function heldIn(db: Db, instrumentId: string, accountId: string, without: ReadonlySet<string> = new Set()): Promise<{ units: Dec; cost: Dec }> {
  const own = (await repo.listTransactions(db, { instrumentId }, { limit: 100_000, offset: 0 })).rows.filter((x) => !without.has(x.id));
  const p = buildPositionBook(own).positions().find((x) => x.instrumentId === instrumentId && x.accountId === accountId);
  return { units: p?.quantity ?? ZERO, cost: p?.costNative ?? ZERO };
}

/** What the terms pay at maturity for the units held, and the sums that can be it. */
function dueOn(terms: FixedIncomeTerms, held: { units: Dec; cost: Dec }): { due: Dec; low: Dec; high: Dec } {
  const due = terms.kind === "rd" || terms.unit === "rupee" ? maturityValue(terms) : maturityValue(terms).times(held.units);
  return { due, low: (held.cost.lt(due) ? held.cost : due).times(PAID_OUT_RANGE.low), high: (held.cost.gt(due) ? held.cost : due).times(PAID_OUT_RANGE.high) };
}

const rawOf = (x: Transaction): Record<string, unknown> => (x.raw as Record<string, unknown> | null) ?? {};

/** The holding a bank credit is said to have paid out. */
function paysOut(credit: Transaction): { instrument: string; account: string } | null {
  const m = rawOf(credit).paysOut as { instrument?: unknown; account?: unknown } | undefined;
  return m && typeof m.instrument === "string" && typeof m.account === "string" ? { instrument: m.instrument, account: m.account } : null;
}

/** Whether something was booked from the credit already: another holding it paid out, a bond's redemption, a fund's payout. */
const isSpent = (credit: Transaction, rows: readonly Transaction[]): boolean => paysOut(credit) !== null || rows.some((x) => rawOf(x).standsOn === credit.id && rawOf(x).paidOut !== true);

export interface PaidOutCredit {
  credit: Transaction;
  /** Its distance from what the terms pay at maturity. */
  off: Dec;
}

/**
 * The rows a link of the user's already accounts for. A link the app made and nobody kept is not one, nor is one to money
 * leaving the holding's own account: that says where the money came from, not that the holding is over.
 */
async function spokenFor(db: Db, rows: readonly Transaction[], accountId: string): Promise<Set<string>> {
  const byId = new Map(rows.map((x) => [x.id, x]));
  const out = new Set<string>();
  for (const link of await db.select().from(transferLinks)) {
    const leaving = byId.get(link.outTxnId);
    if (leaving?.accountId === accountId) continue;
    const created = [leaving, byId.get(link.inTxnId)].some((x) => x && isCreatedSide(x));
    if (linkMadeBy(link, created) === "app" && !(await isKeptLink(db, link))) continue;
    out.add(link.outTxnId).add(link.inTxnId);
  }
  return out;
}

/** The bank credits that could have paid the holding, the nearest to what its terms pay first. */
export async function paidOutCredits(db: Db, instrumentId: string, accountId: string): Promise<PaidOutCredit[]> {
  const instrument = await repo.getInstrument(db, instrumentId);
  const terms = instrument ? termsOf(instrument) : null;
  if (!instrument || !terms) return [];
  const held = await heldIn(db, instrumentId, accountId);
  if (held.units.lte(0)) return [];
  const { due, low, high } = dueOn(terms, held);
  const [from, to] = [addDays(terms.maturityDate, -PAID_OUT_DAYS.before), addDays(terms.maturityDate, PAID_OUT_DAYS.after)];
  const banks = new Set((await repo.listAccounts(db)).filter((a) => a.type === "bank").map((a) => a.id));
  const rows = await repo.allTransactions(db);
  const taken = await spokenFor(db, rows, accountId);
  const day = (x: Transaction) => Math.abs(daysBetween(terms.maturityDate, x.tradeDate));
  return rows
    .filter((x) => banks.has(x.accountId) && x.type === "DEPOSIT" && x.instrumentId === null && !taken.has(x.id) && !isCreatedSide(x) && x.currency === instrument.currency)
    .filter((x) => x.tradeDate >= from && x.tradeDate <= to && x.amount.gte(low) && x.amount.lte(high) && !isSpent(x, rows))
    .map((credit) => ({ credit, off: credit.amount.minus(due).abs() }))
    .sort((a, b) => a.off.comparedTo(b.off) || day(a.credit) - day(b.credit) || a.credit.tradeDate.localeCompare(b.credit.tradeDate) || (a.credit.narration ?? "").localeCompare(b.credit.narration ?? ""));
}

/**
 * The account's own row of the money leaving for the bank, when its statement (or the user) already shows it: the one linked to
 * the credit, else an unlinked one of the same amount within the days a transfer takes, the nearest first. Never a row the app
 * wrote for the credit (another side it created, a payout's row): that one stands on the credit and gives way.
 */
async function ownWithdrawal(db: Db, credit: Transaction, accountId: string): Promise<{ row: Transaction; linked: boolean } | null> {
  const links = await db.select().from(transferLinks);
  const partner = links.find((l) => l.inTxnId === credit.id)?.outTxnId;
  const rows = (await repo.listTransactions(db, { accountId }, { limit: 100_000, offset: 0 })).rows.filter((x) => isOutflowLeg(x) && !isCreatedSide(x) && rawOf(x).standsOn === undefined);
  const linked = rows.find((x) => x.id === partner);
  if (linked) return { row: linked, linked: true };
  const taken = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
  const gap = (x: Transaction) => Math.abs(daysBetween(x.tradeDate, credit.tradeDate));
  const row = rows
    .filter((x) => !taken.has(x.id) && (x.flowClass === null || x.flowClass === "internal") && x.currency === credit.currency && x.amount.eq(credit.amount) && gap(x) <= DEFAULT_MAX_DAYS)
    .sort((a, b) => gap(a) - gap(b) || a.tradeDate.localeCompare(b.tradeDate) || (a.narration ?? "").localeCompare(b.narration ?? ""))[0];
  return row ? { row, linked: false } : null;
}

/** A statement's words for principal coming back. */
const MATURED_RE = /MATUR|REDEEM|REDEMPTION|CLOSURE|PREMAT/i;

/**
 * The maturity as the holding's account prints it, a plain deposit of cash: dated from just before the maturity to the day the
 * money left, of a sum the terms can pay, and either saying so (matured, redeemed, the holding's name or number) or the very sum
 * that left, to the paisa and not a round one. Not when it names another account of the user's and no maturity (money put in),
 * or another holding kept there. Null when no row is sure: then none is touched.
 */
async function printedMaturity(db: Db, instrument: Instrument, terms: FixedIncomeTerms, account: Account, held: { units: Dec; cost: Dec }, paid: Dec, on: IsoDate): Promise<Transaction | null> {
  const { due, low, high } = dueOn(terms, held);
  const [accounts, instruments, all, links] = await Promise.all([repo.listAccounts(db), repo.listInstruments(db), repo.listTransactions(db, { accountId: account.id }, { limit: 100_000, offset: 0 }), db.select().from(transferLinks)]);
  const taken = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
  const here = new Set(all.rows.map((x) => x.instrumentId));
  const reference = instrument.identifiers?.reference;
  const names = (i: Instrument, narration: string | null) => nameWords(i.name).some((w) => narrationNames(narration, w));
  const namesThis = (x: Transaction) => names(instrument, x.narration) || (typeof reference === "string" && reference.length >= 5 && (x.narration ?? "").includes(reference));
  const saysMatured = (x: Transaction) => MATURED_RE.test(x.narration ?? "");
  const namesOther = (x: Transaction) => (!saysMatured(x) && namedAccounts(x, accounts).length > 0) || (!namesThis(x) && instruments.some((i) => i.id !== instrument.id && here.has(i.id) && isFixedIncomeKind(i.kind) && names(i, x.narration)));
  const from = addDays(terms.maturityDate, -PAID_OUT_DAYS.before);
  const rank = (x: Transaction) => (x.amount.eq(paid) ? 0 : 2) + (namesThis(x) ? 0 : 1);
  return (
    all.rows
      .filter((x) => x.type === "DEPOSIT" && x.instrumentId === null && x.flowClass === null && !taken.has(x.id) && !writtenByApp(x) && x.currency === instrument.currency)
      .filter((x) => x.tradeDate >= from && x.tradeDate <= on && x.amount.gte(low) && x.amount.lte(high) && !namesOther(x))
      .filter((x) => namesThis(x) || saysMatured(x) || (x.amount.eq(paid) && !x.amount.mod(100).isZero()))
      .sort((a, b) => rank(a) - rank(b) || a.amount.minus(due).abs().comparedTo(b.amount.minus(due).abs()) || a.tradeDate.localeCompare(b.tradeDate) || (a.narration ?? "").localeCompare(b.narration ?? ""))[0] ?? null
  );
}

/**
 * The rows of one payout in the holding's account, as its rows stand now (see the head of this file). `insist`: the user has just
 * said it, over a link they undid before. Returns whether anything changed.
 */
async function settleOne(db: Db, credit: Transaction, insist = false): Promise<boolean> {
  const mark = paysOut(credit);
  const [instrument, account] = mark ? await Promise.all([repo.getInstrument(db, mark.instrument), repo.getAccount(db, mark.account)]) : [];
  const terms = instrument ? termsOf(instrument) : null;
  if (!instrument || !account || !terms || account.id === credit.accountId) return false;
  const rows = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100_000, offset: 0 })).rows;
  const written = rows.filter((x) => rawOf(x).standsOn === credit.id && rawOf(x).paidOut === true);
  let closing = written.find((x) => x.instrumentId !== null) ?? null;
  const printed = rows.find((x) => rawOf(x).paidOutBy === credit.id) ?? null;
  const standIn = written.find((x) => x.instrumentId === null) ?? null;
  const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, credit.id), eq(transferLinks.inTxnId, credit.id)));
  const changed: IsoDate[] = [];

  // the money leaving: the account's own row, else the one the app wrote, else one is written below
  const own = await ownWithdrawal(db, credit, account.id);
  let leaving = own?.row ?? standIn;
  if (own && standIn) {
    if (link && link.outTxnId === standIn.id) await unlinkTransfer(db, link.id);
    await repo.deleteTransaction(db, standIn.id);
    changed.push(standIn.tradeDate, own.row.tradeDate);
  }
  if (own && !own.linked && (!link || link.outTxnId === standIn?.id)) {
    if (insist) await undeclinePair(db, own.row.id, credit.id);
    const pair = pairKey(rowIdentity(own.row), rowIdentity(credit));
    if (!(await listDeclined(db)).pairs.some(([a, b]) => pairKey(a, b) === pair)) {
      await confirmTransfer(db, { fromTxnId: own.row.id, toTxnId: credit.id, madeBy: "you", reviewed: true });
      changed.push(own.row.tradeDate);
    }
  }

  // the closing row. The holding ended no later than its money left, and paid what left, where the account says so (a charge may
  // have been kept on the way)
  const on = leaving && leaving.tradeDate < credit.tradeDate ? leaving.tradeDate : credit.tradeDate;
  const paid = leaving && leaving.currency === credit.currency ? leaving.amount : credit.amount;
  const base = { accountId: account.id, quantity: null, price: null, fees: ZERO, taxes: ZERO, currency: credit.currency, raw: { standsOn: credit.id, paidOut: true } };
  if (!printed) {
    const held = await heldIn(db, instrument.id, account.id, new Set(closing ? [closing.id] : []));
    const row = held.units.gt(0) ? await printedMaturity(db, instrument, terms, account, held, paid, on) : null;
    if (row) {
      if (closing) {
        await repo.deleteTransaction(db, closing.id);
        changed.push(closing.tradeDate);
      }
      await repo.updateTransaction(db, row.id, { type: "MATURITY", instrumentId: instrument.id, quantity: null, price: null, raw: { ...rawOf(row), paidOutBy: credit.id } });
      closing = row;
      changed.push(row.tradeDate);
    } else if (!closing && held.units.gt(0)) {
      closing = await repo.createTransaction(db, { ...base, type: "MATURITY", instrumentId: instrument.id, tradeDate: on, amount: paid, narration: `${instrument.name}: matured, paid to the bank on ${credit.tradeDate}` });
      changed.push(on);
    } else if (closing && own && standIn && closing.tradeDate === standIn.tradeDate && (closing.tradeDate !== on || !closing.amount.eq(paid))) {
      // it was written with the row that has just given way
      await repo.updateTransaction(db, closing.id, { tradeDate: on, amount: paid });
      changed.push(on);
    }
  } else closing = printed;

  if (!leaving && closing && !link) {
    const sum = rawOf(closing).paidOut === true ? closing.amount : credit.amount;
    leaving = await repo.createTransaction(db, { ...base, type: "WITHDRAWAL", instrumentId: null, tradeDate: credit.tradeDate, amount: sum, narration: `${instrument.name}: maturity money paid to the bank` });
    await confirmTransfer(db, { fromTxnId: leaving.id, toTxnId: credit.id, madeBy: "you", reviewed: true });
    changed.push(leaving.tradeDate);
  }
  if (changed.length === 0) return false;
  await resizeAdjustments(db, account.id, changed.sort()[0]!);
  if (account.type === "broker") await reconstructAfterLedgerChange(db, account.id);
  await rebuildAccrualPrices(db, (await repo.getInstrument(db, instrument.id))!);
  return true;
}

/** Every payout the user has said, as the rows stand now: run after an import, a deletion, a row entered or deleted by hand. */
export async function settlePaidOut(db: Db): Promise<number> {
  let settled = 0;
  for (const credit of (await repo.allTransactions(db)).filter((x) => paysOut(x) !== null)) if (await settleOne(db, credit)) settled++;
  return settled;
}

/** The user deleted by hand a row that closed a holding, or its money leaving: their word is taken back, and it is not written again. */
export async function forgetPaidOut(db: Db, row: Transaction): Promise<void> {
  const { standsOn, paidOut, paidOutBy } = rawOf(row);
  const creditId = typeof paidOutBy === "string" ? paidOutBy : paidOut === true && typeof standsOn === "string" ? standsOn : null;
  const credit = creditId ? await repo.getTransaction(db, creditId) : undefined;
  if (!credit) return;
  const { paysOut: _said, ...raw } = rawOf(credit);
  await repo.updateTransaction(db, credit.id, { raw });
}

/**
 * Close what the account holds with the credit that paid it. In the bank's own account the credit itself becomes the closing
 * row, as a closure found in its statement does. Held anywhere else, the bank's row stays as printed, and the closing row and the
 * money leaving are the holding's account's (`settleOne`): no cash is left there. What the bank paid then settles the rate
 * and the value ends on that day. `release` undoes the app's own link on the credit, once nothing else refuses.
 */
export async function bookPaidOut(db: Db, input: { instrumentId: string; accountId: string; creditId: string }, release?: () => Promise<unknown>): Promise<void> {
  const [instrument, credit, account] = await Promise.all([repo.getInstrument(db, input.instrumentId), repo.getTransaction(db, input.creditId), repo.getAccount(db, input.accountId)]);
  if (!instrument || !account) throw new Error(t("fixedincome.error.instrumentGone"));
  if (!credit) throw new Error(t("core.errors.notFound.transaction"));
  const name = instrument.name;
  // closed with this very credit already
  const said = paysOut(credit);
  if ((credit.type === "MATURITY" && credit.instrumentId === instrument.id) || (said?.instrument === instrument.id && said.account === account.id)) return;
  if ((await heldIn(db, instrument.id, account.id)).units.lte(0)) throw new Error(t("fixedincome.error.nothingHeld", { name }));
  if (credit.instrumentId !== null || credit.type !== "DEPOSIT" || credit.currency !== instrument.currency) throw new Error(t("fixedincome.error.creditTaken", { name }));
  if (isSpent(credit, await repo.allTransactions(db))) throw new Error(t("fixedincome.error.creditUsed", { name }));
  const linkOf = async () => (await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, credit.id), eq(transferLinks.inTxnId, credit.id))))[0];
  // linked to money leaving the holding's account: that is this payout (a side the app created there gives way to the payout's own)
  const link = await linkOf();
  const partner = link ? await repo.getTransaction(db, link.outTxnId) : undefined;
  if (!(partner && partner.accountId === account.id && credit.accountId !== account.id && !isCreatedSide(partner))) {
    await release?.();
    if (await linkOf()) throw new Error(t("fixedincome.error.creditTaken", { name }));
  }
  if (credit.accountId === account.id) await repo.updateTransaction(db, credit.id, { type: "MATURITY", instrumentId: instrument.id, quantity: null, price: null });
  else await settleOne(db, await repo.updateTransaction(db, credit.id, { raw: { ...rawOf(credit), paysOut: { instrument: instrument.id, account: account.id } } }), true);
  // the rest of it is held in another account, and was not paid by this credit: its terms stay
  const rows = (await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 100_000, offset: 0 })).rows;
  if (holdingLife(termsOf(instrument), rows, credit.tradeDate) !== "closed") return;
  // paid out, so it did not renew
  const terms = termsOf(instrument);
  if (terms?.autoRenew) {
    const { autoRenew: _renews, ...ended } = terms;
    await repo.updateInstrument(db, instrument.id, { identifiers: withTerms(instrument.identifiers, ended) });
  }
  // a statement may print the principal and its interest apart: the rate is what reached the bank's, whole
  const apart = rows.some((x) => rawOf(x).paidOutBy === credit.id) && !rows.some((x) => x.type === "SELL");
  await settleClosedRate(db, (await repo.getInstrument(db, instrument.id))!, apart ? { paid: credit.amount } : {});
  await rebuildAccrualPrices(db, (await repo.getInstrument(db, instrument.id))!);
}
