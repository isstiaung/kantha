// "Principal" on the Fixed income page: what was paid in so far, never what the terms schedule.
// That is the open lots' cost: a bond's purchase cost, an RD's instalments paid (one rupee unit each), a deposit's principal. The
// page's header totals are added up here too, one line per currency, from the rows' own figures.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { Position } from "@/core/engine/positions";
import { isRunning, type HoldingLife } from "./life";

/** What was paid into the holding so far: the cost of its open lots in every account, in the instrument's currency. */
export function principalPaid(positions: readonly Pick<Position, "instrumentId" | "quantity" | "costNative">[], instrumentId: string): Dec {
  return positions.filter((p) => p.instrumentId === instrumentId && !p.quantity.isZero()).reduce((s, p) => s.plus(p.costNative), ZERO);
}

export interface FixedIncomeTotalsRow {
  currency: string;
  status: HoldingLife;
  /** What was paid in so far (`principalPaid`). */
  principal: Dec;
  /** What it is worth today; null when its terms are incomplete. */
  valueToday: Dec | null;
}

export interface FixedIncomeTotals {
  /** Live holdings: running, or matured and not yet paid out. */
  count: number;
  /** Live holdings with no value today (terms incomplete): left out of the sums. */
  left: number;
  /** INR first, then the other currencies by code; a USD bond is never added to rupees. */
  byCurrency: { currency: string; principal: Dec; value: Dec; interest: Dec }[];
}

export function fixedIncomeTotals(rows: readonly FixedIncomeTotalsRow[]): FixedIncomeTotals {
  const live = rows.filter((r) => isRunning(r.status) || r.status === "matured_unpaid");
  const by = new Map<string, { principal: Dec; value: Dec }>();
  for (const r of live) {
    // no value today: its principal is left out too, so it never reads as negative interest
    if (!r.valueToday) continue;
    const c = by.get(r.currency) ?? { principal: ZERO, value: ZERO };
    by.set(r.currency, { principal: c.principal.plus(r.principal), value: c.value.plus(r.valueToday) });
  }
  const byCurrency = [...by.entries()]
    .sort(([a], [b]) => (a === "INR" ? -1 : b === "INR" ? 1 : a.localeCompare(b)))
    .map(([currency, t]) => ({ currency, principal: t.principal, value: t.value, interest: t.value.minus(t.principal) }));
  return { count: live.length, left: live.filter((r) => !r.valueToday).length, byCurrency };
}
