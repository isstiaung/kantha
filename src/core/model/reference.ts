// The reference a source gives a transaction: the number of a demat transfer or an order, a UPI reference, or what the owner
// wrote in the CSV template's own column for it. A movement between two accounts carries it on both of its rows.

import type { Transaction } from "@/core/db/schema";

/** Where a row keeps its reference in `raw`, the word before it in the row's identity, and what of two references is compared. */
export const REFERENCE: Readonly<{ key: string; prefix: string; compared: (reference: string) => string }> = {
  key: "moveReference",
  prefix: "ref",
  compared: (reference) => reference.trim().toLowerCase(),
};

/** A shorter one says too little to tell two rows are one movement. */
export const REFERENCE_LENGTH = 8;

/** A row's reference as it is kept; null when its source gives none. */
export function referenceOf(t: Pick<Transaction, "raw">): string | null {
  const v = (t.raw as Record<string, unknown> | null)?.[REFERENCE.key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}
