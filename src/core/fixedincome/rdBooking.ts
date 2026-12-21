// A recurring deposit added by hand on Fixed income. Its units are rupees of principal (terms.ts: an RD is
// always rupee units), so it is booked as one row per instalment paid, never as one row for the whole schedule: what was paid in
// is what the ledger holds, and the accrual values each instalment from its own date.

import type { Transaction } from "@/core/db/schema";
import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { rdInstalmentDates } from "./accrual";
import type { FixedIncomeTerms } from "./terms";

/**
 * The instalments booked when the RD is added: every one its schedule says is due on or before `asOf` (the day it was added, the
 * decision's own day, so a replay books the same rows), and at least the first, on the start date, for an RD that starts later.
 * Instalments due after `asOf` are not booked: the deposit checks say when one is missing from the ledger.
 */
export function rdInstalmentsToBook(t: FixedIncomeTerms, asOf: IsoDate): { date: IsoDate; amount: Dec; n: number }[] {
  if (t.kind !== "rd" || !t.instalment) return [];
  const dates = rdInstalmentDates(t);
  const due = dates.filter((d) => d <= asOf);
  return (due.length > 0 ? due : dates.slice(0, 1)).map((date, i) => ({ date, amount: t.instalment!, n: i + 1 }));
}

/** Days either side of a hand-booked instalment within which the bank's debit is that instalment: under half a month, so a
 * debit can never be taken for the next or the previous month's. */
const SAME_INSTALMENT_DAYS = 15;

const dayGap = (a: IsoDate, b: IsoDate) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

/**
 * The hand-booked instalments of an RD (its opening rows, typed by the app from the schedule when the RD was added by hand) that
 * the bank's own instalment debits take the place of when they are linked to it: each debit, oldest first, takes the hand row of
 * the same amount nearest its date within half a month (the earlier on a tie). A month with no debit in the statements keeps its
 * hand row; a debit with no hand row is simply linked. Reads dates and amounts only, so the result is the same in any order.
 */
export function handInstalmentsTaken(
  debits: readonly Pick<Transaction, "tradeDate" | "amount">[],
  rows: readonly Pick<Transaction, "id" | "type" | "importBatchId" | "tradeDate" | "amount">[],
): string[] {
  const hand = rows.filter((r) => r.type === "OPENING_BALANCE" && r.importBatchId === null).sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : 0));
  const left = new Set(hand.map((r) => r.id));
  const taken: string[] = [];
  const ordered = [...debits].sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : a.amount.comparedTo(b.amount)));
  for (const d of ordered) {
    let best: (typeof hand)[number] | undefined;
    for (const r of hand) {
      if (!left.has(r.id) || !r.amount.eq(d.amount) || dayGap(r.tradeDate, d.tradeDate) > SAME_INSTALMENT_DAYS) continue;
      if (!best || dayGap(r.tradeDate, d.tradeDate) < dayGap(best.tradeDate, d.tradeDate)) best = r;
    }
    if (best) {
      left.delete(best.id);
      taken.push(best.id);
    }
  }
  return taken;
}
