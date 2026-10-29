// Split ratios as price feeds publish them. Shared by the market refresh (un-adjusting closes) and
// holdings reconstruction (multiplying what was held).
import { D, type Dec } from "./decimal";

/** "5:1" → 5 (five new units for each old one); "3:2" → 1.5; "1:10" → 0.1 (a reverse split); a 1:1 bonus comes as "2:1". */
export function parseSplitRatio(ratio: string): Dec | null {
  const m = ratio.trim().match(/^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const num = D(m[1]!);
  const den = D(m[2]!);
  if (den.isZero() || num.isZero()) return null;
  return num.div(den);
}

/** Held in whole units only: an Indian-listed share, ETF, SGB or bond (a fractional entitlement is paid in cash). US brokers keep fractions. */
export function wholeUnitsOnly(inst: { kind: string; currency: string; isin?: string | null }): boolean {
  if (!["equity", "etf", "sgb", "bond", "sdi"].includes(inst.kind)) return false;
  return inst.currency.toUpperCase() === "INR" || (inst.isin ?? "").toUpperCase().startsWith("IN");
}

/** What `before` units become after a split; whole-unit instruments drop the fractional entitlement. */
export function unitsAfterSplit(before: Dec, ratio: Dec, inst: { kind: string; currency: string; isin?: string | null }): Dec {
  const exact = before.times(ratio);
  return wholeUnitsOnly(inst) ? exact.floor() : exact;
}
