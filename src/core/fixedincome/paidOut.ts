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

/**
 * The rows a link of the user's already accounts for. A link the app made and nobody kept is not one, nor is another side
 * created in the holding's own account: that says where the money came from, not that the holding is over.
 */
async function spokenFor(db: Db, rows: readonly Transaction[], accountId: string): Promise<Set<string>> {
  const byId = new Map(rows.map((x) => [x.id, x]));
  const out = new Set<string>();
  for (const link of await db.select().from(transferLinks)) {
    const created = [byId.get(link.outTxnId), byId.get(link.inTxnId)].find((x) => x && isCreatedSide(x));
    if (created?.accountId === accountId) continue;
    if (linkMadeBy(link, created !== undefined) === "app" && !(await isKeptLink(db, link))) continue;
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
 * Close what the account holds with the credit that paid it. In the bank's own account the credit itself becomes the closing
 * row, as a closure found in its statement does. Held anywhere else, the closing row goes there, and so does the money leaving
 * for the bank, linked to the credit: no cash is left there and the bank's row stays as printed. What the bank paid then settles
 * the rate and the value ends on that day. `release` undoes the app's own link on the credit, once nothing else refuses.
 */
export async function bookPaidOut(db: Db, input: { instrumentId: string; accountId: string; creditId: string }, release?: () => Promise<unknown>): Promise<void> {
  const [instrument, credit, account] = await Promise.all([repo.getInstrument(db, input.instrumentId), repo.getTransaction(db, input.creditId), repo.getAccount(db, input.accountId)]);
  if (!instrument || !account) throw new Error(t("fixedincome.error.instrumentGone"));
  if (!credit) throw new Error(t("core.errors.notFound.transaction"));
  const name = instrument.name;
  const own = (await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 100_000, offset: 0 })).rows;
  // closed with this very credit already
  if (own.some((x) => x.type === "MATURITY" && (x.id === credit.id || (x.raw as Record<string, unknown> | null)?.standsOn === credit.id))) return;
  if ((await heldIn(db, instrument.id, account.id)).units.lte(0)) throw new Error(t("fixedincome.error.nothingHeld", { name }));
  if (credit.instrumentId !== null || credit.type !== "DEPOSIT" || credit.currency !== instrument.currency) throw new Error(t("fixedincome.error.creditTaken", { name }));
  await release?.();
  const [link] = await db.select({ id: transferLinks.id }).from(transferLinks).where(or(eq(transferLinks.outTxnId, credit.id), eq(transferLinks.inTxnId, credit.id)));
  if (link) throw new Error(t("fixedincome.error.creditTaken", { name }));
  if (credit.accountId === account.id) {
    await repo.updateTransaction(db, credit.id, { type: "MATURITY", instrumentId: instrument.id, quantity: null, price: null });
  } else {
    const row = { accountId: account.id, tradeDate: credit.tradeDate, quantity: null, price: null, amount: credit.amount, fees: ZERO, taxes: ZERO, currency: credit.currency, raw: { standsOn: credit.id, paidOut: true } };
    await repo.createTransaction(db, { ...row, type: "MATURITY", instrumentId: instrument.id, narration: `${name}: matured, paid to the bank on ${credit.tradeDate}` });
    const out = await repo.createTransaction(db, { ...row, type: "WITHDRAWAL", instrumentId: null, narration: `${name}: maturity money paid to the bank` });
    await confirmTransfer(db, { fromTxnId: out.id, toTxnId: credit.id, madeBy: "you", reviewed: true });
    await resizeAdjustments(db, account.id, credit.tradeDate);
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
