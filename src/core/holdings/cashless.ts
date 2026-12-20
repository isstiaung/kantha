// Accounts that hold things, not money: a bank locker of gold coins, jewellery at home.
//
// A purchase recorded in such an account (BUY) takes its cost out of the account's own cash, which it never holds: the money
// came from a bank or from before the records begin. So every purchase gets a companion row of that money arriving from
// outside on the same day (a DEPOSIT of what the purchase cost, fees and taxes included), and every sale a companion row of
// the proceeds leaving (a WITHDRAWAL). The account's cash stays at zero, the holding keeps its cost and purchase date, and a
// sale still realises its gain. A companion can be paired with the bank's own row as a transfer like any other. Companions
// follow their purchase or sale: created, updated or removed whenever this runs (after an edit on the Transactions page, an
// import or a deleted import, and on every open). A companion keeps its transfer link when its purchase changes; while the
// link's two legs carry different money, Transfers and Reconcile list it as doubtful.
//
// Bond and FD platforms follow the same rule for their purchases and sales: their reports show the bond arriving
// in kind (a DEPOSIT or OPENING_BALANCE with units, which needs no money) and a sale's proceeds going to the bank, never staying
// on the platform. So a SELL there gets its WITHDRAWAL, which pairs with the bank's credit, and a BUY its DEPOSIT. Only trades:
// a platform's charges and everything else it records are left as they are.
//
// A platform's purchase the account's own money covers is paid from it: the bank's payment to the platform already
// arrived there as the other side of the bank's row, and a deposit entered by hand is bought with it. Purchases are taken
// in date order; one that the account's cash on its day covers (companions aside, earlier covered purchases paid) gets no
// companion, and one it does not cover is paid from outside as before. A companion already paired with a bank row is that
// purchase's money and stays.

import type { Db } from "@/core/db/drizzle";
import type { Transaction } from "@/core/db/schema";
import { buildPositions } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import type { AccountType } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { forgetKeptLink, unlinkTransfer } from "@/core/transfers";
import { transferLinks } from "@/core/db/schema";
import { eq, or } from "drizzle-orm";

/** Account types that hold things, never cash. */
export const CASHLESS_ACCOUNT_TYPES: ReadonlySet<AccountType> = new Set(["physical", "property"]);
/** Account types whose purchases are paid from outside and whose sales' proceeds leave: the cashless ones, bond and FD platforms, fund folios. */
/**
 * A set of fund folios is one of the last: a purchase is paid by the bank and a redemption paid to it, so a BUY gets the
 * money arriving and a SELL its proceeds leaving, each pairing with the bank's own row. A reinvested payout buys its units with
 * the payout the account holds that day.
 */
export const TRADES_SETTLED_OUTSIDE_TYPES: ReadonlySet<AccountType> = new Set([...CASHLESS_ACCOUNT_TYPES, "bond_platform", "fd_platform", "mf_folio_set"]);

const companionOf = (t: Transaction): string | null => {
  const v = (t.raw as Record<string, unknown> | null)?.cashless;
  return typeof v === "string" ? v : null;
};

/** A rupee of rounding between a payment and the purchase it paid for is not a shortfall. */
const COVER_TOLERANCE = D("0.01");

/**
 * The purchases of a platform account that the money already in it pays for. Cash is the account's own rows without
 * companions; purchases in date order, each one covered when the cash on its day, after it and the covered ones before it,
 * is not short. A purchase whose companion is paired with a bank row keeps it: that pairing is its money.
 */
async function purchasesPaidFromOwnCash(db: Db, rows: readonly Transaction[], sources: readonly Transaction[], companions: ReadonlyMap<string, Transaction>): Promise<Set<string>> {
  const covered = new Set<string>();
  const buys = sources.filter((t) => t.type === "BUY").sort((x, y) => (x.tradeDate < y.tradeDate ? -1 : x.tradeDate > y.tradeDate ? 1 : x.createdAt < y.createdAt ? -1 : 1));
  if (buys.length === 0) return covered;
  const paired = new Set<string>();
  for (const b of buys) {
    const c = companions.get(b.id);
    if (!c) continue;
    const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, c.id), eq(transferLinks.inTxnId, c.id)));
    if (link) paired.add(b.id);
  }
  // what the account itself holds: its rows without companions, without sales (their proceeds leave) and without the purchases
  // paid from outside; a purchase counts once it is being judged or has been found covered
  const traded = new Set(sources.map((t) => t.id));
  const pending = new Set<string>();
  const own = () => rows.filter((t) => !companionOf(t) && (!traded.has(t.id) || (t.type === "BUY" && (covered.has(t.id) || pending.has(t.id)))));
  for (const b of buys) {
    if (paired.has(b.id)) continue;
    pending.add(b.id);
    const cash = buildPositions(own(), b.tradeDate).find((p) => p.instrumentId === null && p.currency === b.currency)?.quantity ?? ZERO;
    pending.delete(b.id);
    if (cash.gte(COVER_TOLERANCE.neg())) covered.add(b.id);
  }
  return covered;
}

