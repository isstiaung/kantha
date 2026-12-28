// Whether an account is open or closed, read from its two stored fields in one place. Pure.
import type { AccountStatus } from "./enums";
import type { IsoDate } from "./dates";

export type CloseState =
  | { k: "open" }
  | { k: "dormant" }
  /** It closes on a day still to come; until then it is open. */
  | { k: "closing"; on: IsoDate }
  /** Closed: it ends at zero after `on` (what is left then is written off). */
  | { k: "closed"; on: IsoDate }
  /** Said to be closed, with no day: nothing can be written off, so what is left on it still counts in net worth. */
  | { k: "closed_undated" };

/** A closing date that has passed closes the account whatever the status says. */
export function closeState(status: AccountStatus | null | undefined, closedAt: IsoDate | null | undefined, today: IsoDate): CloseState {
  if (status === "closed") return closedAt ? { k: "closed", on: closedAt } : { k: "closed_undated" };
  if (closedAt) return closedAt <= today ? { k: "closed", on: closedAt } : { k: "closing", on: closedAt };
  return status === "dormant" ? { k: "dormant" } : { k: "open" };
}

/**
 * Whether money dated `date` could have reached or left the account: a closed one took money up to its closing day, and one closed
 * with no day none that can be told. By the row's day and never by today, so the answer is the same whether the statements came
 * in before the closing or, on a rebuild, after it.
 */
export const tookMoneyOn = (a: { status: AccountStatus; closedAt: IsoDate | null }, date: IsoDate): boolean => (a.closedAt !== null ? date <= a.closedAt : a.status !== "closed");

type Fields = { status: AccountStatus; closedAt: IsoDate | null };

/** The status picked in the form: an account that is not closed has no closing date. */
export const withStatus = (f: Fields, status: AccountStatus): Fields => ({ status, closedAt: status === "closed" ? f.closedAt : null });

/**
 * The closing date entered in the form: one that has come makes the account Closed there and then, as saving it would. A year
 * before 1900 is one still being typed ("2", "20", "202" on the way to 2027).
 */
export const withClosingDate = (f: Fields, closedAt: IsoDate | null, today: IsoDate): Fields => ({
  status: closedAt && closedAt >= "1900" && closeState(f.status, closedAt, today).k === "closed" ? "closed" : f.status,
  closedAt,
});
