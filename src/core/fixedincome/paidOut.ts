// "It was paid out": a matured deposit or bond closed with the bank credit that paid it, on the user's word. Until then the
// holding counts at its value and the credit counts as cash, the same money twice.
import { eq, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Transaction } from "@/core/db/schema";
import { buildPositionBook } from "@/core/engine/positions";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { resizeAdjustments } from "@/core/importers/opening";
import { addDays, daysBetween } from "@/core/model/dates";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { t } from "@/strings";
import { confirmTransfer, isCreatedSide, isKeptLink, linkMadeBy } from "@/core/transfers";
import { DEFAULT_MAX_DAYS, isOutflowLeg } from "@/core/transfers/match";
import { maturityValue } from "./accrual";
import { rebuildAccrualPrices } from "./book";
import { holdingLife } from "./life";
import { settleClosedRate } from "./scan";
import { termsOf, withTerms } from "./terms";

/** How long before and after the maturity date its credit is looked for: a bank's clock, a holiday, a slow platform. */
export const PAID_OUT_DAYS = { before: 7, after: 90 } as const;
/** How far below the principal (tax deducted, a last charge) and above the maturity value (its last interest) a credit may be. */
const PAID_OUT_RANGE = { low: D("0.9"), high: D("1.1") } as const;

/** What the user holds of it in the account, and what they put in. */
async function heldIn(db: Db, instrumentId: string, accountId: string): Promise<{ units: Dec; cost: Dec }> {
  const own = (await repo.listTransactions(db, { instrumentId }, { limit: 100_000, offset: 0 })).rows;
  const p = buildPositionBook(own).positions().find((x) => x.instrumentId === instrumentId && x.accountId === accountId);
  return { units: p?.quantity ?? ZERO, cost: p?.costNative ?? ZERO };
}

export interface PaidOutCredit {
  credit: Transaction;
  /** Its distance from what the terms pay at maturity. */
  off: Dec;
}

/** The bank credit a row the app wrote was booked from. */
const standsOn = (x: Transaction): string | null => {
  const on = (x.raw as Record<string, unknown> | null)?.standsOn;
  return typeof on === "string" ? on : null;
};

/**
 * The rows a link of the user's already accounts for. A link the app made and nobody kept is not one, nor is one to money
 * leaving the holding's own account: that says where the money came from, not that the holding is over.
 */
async function spokenFor(db: Db, rows: readonly Transaction[], accountId: string): Promise<Set<string>> {
  const byId = new Map(rows.map((x) => [x.id, x]));
  // a credit something was booked from already (another deposit it paid out, a bond's redemption) is spent
  const out = new Set(rows.map(standsOn).filter((id) => id !== null));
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
  const { units, cost } = await heldIn(db, instrumentId, accountId);
  if (units.lte(0)) return [];
  const due = terms.kind === "rd" || terms.unit === "rupee" ? maturityValue(terms) : maturityValue(terms).times(units);
  const [low, high] = [(cost.lt(due) ? cost : due).times(PAID_OUT_RANGE.low), (cost.gt(due) ? cost : due).times(PAID_OUT_RANGE.high)];
  const [from, to] = [addDays(terms.maturityDate, -PAID_OUT_DAYS.before), addDays(terms.maturityDate, PAID_OUT_DAYS.after)];
  const banks = new Set((await repo.listAccounts(db)).filter((a) => a.type === "bank").map((a) => a.id));
  const rows = await repo.allTransactions(db);
  const taken = await spokenFor(db, rows, accountId);
  const day = (x: Transaction) => Math.abs(daysBetween(terms.maturityDate, x.tradeDate));
  return rows
    .filter((x) => banks.has(x.accountId) && x.type === "DEPOSIT" && x.instrumentId === null && !taken.has(x.id) && !isCreatedSide(x) && x.currency === instrument.currency)
    .filter((x) => x.tradeDate >= from && x.tradeDate <= to && x.amount.gte(low) && x.amount.lte(high))
    .map((credit) => ({ credit, off: credit.amount.minus(due).abs() }))
    .sort((a, b) => a.off.comparedTo(b.off) || day(a.credit) - day(b.credit) || a.credit.tradeDate.localeCompare(b.credit.tradeDate) || (a.credit.narration ?? "").localeCompare(b.credit.narration ?? ""));
}

/**
 * The account's own row of the money leaving for the bank, when its statement (or the user) already shows it: the one linked to
 * the credit, else an unlinked one of the same amount within the days a transfer takes, the nearest first. Never another side the
 * app created: that one stands on the credit and gives way to the payout's own row.
 */
