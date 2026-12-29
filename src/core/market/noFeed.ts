// Instruments no feed lists: every source the refresh tried answered "not found" (an HTTP 404, or the feed's own
// word for it). One not held today (a rights entitlement held for a week years ago) is not asked again by the fetch after an import,
// and a refresh that asks it again (Refresh all, a row's Refresh) does not list it among the failures a second time; the Market
// data page shows it as "no price feed (not held)". Its valuation is unchanged: what it was held at is valued at its last trade
// price, as for any holding without prices. A changed symbol or identifier, or units held again, makes it a new question.

import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import { buildPositions } from "@/core/engine/positions";
import * as repo from "@/core/repo";
import { sourceIdsFor } from "./resolve";
import { yahooSymbolFor } from "./sources/yahoo";

const amfiCode = (i: Instrument): string | null => i.identifiers.amfi?.trim() || null;
const fundIsin = (i: Instrument): string | null => (i.kind === "mf" ? i.isin?.trim() || null : null);

/** What decides where an instrument's prices come from (a gold purity is not part of it); an add-on's sources may add to it. */
export const FEED_KEY_PARTS: readonly ((i: Instrument) => unknown)[] = [(i) => i.manualValued, sourceIdsFor, yahooSymbolFor, amfiCode, fundIsin];

export const feedKey = (i: Instrument): string => JSON.stringify(FEED_KEY_PARTS.map((part) => part(i)));

/** Whether any account holds units of the instrument after every transaction of it. */
export async function heldNow(db: Db, instrumentId: string): Promise<boolean> {
  const rows = (await repo.listTransactions(db, { instrumentId }, { limit: 1_000_000, offset: 0 })).rows;
  return buildPositions(rows).some((p) => p.instrumentId === instrumentId && !p.quantity.isZero());
}

/**
 * Whether the instrument is one no feed lists that is not held: its last fetch found it nowhere with the feed it has now
 * (`notFound`, by `feedKey`), and no account holds it.
 */
export async function quietNoFeed(db: Db, instr: Instrument, notFound: Record<string, string> | undefined): Promise<boolean> {
  return notFound?.[instr.id] === feedKey(instr) && !(await heldNow(db, instr.id));
}
