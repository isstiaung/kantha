// Prices a statement itself prints, for instruments no price source covers.
//
// An NPS scheme's NAV is published by its pension fund, and nothing the app fetches carries it. The CRA's statement does: every
// line (a contribution, a charge paid in units, a rebalancing) prints the NAV it was done at, and the summary values each
// scheme's units at the period's end. So the scheme's price series is what the ledger already holds: each of its rows' prices
// on that row's date, and each holding checkpoint's value ÷ units on its date (which makes the holding worth exactly what the
// statement said it was). Rebuilt whole from the rows and checkpoints, so a deleted import takes its prices with it.

import type { Db } from "@/core/db/drizzle";
import type { Instrument, Price } from "@/core/db/schema";
import type { Dec } from "@/core/model/decimal";
import * as repo from "@/core/repo";

export const STATEMENT_PRICE_SOURCE = "statement";
/** Kinds priced from their own statements. */
export const STATEMENT_PRICED_KINDS: ReadonlySet<string> = new Set(["nps_scheme"]);
const DECIMALS = 6;

export const isStatementPriced = (instrument: Pick<Instrument, "kind">): boolean => STATEMENT_PRICED_KINDS.has(instrument.kind);

/** Rewrites the instrument's statement prices from its rows and holding checkpoints; returns how many it now has. */
export async function rebuildStatementPrices(db: Db, instrument: Instrument): Promise<number> {
  if (!isStatementPriced(instrument)) return 0;
  const byDate = new Map<string, Dec>();
  const rows = (await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 100_000, offset: 0 })).rows;
  for (const t of rows) if ((t.type === "BUY" || t.type === "SELL") && t.price && t.price.gt(0)) byDate.set(t.tradeDate, t.price);
  // the statement's own valuation of the units wins over a line's NAV on the same day
  for (const c of await repo.allCheckpoints(db)) {
    if (c.kind !== "holding" || c.instrumentId !== instrument.id || !c.value || !c.quantity || !c.value.gt(0) || !c.quantity.gt(0)) continue;
    byDate.set(c.date, c.value.div(c.quantity).toDecimalPlaces(DECIMALS));
  }
  await repo.deletePricesBySource(db, instrument.id, STATEMENT_PRICE_SOURCE);
  const prices: Price[] = [...byDate].map(([date, price]) => ({ instrumentId: instrument.id, date, price, currency: instrument.currency, source: STATEMENT_PRICE_SOURCE }));
  if (prices.length > 0) await repo.upsertPrices(db, prices);
  return prices.length;
}

export async function rebuildAllStatementPrices(db: Db): Promise<number> {
  let n = 0;
  for (const i of await repo.listInstruments(db)) if (isStatementPriced(i)) n += await rebuildStatementPrices(db, i);
  return n;
}
