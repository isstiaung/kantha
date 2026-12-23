// A card that gets a new number is still the same card. A card replaced (lost, expired, compromised) or upgraded to
// another product carries on under a new number: its next statement starts the day after the old number's last one, owing what
// that one ended on. Taken as two accounts, what the old number last owed would stay owed for ever beside the new one's balance.
// This module reads that off the statements themselves: which numbers are one card. Pure TS.

import { daysBetween, type IsoDate } from "@/core/model/dates";
import type { Dec } from "@/core/model/decimal";
import type { ParseResult } from "../bespoke/types";
import { openingBalanceFromRows } from "../toTransactions";

/** What one card statement says of itself: the card, its days, what was owed before and after (a credit balance negative). */
export interface CardStatementFact {
  institution: string;
  last4: string;
  /** The card's product name as printed, where the statement names it. */
  name?: string;
  from: IsoDate;
  to: IsoDate;
  previous: Dec;
  closing: Dec;
}

/** A card statement's facts from what its reader read; null for anything else, or a statement that does not print them. */
export function cardFactOf(parsed: Pick<ParseResult, "rows" | "checkpoints" | "accountHints" | "covers">): CardStatementFact | null {
  const hints = parsed.accountHints ?? [];
  const hint = hints[0];
  if (hints.length !== 1 || !hint || hint.accountType !== "credit_card" || !hint.last4 || !parsed.covers) return null;
  const closing = parsed.checkpoints.filter((c) => c.kind === "balance" && c.value !== undefined).sort((a, b) => (a.date < b.date ? 1 : -1))[0]?.value;
  if (closing === undefined) return null;
  // a statement with no lines owes after it what it owed before
  const previous = parsed.rows.length > 0 ? openingBalanceFromRows(parsed.rows, { liability: true })?.balance : closing;
  if (previous === undefined) return null;
  return { institution: hint.institution, last4: hint.last4, ...(hint.name ? { name: hint.name } : {}), from: parsed.covers.from, to: parsed.covers.to, previous, closing };
}

/** The most days between an old number's last statement and the new number's first: issuers end one a day or two before the next begins. */
export const SUCCESSION_MAX_DAYS = 7;

export const cardKey = (f: Pick<CardStatementFact, "institution" | "last4">): string => `${f.institution.trim().toLowerCase()}|${f.last4}`;

/**
 * For each card number that is one card with another: all that card's numbers, oldest first, by `cardKey`. A number follows
 * another of the same issuer when its first statement starts within a week after the other's last one ended and owes at its
 * start exactly what that one ended on; when that is nothing, the two must also be the same product (a card paid off and
 * another taken up the next day are two cards). The older number has no statement after the newer one begins, since its last
 * one is the one that ended there. Two older numbers that fit equally settle nothing.
 */
export function cardNumberChains(facts: readonly CardStatementFact[]): Map<string, string[]> {
  const byCard = new Map<string, CardStatementFact[]>();
  for (const f of facts) byCard.set(cardKey(f), [...(byCard.get(cardKey(f)) ?? []), f]);
  const ends = [...byCard].map(([key, list]) => {
    const sorted = [...list].sort((a, b) => a.to.localeCompare(b.to));
    return { key, first: [...list].sort((a, b) => a.from.localeCompare(b.from))[0]!, last: sorted[sorted.length - 1]! };
  });
  const before = new Map<string, string>();
  for (const next of ends) {
    const fits = ends.filter((old) => {
      if (old.key === next.key || old.last.institution.trim().toLowerCase() !== next.first.institution.trim().toLowerCase()) return false;
      const gap = daysBetween(old.last.to, next.first.from);
      if (gap < 1 || gap > SUCCESSION_MAX_DAYS || !old.last.closing.eq(next.first.previous)) return false;
      return !old.last.closing.isZero() || (old.last.name !== undefined && old.last.name === next.first.name);
    });
    if (fits.length === 1) before.set(next.key, fits[0]!.key);
  }
  // an older number taken up by two newer ones settles nothing either
  const taken = new Map<string, number>();
  for (const old of before.values()) taken.set(old, (taken.get(old) ?? 0) + 1);
  for (const [next, old] of [...before]) if ((taken.get(old) ?? 0) > 1) before.delete(next);
  const root = (key: string): string => {
    let k = key;
    for (let i = 0; i < ends.length && before.has(k); i++) k = before.get(k)!;
    return k;
  };
  const chains = new Map<string, { key: string; from: IsoDate }[]>();
  for (const e of ends) chains.set(root(e.key), [...(chains.get(root(e.key)) ?? []), { key: e.key, from: e.first.from }]);
  const out = new Map<string, string[]>();
  for (const members of chains.values()) {
    if (members.length < 2) continue;
    const numbers = members.sort((a, b) => a.from.localeCompare(b.from)).map((m) => m.key.slice(m.key.lastIndexOf("|") + 1));
    for (const m of members) out.set(m.key, numbers);
  }
  return out;
}

/**
 * What each card is called, by `cardKey`: what its latest statement calls it, across all the numbers it has had. A product
 * renamed by its issuer, or changed along with the number, is the card held now.
 */
export function cardNames(facts: readonly CardStatementFact[], chains: ReadonlyMap<string, string[]>): Map<string, string> {
  const cardOf = (c: CardStatementFact) => (chains.has(cardKey(c)) ? `${c.institution.trim().toLowerCase()}|${chains.get(cardKey(c))!.join(",")}` : cardKey(c));
  const latest = new Map<string, CardStatementFact>();
  for (const f of facts) if (f.name && (latest.get(cardOf(f))?.to ?? "") < f.to) latest.set(cardOf(f), f);
  const out = new Map<string, string>();
  for (const f of facts) {
    const name = latest.get(cardOf(f))?.name;
    if (name) out.set(cardKey(f), name);
  }
  return out;
}
