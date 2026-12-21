// The owner's marks on payers: income or not, kept under the payer's name as the bank prints it, so they hold on a replay.

import type { Db } from "@/core/db/drizzle";
import { getSetting, setSetting } from "@/core/repo/settings";
import type { PayerMark, PayerMarks } from "./payers";

export const PAYER_MARKS_KEY = "cashflow.payers";

export async function payerMarks(db: Db): Promise<PayerMarks> {
  return (await getSetting<PayerMarks>(db, PAYER_MARKS_KEY)) ?? {};
}

/** Marks every given form of a payer's name; null leaves it to the app's own reading again. */
export async function setPayerMark(db: Db, keys: readonly string[], mark: PayerMark | null): Promise<void> {
  const next: Record<string, PayerMark> = { ...(await payerMarks(db)) };
  for (const k of keys) {
    if (mark === null) delete next[k];
    else next[k] = mark;
  }
  await setSetting(db, PAYER_MARKS_KEY, next);
}
