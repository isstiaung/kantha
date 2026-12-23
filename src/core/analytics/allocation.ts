// Current allocation vs targets, and the rupee moves that would close the gap. Pure TS.
//
// The universe defaults to the portfolio (investments only) so a salary landing in a
// bank account does not read as "cash is over-weight"; `universe: "networth"` includes everything.
// Percentages are of the signed total, so a negative broker cash balance shows as a negative weight.

import type { Target } from "@/core/db/schema";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import type { TargetDimension } from "@/core/model/enums";
import type { ValuedPosition } from "@/core/engine/valuation";

export interface AllocationRow {
  key: string;
  /** Null when no target is set for this key. */
  targetPct: Dec | null;
  actualPct: Dec;
  valueInr: Dec;
  /** target value - actual value: positive means buy more of it. Null without a target. */
  gapInr: Dec | null;
  gapPct: Dec | null;
}

export interface Allocation {
  dimension: TargetDimension;
  universe: "portfolio" | "networth";
  totalInr: Dec;
  /** Sum of target percentages; a healthy target set adds to 100. */
  targetTotalPct: Dec;
  rows: AllocationRow[];
  unpricedCount: number;
}

export interface AllocationOptions {
  universe?: "portfolio" | "networth";
}

export function dimensionKey(v: ValuedPosition, dimension: TargetDimension): string {
  switch (dimension) {
    case "asset_class":
      return v.assetClass;
    case "geography":
      return v.geography;
    case "currency":
      return v.currency;
  }
}

export function allocation(valued: readonly ValuedPosition[], targets: readonly Target[], dimension: TargetDimension, opts: AllocationOptions = {}): Allocation {
  const universe = opts.universe ?? "portfolio";
  const byKey = new Map<string, Dec>();
  let total = ZERO;
  let unpricedCount = 0;
  for (const v of valued) {
    if (v.assetClass === "projected") continue;
    if (universe === "portfolio" && !v.isPortfolio) continue;
    if (v.valueInr === null) {
      unpricedCount++;
      continue;
    }
    const k = dimensionKey(v, dimension);
    byKey.set(k, (byKey.get(k) ?? ZERO).plus(v.valueInr));
    total = total.plus(v.valueInr);
  }

  const targetByKey = new Map<string, Dec>();
  let targetTotalPct = ZERO;
  for (const t of targets) {
    if (t.dimension !== dimension) continue;
    targetByKey.set(t.key, t.targetPct);
    targetTotalPct = targetTotalPct.plus(t.targetPct);
  }

  const keys = new Set<string>([...byKey.keys(), ...targetByKey.keys()]);
  const rows: AllocationRow[] = [];
  for (const key of keys) {
    const valueInr = byKey.get(key) ?? ZERO;
    const targetPct = targetByKey.get(key) ?? null;
    // a total at or below zero (oversold holdings, nothing priced) has no shares to apportion
    const actualPct = total.lte(0) ? ZERO : valueInr.div(total).times(100);
    const gapInr = targetPct === null || total.lte(0) ? null : targetPct.div(100).times(total).minus(valueInr);
    rows.push({ key, targetPct, actualPct, valueInr, gapInr, gapPct: targetPct === null ? null : targetPct.minus(actualPct) });
  }
  rows.sort((a, b) => b.valueInr.comparedTo(a.valueInr));
  return { dimension, universe, totalInr: total, targetTotalPct, rows, unpricedCount };
}

export interface RebalanceMove {
  fromKey: string;
  toKey: string;
  amountInr: Dec;
}

/** The smallest move worth suggesting, in INR: the page says so with this figure. */
export const REBALANCE_MIN_INR: Dec = D(1000);

/**
 * "Move X from A to B" suggestions: over-weight keys fund under-weight ones, largest first. Keys without
 * a target are left alone. Moves below `minInr` (default 1,000) are noise and dropped.
 */
export function rebalanceMoves(alloc: Allocation, minInr: Dec = REBALANCE_MIN_INR): RebalanceMove[] {
  if (alloc.totalInr.lte(0)) return []; // nothing to move around until the holdings are right
  const surplus = alloc.rows.filter((r) => r.gapInr !== null && r.gapInr.lt(0)).map((r) => ({ key: r.key, left: r.gapInr!.neg() }));
  const deficit = alloc.rows.filter((r) => r.gapInr !== null && r.gapInr.gt(0)).map((r) => ({ key: r.key, left: r.gapInr! }));
  surplus.sort((a, b) => b.left.comparedTo(a.left));
  deficit.sort((a, b) => b.left.comparedTo(a.left));
  const moves: RebalanceMove[] = [];
  let i = 0;
  let j = 0;
  while (i < surplus.length && j < deficit.length) {
    const s = surplus[i]!;
    const d = deficit[j]!;
    const amount = s.left.lt(d.left) ? s.left : d.left;
    if (amount.gte(minInr)) moves.push({ fromKey: s.key, toKey: d.key, amountInr: amount });
    s.left = s.left.minus(amount);
    d.left = d.left.minus(amount);
    if (s.left.lte(0)) i++;
    if (d.left.lte(0)) j++;
  }
  return moves;
}
