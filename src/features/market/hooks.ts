// TanStack Query hooks for the Market page. Prices feed the engine, so every write here invalidates everything.
import { useCallback, useState, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { afterPricesFetched, perform } from "@/core/decisions";
import { useDb } from "@/app/DbProvider";
import { readAgain } from "@/app/queries";
import type { Instrument } from "@/core/db/schema";
import {
  getMarketSettings,
  instrumentsNeedingPrices,
  latestFxRates,
  latestPrices,
  MANUAL_SOURCE,
  quietNoFeed,
  refetchAfterEdit,
  refreshUnderWay,
  type ManualPriceInput,
  type PricesNeeded,
  type RefreshReport,
  type RefreshStatus,
} from "@/core/market";
import { today } from "@/core/model/dates";
import { heldValuedBy } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { marketRunner } from "./runner";
import { newestOnly } from "./newestOnly";
import { DEMO } from "@/demo/demo";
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

/**
 * The app's one refresh as the Market page shows it. How it stands is the runner's to say, not this page's: leaving the page and
 * coming back shows the refresh in progress, and `start` asks for nothing while one is on its way.
 */
export function useRefreshMarket(): { status: RefreshStatus; underWay: boolean; start: (args: RefreshArgs) => void } {
  const { db } = useDb();
  const qc = useQueryClient();
  // one refresh at a time: a price fetch for new instruments may be running
  const runner = marketRunner(db);
  const status = useSyncExternalStore(runner.subscribe, runner.status);
  const start = useCallback(
    (args: RefreshArgs) => {
      if (refreshUnderWay(runner.status())) return;
      const reload = () => void qc.invalidateQueries();
      // how it went is in `status`
      runner.refresh({ ...(args.instrumentIds ? { instrumentIds: args.instrumentIds } : {}), ...(args.force ? { force: true } : {}) }).then(reload, reload);
    },
    [runner, qc],
  );
  return { status, underWay: refreshUnderWay(status), start };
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
  // asked again before the first fetch ended: what is shown is the newer one's, whichever ends last
  const [newest] = useState(newestOnly);

  const track = useCallback(
    async (wanted: Instrument[], label: string, run: () => Promise<RefreshReport | null>) => {
      const asked = new Set(wanted.map((i) => i.id));
      const isNewest = newest();
      setStatus({ state: "fetching", label, waiting: marketRunner(db).busy });
      try {
        const report = await run();
        const done: AutoPricesStatus = {
          state: "done",
          failed: (report?.instruments ?? []).filter((r) => asked.has(r.instrumentId) && r.error && !r.noFeed).map((r) => t("market.auto.failedItem", { name: r.name, reason: r.error ?? "" })),
          incomplete: (report?.incompleteHistory ?? []).filter((h) => asked.has(h.instrumentId)).map((h) => h.name),
        };
        if (isNewest()) setStatus(done);
      } catch (e) {
        if (isNewest()) setStatus({ state: "failed", message: e instanceof Error ? e.message : String(e) });
      }
      await qc.invalidateQueries();
    },
    [db, qc, newest],
  );

  /** Fetches whichever of these instruments a feed can price and that have no price yet, or need earlier history than they have. */
  const fetchNew = useCallback(
    (ids: string[] | Promise<string[]>) =>
      void (async () => {
        if (DEMO) return;
        // the line of a fetch that ended goes; that of one still running stays
        setStatus((s) => (s?.state === "fetching" ? s : null));
        let need: PricesNeeded[];
        try {
          need = await instrumentsNeedingPrices(db, await ids);
        } catch (e) {
          newest();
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
      if (DEMO || !refetchAfterEdit(before, after)) return;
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
    onSettled: readAgain(qc),
  });
}

export function useAddManualPrice() {
  const { db } = useDb();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ManualPriceInput) => perform(db, "price.manual.add", input),
    onSettled: readAgain(qc),
  });
}
