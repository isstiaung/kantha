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
import { httpGet } from "@/platform/http";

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
      return refreshMarketData(db, httpGet, opts);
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
