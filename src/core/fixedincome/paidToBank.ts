// The mark on a bank credit that the app typed as a holding's interest from the holding's own terms. Its own
// module, with no imports of the rules, so that the rules that must tell such a row from one a report attributed can read it.

import type { Transaction } from "@/core/db/schema";

/** `raw` key on a bank row typed this way: the holding's instrument id. */
export const PAYOUT_MARK = "payoutOf";

/** Whether the row carries the mark at all (typed by the rule, whatever has been done to it since). */
export function carriesPayoutMark(t: Pick<Transaction, "raw">): boolean {
  return typeof (t.raw as Record<string, unknown> | null)?.[PAYOUT_MARK] === "string";
}

/** A row the rule typed and nobody has changed since. */
export function isPayoutRow(t: Pick<Transaction, "raw" | "type" | "instrumentId">): boolean {
  return carriesPayoutMark(t) && t.type === "INTEREST" && t.instrumentId === (t.raw as Record<string, unknown>)[PAYOUT_MARK];
}
