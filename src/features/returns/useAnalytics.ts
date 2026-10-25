import { useMemo } from "react";
import { buildAnalytics, type AnalyticsContext } from "@/core/analytics";
import { useAppSettings, useEngineInput } from "@/app/queries";

/** Engine input plus the analytics indexes, rebuilt only when the ledger or settings change. */
export function useAnalytics(): { analytics: AnalyticsContext | null; isLoading: boolean } {
  const input = useEngineInput();
  const settings = useAppSettings();
  const staleDays = settings.data?.staleDays;
  const analytics = useMemo(() => (input.data ? buildAnalytics({ ...input.data, staleDays }) : null), [input.data, staleDays]);
  return { analytics, isLoading: input.isLoading };
}
