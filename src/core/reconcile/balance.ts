// One rule for what a balance checkpoint compares to, shared by Reconcile and by the plugs that
// make the ledger read what the statement says: cash in that currency, read as amount owed on a liability.

import type { Account, Transaction } from "@/core/db/schema";
import { cashKey, PositionBook, sortTransactions } from "@/core/engine/positions";
import { ACCOUNT_STEPS } from "@/core/importers/accountSteps";
import type { IsoDate } from "@/core/model/dates";
import { ZERO, type Dec } from "@/core/model/decimal";
import { LIABILITY_ACCOUNT_TYPES } from "@/core/model/enums";

export function ledgerBalance(book: PositionBook, account: Pick<Account, "id" | "type">, currency: string, symbolOf: SymbolOf): Dec {
  const v = heldIn(book, account, currency, symbolOf);
  return LIABILITY_ACCOUNT_TYPES.has(account.type) ? v.neg() : v;
}

type SymbolOf = (instrumentId: string) => string | null | undefined;

/** What a printed balance counts, before a liability's is read as amount owed: the cash in that currency. */
const heldIn = (book: PositionBook, account: Pick<Account, "id" | "type">, currency: string, symbolOf: SymbolOf): Dec =>
  ACCOUNT_STEPS.reduce((sum, step) => sum.plus(step.balance?.(book, account, currency, symbolOf) ?? ZERO), book.get(cashKey(account.id, currency))?.quantity ?? ZERO);

/** `ledgerBalance` on any day, for reading one account on many days (`balanceReader`). */
export interface BalanceReader {
  /**
   * `ledgerBalance(buildPositionBook(rows, date), account, currency, symbolOf)`, with `cash` more cash in that currency on the
   * account's own basis before it is read (a plug the rows do not hold: the reader's caller sizes plugs over rows that stay put).
   */
  at(currency: string, date: IsoDate, cash?: Dec): Dec;
}

/**
 * One account's rows walked once in ledger order, the balance taken at the end of each of their days: the same figure as
 * building the book up to that day for every day asked (`buildPositionBook` applies the rows dated on/before it, in this order),
 * without sorting and applying the account's whole history again for each one.
 */
export function balanceReader(rows: readonly Transaction[], account: Pick<Account, "id" | "type">, symbolOf: SymbolOf): BalanceReader {
  const sorted = sortTransactions(rows);
  const series = new Map<string, { days: IsoDate[]; held: Dec[] }>();
  const empty = (currency: string) => heldIn(new PositionBook(), account, currency, symbolOf);
  const seriesOf = (currency: string) => {
    let s = series.get(currency);
    if (s) return s;
    s = { days: [], held: [] };
    const book = new PositionBook();
    for (let i = 0; i < sorted.length; ) {
      const day = sorted[i]!.tradeDate;
      while (i < sorted.length && sorted[i]!.tradeDate === day) book.apply(sorted[i++]!);
      s.days.push(day);
      s.held.push(heldIn(book, account, currency, symbolOf));
    }
    series.set(currency, s);
    return s;
  };
  return {
    at(currency, date, cash) {
      const s = seriesOf(currency);
      // the last day on/before `date`
      let lo = 0;
      let hi = s.days.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (s.days[mid]! <= date) lo = mid + 1;
        else hi = mid;
      }
      const held = lo === 0 ? empty(currency) : s.held[lo - 1]!;
      const v = cash === undefined ? held : held.plus(cash);
      return LIABILITY_ACCOUNT_TYPES.has(account.type) ? v.neg() : v;
    },
  };
}

/** The cash plug that makes the account read `statement`, given what it reads without the plug. */
export function plugToReach(account: Pick<Account, "type">, statement: Dec, ledgerWithout: Dec): Dec {
  const d = statement.minus(ledgerWithout);
  return LIABILITY_ACCOUNT_TYPES.has(account.type) ? d.neg() : d;
}

