// What is in net worth and not in the portfolio: the Dashboard says, under the Net worth tile, what the
// difference between the two tiles is made of. Both tiles come from one valuation (engine/networth.ts aggregateValued): net worth
// is every valued position but projected ones, the portfolio those of them that count as investments (`isPortfolio`: an
// investment account's positions, and a holding wherever it is kept). The difference is therefore exactly the
// positions outside the portfolio, grouped here by the kind of account they sit in.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { ValuedPosition } from "@/core/engine/valuation";
import type { AddOnAccountTypes } from "@/core/model/enums";
import { t, type StringKey } from "@/strings";

/** Where money outside the portfolio sits. An add-on's kind of account can be a part of its own, of the same name. */
export type OutsidePart = "banks" | "cards" | "bankDeposits" | "other" | keyof AddOnAccountTypes;

/** What a page calls each part, in the middle of a sentence; in the order the pages list them. */
export const OUTSIDE_PART_KEYS: Readonly<Partial<Record<OutsidePart, StringKey>>> = {
  banks: "allocation.outside.banks",
  bankDeposits: "allocation.outside.bankDeposits",
  cards: "allocation.outside.cards",
  other: "allocation.outside.elsewhere",
};
export const outsidePartLabel = (part: OutsidePart): string => t(OUTSIDE_PART_KEYS[part]!);

export interface OutsidePortfolio {
  /** Net worth less the portfolio, in INR: the sum of `parts`. */
  totalInr: Dec;
  /** The non-zero parts, in the order of OUTSIDE_PART_KEYS. */
  parts: { part: OutsidePart; valueInr: Dec }[];
}

function partOf(v: ValuedPosition): OutsidePart {
  switch (v.accountType) {
    case "bank":
      // a deposit or other holding counted outside the portfolio while it sits in a bank (none today: the portfolio counts every
      // holding in); its own line so a bank's cash is never read as including it
      return v.position.instrumentId !== null && !v.accountLevel ? "bankDeposits" : "banks";
    case "credit_card":
      return "cards";
    default:
      return Object.hasOwn(OUTSIDE_PART_KEYS, v.accountType) ? (v.accountType as keyof AddOnAccountTypes) : "other";
  }
}

/** The positions net worth counts and the portfolio does not, by where they sit; the parts add up to Net worth − Portfolio. */
export function outsidePortfolio(valued: readonly ValuedPosition[]): OutsidePortfolio {
  const sums = new Map<OutsidePart, Dec>();
  let totalInr = ZERO;
  for (const v of valued) {
    // the same positions aggregateValued leaves out of both tiles: no value in INR, or projected
    if (v.valueInr === null || v.assetClass === "projected" || v.isPortfolio) continue;
    const part = partOf(v);
    sums.set(part, (sums.get(part) ?? ZERO).plus(v.valueInr));
    totalInr = totalInr.plus(v.valueInr);
  }
  const parts = (Object.keys(OUTSIDE_PART_KEYS) as OutsidePart[]).flatMap((part) => {
    const valueInr = sums.get(part);
    return valueInr && !valueInr.isZero() ? [{ part, valueInr }] : [];
  });
  return { totalInr, parts };
}
