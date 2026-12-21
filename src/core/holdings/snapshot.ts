// A statement that lists every holding of an account on a day (a depository CAS): whatever the ledger holds there that
// day and the statement does not list was not held. Recorded at zero, the difference shows on Reconcile (a fund wound up,
// a share extinguished, a bond the ledger thinks matured) instead of passing unchecked.

import type { Transaction } from "@/core/db/schema";
import { buildPositionBook } from "@/core/engine/positions";
import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { settlementDay } from "@/core/reconcile/exchangeHolidays";

/**
 * A buy or sell made on or before `date` that settles after it: a depository statement "as on" `date` has not seen it. A
 * trade settles one settlement day later (two before 27 Jan 2023), past weekends, exchange holidays and days the clearing
 * house does not settle, the rule Reconcile reads a statement by.
 */
export const unsettledOn = (t: Transaction, date: IsoDate, exchange = true): boolean =>
  (t.type === "BUY" || t.type === "SELL") && t.tradeDate <= date && (exchange ? settlementDay(t.tradeDate) > date : t.tradeDate === date);

/** Units in a broker's demat settle through the exchange; a fund folio's are allotted at the purchase day's NAV, so only a
 * purchase on the day itself is not yet held. */
export const settlesOnExchange = (accountType: string | undefined): boolean => accountType === "broker";

/** The instruments an account holds in demat, settled, on `date` that a complete statement of that day does not list. */
export function absentFromSnapshot(txns: readonly Transaction[], accountId: string, date: IsoDate, listed: ReadonlySet<string>): { instrumentId: string; quantity: Dec }[] {
  // money in the broker's overnight fund is not in the demat account: a statement of the demat says nothing about it
  const outsideDemat = new Set(txns.filter((t) => t.accountId === accountId && (t.raw as Record<string, unknown> | null)?.overnight !== undefined).map((t) => t.instrumentId));
  return buildPositionBook(txns.filter((t) => t.accountId === accountId && !unsettledOn(t, date)), date)
    .positions()
    .filter((p) => p.instrumentId !== null && p.quantity.gt(0) && !listed.has(p.instrumentId) && !outsideDemat.has(p.instrumentId))
    .map((p) => ({ instrumentId: p.instrumentId!, quantity: p.quantity }));
}
