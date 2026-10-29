// TanStack Query hooks for the Market page. Prices feed the engine, so every write here invalidates everything.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import {
  addManualPrice,
  getMarketSettings,
  latestFxRates,
  latestPrices,
  refreshMarketData,
  type ManualPriceInput,
  type RefreshOptions,
  type RefreshReport,
} from "@/core/market";
import { reconstructAfterSplits } from "@/core/holdings/reconstruct";
import { httpGet } from "@/platform/http";
import { earliestFeedPriceDate, earliestTransactionDate } from "@/core/market/store";
import * as repo from "@/core/repo";

export const marketKeys = {
  latestPrices: ["market", "latestPrices"] as const,
  latestFx: ["market", "latestFx"] as const,
  settings: ["market", "settings"] as const,
};

export function useLatestPrices() {
  const { db } = useDb();
  return useQuery({ queryKey: marketKeys.latestPrices, queryFn: () => latestPrices(db) });
}

export function useLatestFx() {
  const { db } = useDb();
  return useQuery({ queryKey: marketKeys.latestFx, queryFn: () => latestFxRates(db) });
}

export function useMarketSettings() {
  const { db } = useDb();
  return useQuery({ queryKey: marketKeys.settings, queryFn: () => getMarketSettings(db) });
}

export interface RefreshArgs {
  instrumentIds?: string[];
  force?: boolean;
}

/** Runs a refresh, exposing live progress text; the last report stays available after it settles. */
export function useRefreshMarket() {
  const { db } = useDb();
  const qc = useQueryClient();
  const [progress, setProgress] = useState<string | null>(null);
  const [report, setReport] = useState<RefreshReport | null>(null);
  const mutation = useMutation({
    mutationFn: (args: RefreshArgs) => {
      setReport(null);
      const opts: RefreshOptions = { onProgress: setProgress };
      if (args.instrumentIds) opts.instrumentIds = args.instrumentIds;
      if (args.force) opts.force = true;
      return refreshMarketData(db, httpGet, opts).then(async (report) => {
        // a split the feed just reported (or withdrew) changes what every account holding the share holds
        const withdrawn = report.instruments.filter((r) => (r.splitsRemoved ?? 0) > 0).map((r) => r.instrumentId);
        if (withdrawn.length > 0 || report.instruments.some((r) => (r.splitsStored ?? 0) > 0)) {
          await reconstructAfterSplits(db, undefined, withdrawn);
          // the rebuild may date a holding earlier than the prices this refresh fetched for it (a bond or SGB placed at an
          // earlier year-end): fetch their missing history in the same run
          const earlier: string[] = [];
          for (const i of await repo.listInstruments(db)) {
            const [firstTxn, firstPrice] = await Promise.all([earliestTransactionDate(db, i.id), earliestFeedPriceDate(db, i.id)]);
            if (firstTxn && firstPrice && firstTxn < firstPrice) earlier.push(i.id);
          }
          if (earlier.length > 0) {
            const again = await refreshMarketData(db, httpGet, { ...opts, instrumentIds: earlier, fx: false });
            report.notes.push(...again.notes, `Fetched the earlier price history of ${earlier.length} holding${earlier.length === 1 ? "" : "s"} the rebuild dated earlier`);
            report.instruments.push(...again.instruments.filter((r) => r.fetched > 0));
          }
        }
        return report;
      });
    },
    onSuccess: (r) => setReport(r),
    onSettled: () => {
      setProgress(null);
      return qc.invalidateQueries();
    },
  });
  return { ...mutation, progress, report };
}

export function useAddManualPrice() {
  const { db } = useDb();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ManualPriceInput) => addManualPrice(db, input),
    onSuccess: () => qc.invalidateQueries(),
  });
}
