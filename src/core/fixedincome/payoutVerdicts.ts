// What the user said about a sender the payout rule could only suggest: a
// bank credit is typed a deposit's interest or a bond's coupon on its own only when its narration names the issuer or the
// platform; credits from a sender that names neither, which fit the terms, are listed on To settle for the user to confirm.
// Their answer is kept here, by holding and sender (the bank account and the narration's words, `senderKey`), so it holds for
// every credit that sender pays the holding, whichever statement brought it and in whatever order. The answer itself is a
// recorded decision (payout.accept / payout.reject) that a replay applies again; this setting is what it leaves behind.

import type { Db } from "@/core/db/drizzle";
import * as repo from "@/core/repo";

export const PAYOUT_VERDICTS_KEY = "payouts.verdicts";

export type PayoutVerdict = "accept" | "reject";

export interface PayoutVerdictRow {
  instrumentId: string;
  /** `senderKey`: the bank account's id and the narration's words. */
  sender: string;
  verdict: PayoutVerdict;
}

export async function loadPayoutVerdicts(db: Db): Promise<PayoutVerdictRow[]> {
  const rows = (await repo.getSetting<PayoutVerdictRow[]>(db, PAYOUT_VERDICTS_KEY)) ?? [];
  return rows.filter((r) => typeof r?.instrumentId === "string" && typeof r.sender === "string" && (r.verdict === "accept" || r.verdict === "reject"));
}

/** Records the answer for a holding and sender, replacing an earlier one. */
export async function setPayoutVerdict(db: Db, row: PayoutVerdictRow): Promise<void> {
  const rows = (await loadPayoutVerdicts(db)).filter((r) => !(r.instrumentId === row.instrumentId && r.sender === row.sender));
  rows.push(row);
  rows.sort((a, b) => (a.instrumentId < b.instrumentId ? -1 : a.instrumentId > b.instrumentId ? 1 : a.sender < b.sender ? -1 : a.sender > b.sender ? 1 : 0));
  await repo.setSetting(db, PAYOUT_VERDICTS_KEY, rows);
}

/** The answers by holding: the senders accepted and those rejected. */
export function verdictIndex(rows: readonly PayoutVerdictRow[]): { accepted: (instrumentId: string, sender: string) => boolean; rejected: (instrumentId: string, sender: string) => boolean } {
  const key = (i: string, s: string) => `${i}\u0000${s}`;
  const acc = new Set(rows.filter((r) => r.verdict === "accept").map((r) => key(r.instrumentId, r.sender)));
  const rej = new Set(rows.filter((r) => r.verdict === "reject").map((r) => key(r.instrumentId, r.sender)));
  return { accepted: (i, s) => acc.has(key(i, s)), rejected: (i, s) => rej.has(key(i, s)) };
}