async function ownWithdrawal(db: Db, credit: Transaction, accountId: string): Promise<{ row: Transaction; linked: boolean } | null> {
  const links = await db.select().from(transferLinks);
  const partner = links.find((l) => l.inTxnId === credit.id)?.outTxnId;
  const rows = (await repo.listTransactions(db, { accountId }, { limit: 100_000, offset: 0 })).rows.filter((x) => isOutflowLeg(x) && !isCreatedSide(x));
  const linked = rows.find((x) => x.id === partner);
  if (linked) return { row: linked, linked: true };
  const taken = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
  const gap = (x: Transaction) => Math.abs(daysBetween(x.tradeDate, credit.tradeDate));
  const row = rows
    .filter((x) => !taken.has(x.id) && (x.flowClass === null || x.flowClass === "internal") && x.currency === credit.currency && x.amount.eq(credit.amount) && gap(x) <= DEFAULT_MAX_DAYS)
    .sort((a, b) => gap(a) - gap(b) || a.tradeDate.localeCompare(b.tradeDate) || (a.narration ?? "").localeCompare(b.narration ?? ""))[0];
  return row ? { row, linked: false } : null;
}

/**
 * Close what the account holds with the credit that paid it. In the bank's own account the credit itself becomes the closing
 * row, as a closure found in its statement does. Held anywhere else, the closing row goes there, and so does the money leaving
 * for the bank, linked to the credit, unless the account already shows it leaving: no cash is left there and the bank's row stays
 * as printed. What the bank paid then settles the rate and the value ends on that day. `release` undoes the app's own
 * link on the credit, once nothing else refuses.
 */
export async function bookPaidOut(db: Db, input: { instrumentId: string; accountId: string; creditId: string }, release?: () => Promise<unknown>): Promise<void> {
  const [instrument, credit, account] = await Promise.all([repo.getInstrument(db, input.instrumentId), repo.getTransaction(db, input.creditId), repo.getAccount(db, input.accountId)]);
  if (!instrument || !account) throw new Error(t("fixedincome.error.instrumentGone"));
  if (!credit) throw new Error(t("core.errors.notFound.transaction"));
  const name = instrument.name;
  const own = (await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 100_000, offset: 0 })).rows;
  // closed with this very credit already
  if (own.some((x) => x.type === "MATURITY" && (x.id === credit.id || standsOn(x) === credit.id))) return;
  if ((await heldIn(db, instrument.id, account.id)).units.lte(0)) throw new Error(t("fixedincome.error.nothingHeld", { name }));
  if (credit.instrumentId !== null || credit.type !== "DEPOSIT" || credit.currency !== instrument.currency) throw new Error(t("fixedincome.error.creditTaken", { name }));
  if ((await repo.allTransactions(db)).some((x) => standsOn(x) === credit.id)) throw new Error(t("fixedincome.error.creditUsed", { name }));
  const shown = credit.accountId === account.id ? null : await ownWithdrawal(db, credit, account.id);
  if (!shown?.linked) await release?.();
  const [link] = await db.select({ id: transferLinks.id }).from(transferLinks).where(or(eq(transferLinks.outTxnId, credit.id), eq(transferLinks.inTxnId, credit.id)));
  if (link && !shown?.linked) throw new Error(t("fixedincome.error.creditTaken", { name }));
  if (credit.accountId === account.id) {
    await repo.updateTransaction(db, credit.id, { type: "MATURITY", instrumentId: instrument.id, quantity: null, price: null });
  } else {
    // the deposit ended no later than its money left the account
    const on = shown && shown.row.tradeDate < credit.tradeDate ? shown.row.tradeDate : credit.tradeDate;
    // and paid what left it, where the account says so (a charge may have been kept on the way)
    const paid = shown && shown.row.currency === credit.currency ? shown.row.amount : credit.amount;
    const row = { accountId: account.id, tradeDate: on, quantity: null, price: null, amount: paid, fees: ZERO, taxes: ZERO, currency: credit.currency, raw: { standsOn: credit.id, paidOut: true } };
    await repo.createTransaction(db, { ...row, type: "MATURITY", instrumentId: instrument.id, narration: `${name}: matured, paid to the bank on ${credit.tradeDate}` });
    if (!shown?.linked) {
      const out = shown?.row ?? (await repo.createTransaction(db, { ...row, type: "WITHDRAWAL", instrumentId: null, narration: `${name}: maturity money paid to the bank` }));
      await confirmTransfer(db, { fromTxnId: out.id, toTxnId: credit.id, madeBy: "you", reviewed: true });
    }
    await resizeAdjustments(db, account.id, on);
    if (account.type === "broker") await reconstructAfterLedgerChange(db, account.id);
  }
  // the rest of it is held in another account, and was not paid by this credit: its terms stay
  const rows = (await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 100_000, offset: 0 })).rows;
  if (holdingLife(termsOf(instrument), rows, credit.tradeDate) !== "closed") return;
  // paid out, so it did not renew
  const terms = termsOf(instrument);
  if (terms?.autoRenew) {
    const { autoRenew: _renews, ...ended } = terms;
    await repo.updateInstrument(db, instrument.id, { identifiers: withTerms(instrument.identifiers, ended) });
  }
  await settleClosedRate(db, (await repo.getInstrument(db, instrument.id))!);
  await rebuildAccrualPrices(db, (await repo.getInstrument(db, instrument.id))!);
}
