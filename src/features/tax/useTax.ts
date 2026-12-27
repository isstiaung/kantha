import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AnalyticsContext } from "@/core/analytics";
import { allTransferLinks } from "@/core/credits";
import { today, type IsoDate } from "@/core/model/dates";
import {
  capitalGains,
  gainsOptions,
  investmentIncome,
  loadFmv2018,
  loadTaxSettings,
  type CapitalGainsOptions,
  type CapitalGainsReport,
  type Fmv2018Loaded,
  type IncomeOptions,
  type InvestmentIncome,
  type TaxSettings,
} from "@/core/tax";
import { listTaxDocs, type StoredTaxDoc } from "@/core/taxdocs/store";
import { useDb } from "@/app/DbProvider";
import { useAnalytics } from "@/features/returns/useAnalytics";

/** Everything the Tax page's panels read: worked out once here, so every panel shows the same figures. */
export interface TaxData {
  analytics: AnalyticsContext;
  /** The owner's settings (slab rate, surcharge, one instalment, how a fund is taxed, losses as filed). */
  settings: TaxSettings;
  /** The 31 Jan 2018 values, fetched and the owner's own. */
  fmv: Fmv2018Loaded;
  /** What every call into `@/core/tax` on this page is given, so a what-if and a year agree. */
  options: CapitalGainsOptions;
  /** Capital gains by financial year under `options`. */
  report: CapitalGainsReport;
  links: IncomeOptions["links"];
  /** Interest, dividends, TDS and tax paid by financial year. */
  income: InvestmentIncome;
  /** Every tax document on record (AIS, TIS, filed returns, intimations), as read; `taxDocsInForce` says which stand. */
  docs: StoredTaxDoc[];
  today: IsoDate;
}

/** A change made through `perform` with `useDbMutation` reloads all of this: nothing here needs to be refreshed by hand. */
export function useTax(): { tax: TaxData | null; queries: { isPending: boolean; error: unknown }[]; isLoading: boolean; error: unknown } {
  const { db } = useDb();
  const { analytics, isLoading, error } = useAnalytics();
  const settings = useQuery({ queryKey: ["tax", "settings"] as const, queryFn: () => loadTaxSettings(db) });
  const fmv = useQuery({ queryKey: ["tax", "fmv2018"] as const, queryFn: () => loadFmv2018(db) });
  const links = useQuery({ queryKey: ["cashflow", "transferLinks"] as const, queryFn: () => allTransferLinks(db) });
  const docs = useQuery({ queryKey: ["tax", "documents"] as const, queryFn: () => listTaxDocs(db) });
  const day = today();
  const tax = useMemo<TaxData | null>(() => {
    if (!analytics || !settings.data || !fmv.data || !links.data || !docs.data) return null;
    const options: CapitalGainsOptions = { ...gainsOptions(settings.data), fmv2018: fmv.data.values, fmv2018Owner: fmv.data.owner };
    const report = capitalGains(analytics, options);
    const income = investmentIncome(analytics, report, { links: links.data });
    return { analytics, settings: settings.data, fmv: fmv.data, options, report, links: links.data, income, docs: docs.data, today: day };
  }, [analytics, settings.data, fmv.data, links.data, docs.data, day]);
  return { tax, queries: [settings, fmv, links, docs], isLoading, error };
}
