import { useMemo } from "react";
import { t } from "@/strings";
import type { TaxData } from "./useTax";

/** The names the Tax page shows a holding and an account by: the app's own. */
export function useNames(tax: TaxData) {
  return useMemo(() => {
    const { instruments, accounts } = tax.analytics.ctx;
    return {
      instrument: (id: string | null): string => (id === null ? undefined : instruments.get(id)?.name) ?? t("tax.year.unknownHolding"),
      account: (id: string): string => {
        const a = accounts.get(id);
        return a ? `${a.institution} · ${a.name}` : t("tax.year.unknownAccount");
      },
    };
  }, [tax.analytics]);
}
export type Names = ReturnType<typeof useNames>;
