import Decimal from "decimal.js";

// Money and quantities are always Decimal in code and TEXT in SQLite.
// 40 significant digits: a product of units, price and exchange rate keeps every figure its source printed.
Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_EVEN });

export type Dec = Decimal;
export const ZERO: Dec = new Decimal(0);
export const ONE: Dec = new Decimal(1);

/** Construct a Decimal from anything reasonable; null/undefined/"" → 0. */
export function D(v: Decimal.Value | null | undefined): Dec {
  if (v === null || v === undefined || v === "") return ZERO;
  return new Decimal(v);
}

/** Canonical string form for storage: no exponent, no trailing zeros. */
export function decToStr(d: Dec): string {
  return d.toFixed();
}

export function sum(values: Iterable<Dec>): Dec {
  let acc = ZERO;
  for (const v of values) acc = acc.plus(v);
  return acc;
}

export { Decimal };
