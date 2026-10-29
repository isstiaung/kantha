// What a market refresh changes on the ledger: holdings rebuilt over the splits it found, the earlier history that
// rebuild needs, and every reconstruction that reads prices rebuilt over the ones it stored. The fetches run outside the ledger
// lock, so an import is never held up by the network; the rebuilds run inside it.

import type { Db } from "@/core/db/drizzle";
import { withLedgerLock } from "@/core/ledgerLock";
import type { HttpGet } from "@/core/market/http";
import { refreshMarketData, type RefreshOptions, type RefreshReport } from "@/core/market/refresh";
import { earliestFeedPriceDate, earliestTransactionDate } from "@/core/market/store";
import * as repo from "@/core/repo";
import { accountsReconstructedFromPrices, reconstructAfterSplits, reconstructHoldings } from "./reconstruct";

export async function refreshWithFollowUps(db: Db, http: HttpGet, opts: RefreshOptions): Promise<RefreshReport> {
  const report = await refreshMarketData(db, http, opts);
  // a split the feed just reported (or withdrew) changes what every account holding the share holds
  const withdrawn = report.instruments.filter((r) => (r.splitsRemoved ?? 0) > 0).map((r) => r.instrumentId);
  if (withdrawn.length > 0 || report.instruments.some((r) => (r.splitsStored ?? 0) > 0)) {
    await withLedgerLock(db, () => reconstructAfterSplits(db, undefined, withdrawn));
    // the rebuild may date a holding earlier than the prices this refresh fetched for it (a bond or SGB placed at an
    // earlier year-end): fetch their missing history in the same run
    const earlier: string[] = [];
    for (const i of await repo.listInstruments(db)) {
      const [firstTxn, firstPrice] = await Promise.all([earliestTransactionDate(db, i.id), earliestFeedPriceDate(db, i.id)]);
      if (firstTxn && firstPrice && firstTxn < firstPrice) earlier.push(i.id);
    }
    if (earlier.length > 0) {
      const again = await refreshMarketData(db, http, { ...opts, instrumentIds: earlier, fx: false });
      report.notes.push(...again.notes, `Fetched the earlier price history of ${earlier.length} holding${earlier.length === 1 ? "" : "s"} the rebuild dated earlier`);
      report.instruments.push(...again.instruments.filter((r) => r.fetched > 0));
      // the later run's list is the whole list as it now stands
      report.incompleteHistory = again.incompleteHistory;
    }
  }
  // a reconstruction reads prices (a listed share's cost on a date): rebuilt over what this run stored, so the ledger is the
  // same whether the prices landed before or after an import's own rebuild
  if (report.instruments.some((r) => !r.skipped)) {
    await withLedgerLock(db, async () => {
      for (const accountId of await accountsReconstructedFromPrices(db)) await reconstructHoldings(db, accountId);
    });
  }
  return report;
}
