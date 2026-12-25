// The owner's filing of a party under a category, kept under the party's name as statements print it, so it holds on a replay.
//
// A party that is no spending at all, the owner's own account or investment that is not in the app, is not kept here:
// it is Cash flow's mark of an own account (cashflow/marks.ts, "own"), under the same names, so that saying it on Spending
// and saying it of a payer on Cash flow are one thing. `setOwnParty` writes that mark.

import type { Db } from "@/core/db/drizzle";
import { setPayerMark } from "@/core/cashflow/marks";
import { getSetting, setSetting } from "@/core/repo/settings";
import { isSpendCategory, type SpendCategory } from "./categories";

export type MerchantMarks = Readonly<Record<string, SpendCategory>>;

export const MERCHANT_MARKS_KEY = "spending.merchants";

export async function merchantMarks(db: Db): Promise<MerchantMarks> {
  const stored = (await getSetting<Record<string, unknown>>(db, MERCHANT_MARKS_KEY)) ?? {};
  return Object.fromEntries(Object.entries(stored).filter((e): e is [string, SpendCategory] => isSpendCategory(e[1])));
}

/** Files every given form of a party's name; null leaves it to the app's own reading again. */
export async function setMerchantMark(db: Db, keys: readonly string[], category: SpendCategory | null): Promise<void> {
  const next: Record<string, SpendCategory> = { ...(await merchantMarks(db)) };
  for (const k of keys) {
    if (category === null) delete next[k];
    else next[k] = category;
  }
  await setSetting(db, MERCHANT_MARKS_KEY, next);
}

/**
 * Says of every given form of a party's name that it is the owner's own account or investment that is not in the app:
 * its rows are neither spent nor paid back, on Spending and on Cash flow. `false` takes that back, and the app reads it again.
 */
export async function setOwnParty(db: Db, keys: readonly string[], own: boolean): Promise<void> {
  await setPayerMark(db, keys, own ? "own" : null);
}
