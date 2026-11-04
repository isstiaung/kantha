// After a background price fetch: the reconstructions that read prices are rebuilt over what it stored, and the
// waiting decisions replay against that ledger, not one built before the prices and splits were there.

import type { Db } from "@/core/db/drizzle";
import { accountsReconstructedFromPrices, reconstructHoldings } from "@/core/holdings/reconstruct";
import { withLedgerLock } from "@/core/ledgerLock";
import * as repo from "@/core/repo";
import { replayWaiting, type ReplayResult } from "./journal";

/**
 * Call once a price fetch has resolved, outside the ledger lock (it takes it). Null when no decision is waiting: the refresh's
 * own follow-ups have rebuilt what it changed.
 */
export async function afterPricesFetched(db: Db): Promise<ReplayResult | null> {
  if (!(await repo.listDecisions(db)).some((d) => d.status === "waiting")) return null;
  return withLedgerLock(db, async () => {
    for (const accountId of await accountsReconstructedFromPrices(db)) await reconstructHoldings(db, accountId);
    return replayWaiting(db);
  });
}
