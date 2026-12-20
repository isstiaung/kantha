import { useMemo } from "react";
import { buildAnalytics, type AnalyticsContext } from "@/core/analytics";
import { useAppSettings, useEngineInput } from "@/app/queries";

/** Engine input plus the analytics indexes, rebuilt only when the ledger or settings change. */
export function useAnalytics(): { analytics: AnalyticsContext | null; isLoading: boolean; error: unknown } {
  const input = useEngineInput();
  const settings = useAppSettings();
  const staleDays = settings.data?.staleDays;
  const analytics = useMemo(() => (input.data ? buildAnalytics({ ...input.data, staleDays }) : null), [input.data, staleDays]);
  // a failed load is said as such, never shown as "no data yet"
  return { analytics, isLoading: input.isLoading, error: input.error ?? settings.error };
}
