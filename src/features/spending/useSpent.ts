// Spending as the pages read it: Cash flow's entries for the ledger, named and filed, with the owner's marks. One place, so
// that Spending and the transactions opened from it read the same.
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { cashFlow, type PayerMarks } from "@/core/cashflow";
import { creditMarks, payerMarks } from "@/core/cashflow/marks";
import { allTransferLinks } from "@/core/credits";
import { spending, type Spending } from "@/core/spending";
import { claimMarks } from "@/core/spending/claims";
import { merchantMarks } from "@/core/spending/marks";
import { useDb } from "@/app/DbProvider";
import { useAnalytics } from "@/features/returns/useAnalytics";
import type { AnalyticsContext } from "@/core/analytics";
import type { Loadable } from "@/ui/loadState";

export function useSpent(): { spent: Spending | null; analytics: AnalyticsContext | null; payers: PayerMarks | undefined; queries: readonly Loadable[] } {
  const { db } = useDb();
  const { analytics, queries } = useAnalytics();
  const links = useQuery({ queryKey: ["cashflow", "transferLinks"] as const, queryFn: () => allTransferLinks(db) });
  const payers = useQuery({ queryKey: ["cashflow", "payers"] as const, queryFn: () => payerMarks(db) });
  const credits = useQuery({ queryKey: ["cashflow", "credits"] as const, queryFn: () => creditMarks(db) });
  const marks = useQuery({ queryKey: ["spending", "merchants"] as const, queryFn: () => merchantMarks(db) });
  const claims = useQuery({ queryKey: ["spending", "claims"] as const, queryFn: () => claimMarks(db) });
  const spent = useMemo<Spending | null>(() => {
    if (!analytics || !links.data || !payers.data || !credits.data || !marks.data || !claims.data) return null;
    const { accounts, transactions } = analytics.input;
    const flow = cashFlow({ accounts, transactions, links: links.data, marks: payers.data, credits: credits.data, rate: (c, d) => analytics.ctx.fx.rate(c, analytics.ctx.baseCurrency, d) });
    return spending({ accounts, transactions, links: links.data, entries: flow.entries, marks: marks.data, claims: claims.data });
  }, [analytics, links.data, payers.data, credits.data, marks.data, claims.data]);
  return { spent, analytics, payers: payers.data, queries: [...queries, links, payers, credits, marks, claims] };
}