/** A bank leg paid to or from the fund rails (BSE StAR MF through the clearing corporation; ICCL also inside a payment handle, "ZERODHA.RZPICCL.BRK"): a fund purchase or redemption that never touches a broker's trading ledger. */
// Zerodha moved Coin from ICCL to NSE in 2026: "UPI-NSE ZERODHA COINS-ZERODHA.NSEINVEST.BRK@…"
// A fund order paid by netbanking goes to BSE's own page through a gateway: "<ref>/RAZPBSEINDIACOM"
export const FUND_RAIL_RE = /ICCL|INDIAN CLEARING|BSE ?STAR|BSELIMITED|BSE LIMITED|BSECLEAR|BSE LTD|BSE ?INDIA|\bMFSS\b|NSEINVEST|ZERODHA COINS?\b/i;

/**
 * Money of a broker account that is in the fund rails on `date`: paid from the bank for a fund purchase not yet
 * allotted, or a redemption sold but not yet paid out to the bank. It is the owner's money (net worth counts it with the
 * account's cash), but the broker's trading ledger never holds it, so a trading-ledger balance (a Tax P&L's year-end balance)
 * is compared with cash less this. Rail deposits (the other side of a bank debit naming the rails) fill it; fund purchases
 * draw on it first; a fund sale whose proceeds left by a rail withdrawal within a week (or one paired with its bank credit) passes through it.
 */
export function fundRailFloat(rows: readonly Transaction[], date: string, legNarration: (txnId: string) => string | null | undefined, isFund: (instrumentId: string) => boolean, inFundOffer: (instrumentId: string) => boolean = () => false): Dec {
  const sorted = [...rows].filter((t) => t.tradeDate <= date).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || (a.type === "DEPOSIT" ? -1 : b.type === "DEPOSIT" ? 1 : 0));
  const raw = (t: Transaction) => (t.raw as Record<string, unknown> | null) ?? {};
  const railLeg = (t: Transaction) => {
    const m = raw(t).mirrorOf;
    // by its narration, or by the fund units it paid for where the bank's narration names no rail
    return typeof m === "string" && (raw(t).paysForFunds === true || FUND_RAIL_RE.test(legNarration(m) ?? ""));
  };
  const railOut = rows.filter((t) => t.type === "WITHDRAWAL" && t.instrumentId === null && (railLeg(t) || raw(t).settlement === "redemption_to_bank"));
  const usedOut = new Set<string>();
  const saleToRail = new Set<string>();
  // the broker's overnight fund is bought from and redeemed into the trading ledger, never through the fund rails
  const overnight = (t: Transaction) => raw(t).overnight !== undefined || raw(t).overnightOf !== undefined;
  for (const s of rows.filter((t) => t.type === "SELL" && t.instrumentId && isFund(t.instrumentId) && !overnight(t)).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate))) {
    const p = s.amount.minus(s.fees).minus(s.taxes);
    const tol = p.times("0.00002").plus("0.03").gt("0.05") ? p.times("0.00002").plus("0.03") : ZERO.plus("0.05");
    const last = new Date(Date.parse(`${s.tradeDate}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
    const w = railOut.find((x) => !usedOut.has(x.id) && x.tradeDate >= s.tradeDate && x.tradeDate <= last && x.amount.minus(p).abs().lte(tol));
    if (w) {
      usedOut.add(w.id);
      saleToRail.add(s.id);
    }
  }
  let r = ZERO;
  for (const t of sorted) {
    if (t.type === "DEPOSIT" && t.instrumentId === null && railLeg(t)) r = r.plus(t.amount);
    // a fund bought through Coin is paid from the rails; so is an ETF or fund no exchange tradebook lists, known only from the broker's
    // sold lot on its own entry day (bought in its new fund offer through Coin): `inFundOffer` says which instruments can be
    else if (overnight(t)) continue;
    else if (t.type === "BUY" && t.instrumentId && (isFund(t.instrumentId) || (raw(t).reconstructed === "tradewise_exit" && inFundOffer(t.instrumentId)))) {
      const cost = t.amount.plus(t.fees).plus(t.taxes);
      r = r.minus(r.lt(cost) ? r : cost);
    } else if (t.type === "SELL" && saleToRail.has(t.id)) r = r.plus(t.amount.minus(t.fees).minus(t.taxes));
    else if (usedOut.has(t.id)) r = r.minus(t.amount);
    else if (t.type === "TAX" && raw(t).settlement === "redemption_to_bank") r = r.minus(t.amount);
  }
  return r.lt(0) ? ZERO : r;
}
