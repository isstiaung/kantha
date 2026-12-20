// The mark on a bank credit that the app typed as a holding's interest from the holding's own terms. Its own
// module, with no imports of the rules, so that the rules that must tell such a row from one a report attributed can read it.

import type { Transaction } from "@/core/db/schema";

/** `raw` key on a bank row typed this way: the holding's instrument id. */
export const PAYOUT_MARK = "payoutOf";

/** `raw` key on such a row: the amount the bank printed (what arrived), so the row can be given back exactly as printed. */
export const PAYOUT_PRINTED = "payoutPrinted";
/** `raw` key on such a row that the bank's own type rule had read as interest before (a preset's "FD INT"): its type then. */
export const PAYOUT_PRIOR_TYPE = "payoutPriorType";

/** The type a typed row goes back to when it is no longer a holding's interest: a plain deposit, or the interest the bank's rule read. */
export function printedTypeOf(t: Pick<Transaction, "raw">): "DEPOSIT" | "INTEREST" {
  return (t.raw as Record<string, unknown> | null)?.[PAYOUT_PRIOR_TYPE] === "INTEREST" ? "INTEREST" : "DEPOSIT";
}

/** Whether the row carries the mark at all (typed by the rule, whatever has been done to it since). */
export function carriesPayoutMark(t: Pick<Transaction, "raw">): boolean {
  return typeof (t.raw as Record<string, unknown> | null)?.[PAYOUT_MARK] === "string";
}

/** A row the rule typed and nobody has changed since. */
export function isPayoutRow(t: Pick<Transaction, "raw" | "type" | "instrumentId">): boolean {
  return carriesPayoutMark(t) && t.type === "INTEREST" && t.instrumentId === (t.raw as Record<string, unknown>)[PAYOUT_MARK];
}
