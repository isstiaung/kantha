// TanStack Query hooks for the Market page. Prices feed the engine, so every write here invalidates everything.
import { useCallback, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { afterPricesFetched, perform } from "@/core/decisions";
import { useDb } from "@/app/DbProvider";
import type { Instrument } from "@/core/db/schema";
import {
  getMarketSettings,
  instrumentsNeedingPrices,
  latestFxRates,
  latestPrices,
  MANUAL_SOURCE,
  quietNoFeed,
  refetchAfterEdit,
  type ManualPriceInput,
  type PricesNeeded,
  type RefreshOptions,
  type RefreshReport,
} from "@/core/market";
import { today } from "@/core/model/dates";
import { heldValuedBy } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { marketRunner } from "./runner";
import { t } from "@/strings";

export const marketKeys = {
  latestPrices: ["market", "latestPrices"] as const,
  latestFx: ["market", "latestFx"] as const,
  settings: ["market", "settings"] as const,
  valuedBy: ["market", "valuedBy"] as const,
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

/** What each held instrument is valued by today, as net worth counts it; held in several accounts, the weakest of them. */
export function useHeldValuedBy() {
  const { db } = useDb();
  return useQuery({ queryKey: marketKeys.valuedBy, queryFn: () => heldValuedBy(db, today()) });
}

/** Instruments no feed listed at their last fetch that are not held: shown as "no price feed (not held)". */
export function useNoFeed() {
  const { db } = useDb();
  return useQuery({
    queryKey: [...marketKeys.settings, "noFeed"],
    queryFn: async () => {
      const notFound = (await getMarketSettings(db)).notFound ?? {};
      const out = new Set<string>();
      for (const i of await repo.listInstruments(db)) if (notFound[i.id] !== undefined && (await quietNoFeed(db, i, notFound))) out.add(i.id);
      return out;
    },
  });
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
      // one refresh at a time: a price fetch for new instruments may be running
      const runner = marketRunner(db);
      if (runner.busy) setProgress(t("market.status.waiting"));
      return runner.refresh(opts);
    },
    onSuccess: (r) => setReport(r),
    onSettled: () => {
      setProgress(null);
      return qc.invalidateQueries();
    },
  });
  return { ...mutation, progress, report };
}

/** What a background price fetch says where it was asked from. */
export type AutoPricesStatus =
  | { state: "fetching"; label: string; waiting: boolean }
  | { state: "done"; failed: string[]; incomplete: string[] }
  | { state: "failed"; message: string };

/**
 * Prices for instruments that just came into being (an import, + Instrument) or whose feed changed, fetched in the background
 * through the app's one refresh. The page shows `status`; nothing waits for it.
 */
export function useAutoPrices() {
  const { db } = useDb();
  const qc = useQueryClient();
  const [status, setStatus] = useState<AutoPricesStatus | null>(null);

  const track = useCallback(
    async (wanted: Instrument[], label: string, run: () => Promise<RefreshReport | null>) => {
      const asked = new Set(wanted.map((i) => i.id));
      setStatus({ state: "fetching", label, waiting: marketRunner(db).busy });
      try {
        const report = await run();
        setStatus({
          state: "done",
          failed: (report?.instruments ?? []).filter((r) => asked.has(r.instrumentId) && r.error && !r.noFeed).map((r) => t("market.auto.failedItem", { name: r.name, reason: r.error ?? "" })),
          incomplete: (report?.incompleteHistory ?? []).filter((h) => asked.has(h.instrumentId)).map((h) => h.name),
        });
      } catch (e) {
        setStatus({ state: "failed", message: e instanceof Error ? e.message : String(e) });
      }
      await qc.invalidateQueries();
    },
    [db, qc],
  );

  /** Fetches whichever of these instruments a feed can price and that have no price yet, or need earlier history than they have. */
  const fetchNew = useCallback(
    (ids: string[] | Promise<string[]>) =>
      void (async () => {
        setStatus(null);
        let need: PricesNeeded[];
        try {
          need = await instrumentsNeedingPrices(db, await ids);
        } catch (e) {
          setStatus({ state: "failed", message: e instanceof Error ? e.message : String(e) });
          return;
        }
        if (need.length === 0) return;
        const label = need.some((n) => n.earlier) ? t("market.auto.instruments", { count: need.length }) : t("market.auto.newInstruments", { count: need.length });
        await track(
          need.map((n) => n.instrument),
          label,
          async () => {
            const report = await marketRunner(db).fetchMissing(need.map((n) => n.instrument.id));
            // decisions still waiting replay over the prices and splits just stored, the reconstructions rebuilt first
            if (report) await afterPricesFetched(db);
            return report;
          },
        );
      })(),
    [db, track],
  );

  /** Fetches an edited instrument's whole history again when its feed changed. */
  const refetchEdited = useCallback(
    (before: Instrument, after: Instrument) => {
      if (!refetchAfterEdit(before, after)) return;
      // the old feed's prices go first, so no date keeps the old symbol's close
      void track([after], after.name, () => marketRunner(db).refresh({ instrumentIds: [after.id], force: true, replaceFeedPrices: true, fx: false }));
    },
    [db, track],
  );

  return { status, fetchNew, refetchEdited };
}

/** The prices typed by hand for one instrument, newest first. */
export function useManualPrices(instrumentId: string) {
  const { db } = useDb();
  return useQuery({
    queryKey: ["manualPrices", instrumentId],
    queryFn: async () => (await repo.pricesFor(db, instrumentId)).filter((p) => p.source === MANUAL_SOURCE),
    enabled: instrumentId !== "",
  });
}

/** Takes a manual price back, as a decision: the day is left for the feed to fill at the next refresh. */
export function useRemoveManualPrice() {
  const { db } = useDb();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { instrumentId: string; date: string }) => perform(db, "price.manual.remove", input),
    onSuccess: () => qc.invalidateQueries(),
  });
}

export function useAddManualPrice() {
  const { db } = useDb();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ManualPriceInput) => perform(db, "price.manual.add", input),
    onSuccess: () => qc.invalidateQueries(),
  });
}
