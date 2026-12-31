// What a card's issuer publishes about what the card earns, as data. One entry a card product; nothing here knows anybody's
// card. README.md beside this file says how an entry is written and checked.

import type { IsoDate } from "@/core/model/dates";

/**
 * Kinds of purchase issuers' rules single out. A rule names only the ones its issuer treats differently; a purchase of no
 * class, or of a class the rule does not name, earns at the rule's base rate. `classes.ts` says which a purchase is.
 */
export const EARN_CLASSES = ["fuel", "insurance", "utilities", "telecom"] as const;
export type EarnClass = (typeof EARN_CLASSES)[number];

/** `points` for every whole `per` rupees of one purchase. */
export interface Rate {
  points: number;
  per: number;
  /** The most the purchases of one calendar month earn at this rate, where the issuer sets a limit. */
  capAMonth?: number;
}

/** What a card earns on purchases made from `from` to `to`, both days included. */
export interface EarnRule {
  /** The first day it holds for. Absent: as far back as the card goes, as far as the source says. */
  from?: IsoDate;
  /** The last day it holds for. Absent: still in force when the source was read. */
  to?: IsoDate;
  base: Rate;
  /** The classes the issuer treats differently: their own rate, or null where they earn nothing. */
  classes?: Partial<Record<EarnClass, Rate | null>>;
  /** A purchase in a currency other than the card's earns its rate times this. */
  overseasTimes?: number;
}

export interface CardRule {
  /** The issuer, as the app names it on the card's account (`Account.institution`). */
  issuer: string;
  /** The card's name as its statements print it, in every form met. Compared without marks, capitals or spacing. */
  names: readonly string[];
  /** The programme the points are of, as the issuer names it. */
  programme: string;
  /** Oldest first; the days of two never overlap. */
  rules: readonly EarnRule[];
  /** The issuer's own document the figures are from, and the day it was read. */
  source: { title: string; url: string; checked: IsoDate };
}
