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
