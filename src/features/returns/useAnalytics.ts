import { useMemo } from "react";
import { buildAnalytics, type AnalyticsContext } from "@/core/analytics";
import type { EngineInput } from "@/core/engine/valuation";
import { useAppSettings, useEngineInput } from "@/app/queries";

/** One set of indexes for one load of the data, shared by the pages that use them and kept when a page is left. */
const built = new WeakMap<EngineInput, { staleDays: number | undefined; analytics: AnalyticsContext }>();
export function analyticsOf(input: EngineInput, staleDays: number | undefined): AnalyticsContext {
  const had = built.get(input);
  if (had && had.staleDays === staleDays) return had.analytics;
  const analytics = buildAnalytics({ ...input, staleDays });
  built.set(input, { staleDays, analytics });
  return analytics;
}

/** Engine input plus the analytics indexes, rebuilt only when the ledger or settings change. */
export function useAnalytics(): { analytics: AnalyticsContext | null; isLoading: boolean; error: unknown } {
  const input = useEngineInput();
  const settings = useAppSettings();
  const staleDays = settings.data?.staleDays;
  const analytics = useMemo(() => (input.data ? analyticsOf(input.data, staleDays) : null), [input.data, staleDays]);
  // a failed load is said as such, never shown as "no data yet"
  return { analytics, isLoading: input.isLoading, error: input.error ?? settings.error };
}
