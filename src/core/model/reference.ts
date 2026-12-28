// The reference a source gives a transaction: the number of a demat transfer or an order, a UPI reference, or what the owner
// wrote in the CSV template's own column for it. A movement between two accounts carries it on both of its rows.

import type { Transaction } from "@/core/db/schema";

/** Where a row keeps its reference in `raw`. */
export const REFERENCE_KEY = "moveReference";

/** A shorter one says too little to tell two rows are one movement. */
export const REFERENCE_LENGTH = 8;

/** A row's reference as it is kept; null when its source gives none. */
export function referenceOf(t: Pick<Transaction, "raw">): string | null {
  const v = (t.raw as Record<string, unknown> | null)?.[REFERENCE_KEY];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}
