// Where a Dashboard item that needs attention is put right. Pure: no DOM.
import type { Instrument } from "@/core/db/schema";
import { valuedByEstimates } from "@/core/engine/market";
import type { ValuedPosition } from "@/core/engine/valuation";
import { termsOf } from "@/core/fixedincome/terms";
import { focusOn, type FocusState } from "@/app/focusRow";
import { fxPair } from "@/features/market/fxPair";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";

/** Where an item that needs attention is put right: the page, and what it is passed to land on the row. */
export type Lead = { to: string; state?: FocusState | TransactionsRowsState };

/**
 * Where a holding with no price, or an old one, is put right: the page Reconcile leads to for the same trouble. A price is
 * entered on Market data, at the holding's line; a holding valued by an estimate the owner gives is given one on Accounts; an
 * FD whose interest stopped being added is seen to on Fixed income once it has matured, and on Instruments before; a balance
 * in a currency with an old exchange rate is about that rate on Market data, and one with no rate at all has no line there
 * yet; an account valued as a whole is given its value on Accounts.
 */
export function leadOf(v: ValuedPosition, instrument: Pick<Instrument, "kind" | "identifiers" | "priceSource"> | undefined, today: string): Lead {
  if (v.accountLevel) return { to: "/accounts", state: focusOn(v.position.accountId) };
  if (v.position.instrumentId === null || (v.fxStale && !v.unpriced && !v.atCost)) return v.fxDate === null ? { to: "/market" } : { to: "/market", state: focusOn(fxPair(v.currency, "INR")) };
  if (valuedByEstimates(instrument?.kind)) return { to: "/accounts", state: focusOn(v.position.accountId) };
  if (instrument?.priceSource === "accrual") {
    const matures = termsOf(instrument)?.maturityDate;
    return { to: matures !== undefined && matures !== null && matures < today ? "/fixed-income" : "/instruments", state: focusOn(v.position.instrumentId) };
  }
  return { to: "/market", state: focusOn(v.position.instrumentId) };
}
