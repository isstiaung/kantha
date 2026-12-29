// The owner's filing of a party under a category, kept under the party's name as statements print it, so it holds on a replay.
//
// A party that is no spending at all, the owner's own account or investment that is not in the app, is not kept here:
// it is kept with Cash flow's marks on payers (cashflow/marks.ts, `setPaidOwn`), beside what the same name is as a payer.

import type { Db } from "@/core/db/drizzle";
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
