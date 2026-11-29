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

import type { Db } from "@/core/db/drizzle";
import type { Transaction } from "@/core/db/schema";
import { ZERO } from "@/core/model/decimal";
import type { AccountType } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { forgetKeptLink, unlinkTransfer } from "@/core/transfers";
import { transferLinks } from "@/core/db/schema";
import { eq, or } from "drizzle-orm";

/** Account types that hold things, never cash. */
export const CASHLESS_ACCOUNT_TYPES: ReadonlySet<AccountType> = new Set(["physical", "property"]);
/** Account types whose purchases are paid from outside and whose sales' proceeds leave: the cashless ones, and bond and FD platforms. */
export const TRADES_SETTLED_OUTSIDE_TYPES: ReadonlySet<AccountType> = new Set([...CASHLESS_ACCOUNT_TYPES, "bond_platform", "fd_platform"]);

const companionOf = (t: Transaction): string | null => {
  const v = (t.raw as Record<string, unknown> | null)?.cashless;
  return typeof v === "string" ? v : null;
};

/** Bring every cashless account's companions in line with its purchases and sales; returns how many rows changed. */
export async function balanceCashlessAccounts(db: Db, accountId?: string): Promise<number> {
  const accounts = (await repo.listAccounts(db)).filter((a) => TRADES_SETTLED_OUTSIDE_TYPES.has(a.type) && (!accountId || a.id === accountId));
  let changed = 0;
  for (const a of accounts) {
    const rows = (await repo.listTransactions(db, { accountId: a.id }, { limit: 1_000_000, offset: 0 })).rows;
    const companions = new Map<string, Transaction>();
    for (const t of rows) {
      const of = companionOf(t);
      if (of) companions.set(of, t);
    }
    // a fund event's payout writes its own money leaving
    // a fee or tax charged here (locker rent) is paid from outside too, like a purchase
    // (a platform's own charges are not: only an account that holds no money at all has its charges paid from outside)
    const charges = CASHLESS_ACCOUNT_TYPES.has(a.type);
    const sources = rows.filter((t) => (t.type === "BUY" || t.type === "SELL" || (charges && (t.type === "FEE" || t.type === "TAX") && (t.quantity === null || t.quantity.isZero()))) && !companionOf(t) && (t.raw as Record<string, unknown> | null)?.fundEvent === undefined);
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
      const buy = s.type === "BUY" || charge;
      const amount = charge ? s.amount : buy ? s.amount.plus(s.fees).plus(s.taxes) : s.amount.minus(s.fees).minus(s.taxes);
      const type = buy ? "DEPOSIT" : "WITHDRAWAL";
      const narration = charge ? `Paid from outside this account for the charge on ${s.tradeDate}` : buy ? `Paid from outside this account for the purchase on ${s.tradeDate}` : `Proceeds of the sale on ${s.tradeDate} leave this account`;
      const c = companions.get(s.id);
      if (!c) {
        await repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: s.tradeDate, quantity: null, price: null, amount, fees: ZERO, taxes: ZERO, currency: s.currency, narration, raw: { cashless: s.id } });
        changed++;
      } else if (c.type !== type || !c.amount.eq(amount) || c.tradeDate !== s.tradeDate || c.currency !== s.currency) {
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
