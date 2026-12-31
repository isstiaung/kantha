// The rules the app ships with, and which of them is a card's. A card is known by the name its own statement prints and the
// issuer of its account: nobody picks a card from a list.

import type { IsoDate } from "@/core/model/dates";
import { AMEX_RULES } from "./amex";
import type { CardRule, EarnRule } from "./types";

export * from "./types";
export { earnClassOf } from "./classes";

/** Every card the app has a rule for. A new issuer's file is added here. */
export const CARD_RULES: readonly CardRule[] = [...AMEX_RULES];

/** A name without its marks (®, ™, ℠), capitals and spacing: two prints of one name come out the same. */
export const ruleName = (s: string): string => s.replace(/[®™℠]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();

/** The rule of the card an issuer's statement names, if there is one among `rules`. The whole name has to be the same. */
export function cardRuleOf(issuer: string, product: string | null, rules: readonly CardRule[] = CARD_RULES): CardRule | null {
  if (product === null) return null;
  const name = ruleName(product);
  const of = ruleName(issuer);
  return rules.find((r) => ruleName(r.issuer) === of && r.names.some((n) => ruleName(n) === name)) ?? null;
}

/** What the card earned on a purchase made that day, where the rule says. */
export function earnRuleOn(rule: CardRule, day: IsoDate): EarnRule | null {
  return rule.rules.find((r) => (r.from === undefined || day >= r.from) && (r.to === undefined || day <= r.to)) ?? null;
}
