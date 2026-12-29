// The owner's marks on payers: income or not, kept under the payer's name as the bank prints it, so they hold on a replay.
//
// "own" is said of anyone, not of payers alone: an own account or investment that is not in the app. Spending says
// it of a party under the forms of the name it reads (a card's merchant, "=Brand" for a company known under several names,
// "@handle" where a bank prints only that); a payer's own key is letters and digits, so the kinds never mix. One name may be
// both a payer and a payee, so Spending's word is kept beside the payer's mark (`asPaid`), and neither replaces the other.

import type { Db } from "@/core/db/drizzle";
import { getSetting, setSetting } from "@/core/repo/settings";
import { asPaid, type CreditMark, type CreditMarks, type PayerMark, type PayerMarks } from "./payers";

export const PAYER_MARKS_KEY = "cashflow.payers";

export async function payerMarks(db: Db): Promise<PayerMarks> {
  return (await getSetting<PayerMarks>(db, PAYER_MARKS_KEY)) ?? {};
}

/**
 * Marks every given form of a payer's name; null leaves it to the app's own reading again. `saidOnSpending`: the forms whose
 * mark is Spending's word from when the two were kept as one; it is kept beside the new mark.
 */
export async function setPayerMark(db: Db, keys: readonly string[], mark: PayerMark | null, saidOnSpending: readonly string[] = []): Promise<void> {
  const next: Record<string, PayerMark> = { ...(await payerMarks(db)) };
  for (const k of saidOnSpending) next[asPaid(k)] = "own";
  for (const k of keys) {
    if (mark === null) delete next[k];
    else next[k] = mark;
  }
  await setSetting(db, PAYER_MARKS_KEY, next);
}

/**
 * Says of every given form of a party's name, on Spending, that it is the owner's own account or investment that is not in the
 * app. What the name's payer is marked as stays. `false` takes back every word that it is one, a payer's mark of the same too.
 */
export async function setPaidOwn(db: Db, keys: readonly string[], own: boolean): Promise<void> {
  const next: Record<string, PayerMark> = { ...(await payerMarks(db)) };
  for (const k of keys) {
    if (own) next[asPaid(k)] = "own";
    else {
      delete next[asPaid(k)];
      if (next[k] === "own") delete next[k];
    }
  }
  await setSetting(db, PAYER_MARKS_KEY, next);
}

export const CREDIT_MARKS_KEY = "cashflow.credits";

/** The owner's marks on single credits, each under its payer, day and amount (`creditKey`). */
export async function creditMarks(db: Db): Promise<CreditMarks> {
  const stored = (await getSetting<Record<string, unknown>>(db, CREDIT_MARKS_KEY)) ?? {};
  return Object.fromEntries(Object.entries(stored).filter((e): e is [string, CreditMark] => e[1] === "pay" || e[1] === "back"));
}

/** Marks one credit; null leaves it to what its payer counts as again. */
export async function setCreditMark(db: Db, key: string, mark: CreditMark | null): Promise<void> {
  const next: Record<string, CreditMark> = { ...(await creditMarks(db)) };
  if (mark === null) delete next[key];
  else next[key] = mark;
  await setSetting(db, CREDIT_MARKS_KEY, next);
}
