// Spending the owner is to be paid back for: bought for an employer or a client, who reimburses it. Nothing in a statement's
// line says so, so the owner does: of a party (everything paid to it), or of one row.
//
// Kept like the other marks, by what the statement prints and never by a row's id, so they hold when everything is imported
// again: a party's under each form of its name ("all"), a row's under its party, day and amount ("yes", or "no" for a row of a
// marked party that was the owner's own after all). Two rows alike in all three are marked together. Money that came back from
// the party (a refund) and an amount in another currency are kept apart from a purchase of the same figure on the same day.

import type { Db } from "@/core/db/drizzle";
import type { Transaction } from "@/core/db/schema";
import { getSetting, setSetting } from "@/core/repo/settings";

export type ClaimMark = "all" | "yes" | "no";
export type ClaimMarks = Readonly<Record<string, ClaimMark>>;

export const CLAIM_MARKS_KEY = "spending.claims";

const isClaimMark = (v: unknown): v is ClaimMark => v === "all" || v === "yes" || v === "no";

/**
 * What one row's mark is kept under: its party as its own line prints it, the day and the amount. `back` is money that came
 * from the party, which a row's amount (kept without a sign) does not say.
 */
export const claimRowKey = (party: string, t: Pick<Transaction, "tradeDate" | "amount" | "currency">, back: boolean): string =>
  `${party}|${t.tradeDate}|${back ? "in:" : ""}${t.currency === "INR" ? "" : `${t.currency}:`}${t.amount.abs().toFixed(2)}`;

export async function claimMarks(db: Db): Promise<ClaimMarks> {
  const stored = (await getSetting<Record<string, unknown>>(db, CLAIM_MARKS_KEY)) ?? {};
  return Object.fromEntries(Object.entries(stored).filter((e): e is [string, ClaimMark] => isClaimMark(e[1])));
}

/** Marks every given key (the forms of a party's name, or one row's key); null leaves it unmarked again. */
export async function setClaimMark(db: Db, keys: readonly string[], mark: ClaimMark | null): Promise<void> {
  const next: Record<string, ClaimMark> = { ...(await claimMarks(db)) };
  for (const k of keys) {
    if (mark === null) delete next[k];
    else next[k] = mark;
  }
  await setSetting(db, CLAIM_MARKS_KEY, next);
}