/** Bring every cashless account's companions in line with its purchases and sales; returns how many rows changed. */
export async function balanceCashlessAccounts(db: Db, accountId?: string): Promise<number> {
  const accounts = (await repo.listAccounts(db)).filter((a) => TRADES_SETTLED_OUTSIDE_TYPES.has(a.type) && (!accountId || a.id === accountId));
  let changed = 0;
  // a money row whose trade's hash has changed is renamed in two steps: first out of the way, under a name nothing else can
  // have, then (below) to its new one. Renamed one at a time, the first of two trades whose hashes changed places would meet
  // the other's old name under the unique index
  const settledOutside = new Set(accounts.map((a) => a.id));
  const all = (await repo.allTransactions(db)).filter((t) => settledOutside.has(t.accountId));
  const hashOf = new Map(all.map((t) => [t.id, t.sourceRowHash]));
  for (const c of all) {
    const of = companionOf(c);
    if (!of || !c.sourceRowHash) continue;
    const tradeHash = hashOf.get(of);
    if (tradeHash && c.sourceRowHash !== `cashless:${tradeHash}`) await repo.updateTransaction(db, c.id, { sourceRowHash: `cashless-moving:${c.id}` });
  }
  for (const a of accounts) {
    const rows = (await repo.listTransactions(db, { accountId: a.id }, { limit: 1_000_000, offset: 0 })).rows;
    const companions = new Map<string, Transaction>();
    for (const t of rows) {
      const of = companionOf(t);
      if (of) companions.set(of, t);
    }
    // a fund event's payout writes its own money leaving
    // a fee or tax charged here (locker rent, a duty the registrar prints on its own) is paid from outside too, like a purchase
    // (a platform's own charges are not: only an account that holds no money at all has its charges paid from outside; a set
    // of fund folios is one)
    const charges = CASHLESS_ACCOUNT_TYPES.has(a.type) || a.type === "mf_folio_set";
    let sources = rows.filter((t) => (t.type === "BUY" || t.type === "SELL" || (charges && (t.type === "FEE" || t.type === "TAX") && (t.quantity === null || t.quantity.isZero()))) && !companionOf(t) && (t.raw as Record<string, unknown> | null)?.fundEvent === undefined);
    sources = sources.filter((t) => !((t.type === "FEE" || t.type === "TAX") && t.amount.isZero()));
    // a switch between two schemes of the account moves no money in or out of it: what the one side brought paid for the other
    // (only when the two sides carry the same money; else each is settled outside as before)
    const switched = new Map<string, Transaction[]>();
    for (const t of sources) if ((t.type === "BUY" || t.type === "SELL") && t.groupId?.startsWith("switch:")) switched.set(t.groupId, [...(switched.get(t.groupId) ?? []), t]);
    const within = new Set<string>();
    for (const legs of switched.values()) {
      if (!legs.some((t) => t.type === "BUY") || !legs.some((t) => t.type === "SELL")) continue;
      const net = legs.reduce((sum, t) => (t.type === "SELL" ? sum.plus(t.amount).minus(t.fees).minus(t.taxes) : sum.minus(t.amount).minus(t.fees).minus(t.taxes)), ZERO);
      if (net.abs().lte(COVER_TOLERANCE)) for (const t of legs) within.add(t.id);
    }
    if (within.size > 0) sources = sources.filter((t) => !within.has(t.id));
    // a platform's purchase its own cash covers needs no money from outside
    if (!CASHLESS_ACCOUNT_TYPES.has(a.type)) {
      const covered = await purchasesPaidFromOwnCash(db, rows, sources, companions);
      if (covered.size > 0) sources = sources.filter((t) => !covered.has(t.id));
    }
    const wanted = new Set(sources.map((t) => t.id));
    // companions whose purchase or sale is gone
    for (const [of, c] of companions) {
      if (wanted.has(of)) continue;
      const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, c.id), eq(transferLinks.inTxnId, c.id)));
      if (link) await unlinkTransfer(db, link.id);
      await repo.deleteTransaction(db, c.id);
      changed++;
    }
    for (const s of sources) {
      const charge = s.type === "FEE" || s.type === "TAX";
      // a charge given back (a reversed duty is printed negative) leaves as a sale's proceeds do
      const buy = s.type === "BUY" || (charge && s.amount.gt(0));
      const amount = charge ? s.amount.abs() : buy ? s.amount.plus(s.fees).plus(s.taxes) : s.amount.minus(s.fees).minus(s.taxes);
      const type = buy ? "DEPOSIT" : "WITHDRAWAL";
      // the money row is named after its trade's own import hash, so what the user decided about it (a pair unlinked)
      // holds when the statement is deleted and imported again
      const identity = s.sourceRowHash ? `cashless:${s.sourceRowHash}` : null;
      const narration = charge ? (buy ? `Paid from outside this account for the charge on ${s.tradeDate}` : `A charge given back on ${s.tradeDate} leaves this account`) : buy ? `Paid from outside this account for the purchase on ${s.tradeDate}` : `Proceeds of the sale on ${s.tradeDate} leave this account`;
      const c = companions.get(s.id);
      if (!c) {
        await repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: s.tradeDate, quantity: null, price: null, amount, fees: ZERO, taxes: ZERO, currency: s.currency, narration, raw: { cashless: s.id }, sourceRowHash: identity });
        changed++;
        continue;
      }
      if (identity && c.sourceRowHash !== identity) await repo.updateTransaction(db, c.id, { sourceRowHash: identity });
      if (c.type !== type || !c.amount.eq(amount) || c.tradeDate !== s.tradeDate || c.currency !== s.currency) {
        // a link to the bank's payment stays: when the money changed (not a date alone), a link the user kept is looked at again,
        // and Transfers and Reconcile list it as doubtful while its two legs carry different money, so the difference is
        // the user's to settle rather than lost inside an internal movement or dropped with their link
        if (c.type !== type || !c.amount.eq(amount) || c.currency !== s.currency) {
          const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, c.id), eq(transferLinks.inTxnId, c.id)));
          if (link) await forgetKeptLink(db, link.id);
        }
        await repo.updateTransaction(db, c.id, { type, amount, tradeDate: s.tradeDate, currency: s.currency, narration });
        changed++;
      }
    }
  }
  return changed;
}
