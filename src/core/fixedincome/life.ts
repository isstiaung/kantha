// Where a deposit or bond is in its life, read from its terms and its own rows in one place. Pure: nothing is stored.
import type { Transaction } from "@/core/db/schema";
import { buildPositionBook } from "@/core/engine/positions";
import type { IsoDate } from "@/core/model/dates";
import { ZERO } from "@/core/model/decimal";
import type { FixedIncomeTerms } from "./terms";

export const HOLDING_LIVES = ["upcoming", "running", "part_repaid", "matured_unpaid", "closed"] as const;
/**
 * - `upcoming`: its term has not started;
 * - `running`, or `part_repaid` when some of it was paid back and the rest runs on;
 * - `matured_unpaid`: past its maturity date, and no row pays it back: it still counts at its value, and so does the money if it
 *   has reached the bank;
 * - `closed`: none of it is held.
 */
export type HoldingLife = (typeof HOLDING_LIVES)[number];

type LifeRow = Pick<Transaction, "type" | "tradeDate">;

/** The day of the last row that pays the principal back at maturity, or null: the row that closes a deposit. */
export function lastMaturity(own: readonly LifeRow[]): IsoDate | null {
  return own.reduce<IsoDate | null>((last, t) => (t.type === "MATURITY" && (last === null || t.tradeDate > last) ? t.tradeDate : last), null);
}

/** `own`: the instrument's rows, in every account. */
export function holdingLife(terms: Pick<FixedIncomeTerms, "startDate" | "maturityDate"> | null, own: readonly Transaction[], asOf: IsoDate): HoldingLife {
  const units = buildPositionBook(own)
    .positions()
    .filter((p) => p.instrumentId !== null)
    .reduce((sum, p) => sum.plus(p.quantity), ZERO);
  if (units.isZero()) return "closed";
  if (terms && terms.maturityDate <= asOf) return "matured_unpaid";
  if (terms && terms.startDate > asOf) return "upcoming";
  return own.some((t) => t.type === "MATURITY" || t.type === "SELL") ? "part_repaid" : "running";
}

/** Held and in its term: its maturity is still ahead. */
export const isRunning = (life: HoldingLife): boolean => life === "running" || life === "part_repaid";
