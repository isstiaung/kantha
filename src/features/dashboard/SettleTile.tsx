// The dashboard's line on open items: how many, the money at stake, and the next source to import.
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useDb } from "@/app/DbProvider";
import { today } from "@/core/model/dates";
import { planSourceTitle, settleList, statementsDue } from "@/core/settle";
import { fmtInrCompact } from "@/ui/format";
import { t } from "@/strings";

export function SettleTile() {
  const { db } = useDb();
  const asOf = today();
  const list = useQuery({ queryKey: ["settle", asOf], queryFn: () => settleList(db, asOf) });
  const due = useQuery({ queryKey: ["statements-due", asOf], queryFn: () => statementsDue(db, asOf) });
  if (!list.data) return <div className="mt-2 text-xs text-neutral-400">{list.isError ? t("dashboard.settle.failed") : t("reconcile.settle.working")}</div>;
  const { totals, plan } = list.data;
  // the next source of the plan, by its own name: nothing here reads the wording of an item's title
  const next = plan[0]?.sourceId ? planSourceTitle(plan[0].sourceId) : null;
  return (
    <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
      <Link to="/reconcile" className="text-neutral-600 hover:underline dark:text-neutral-400">
        {totals.count === 0 ? t("dashboard.settle.nothing") : t("dashboard.settle.summary", { count: totals.count, measured: fmtInrCompact(totals.measuredInr), unverified: fmtInrCompact(totals.unverifiedInr) })}
        {next ? ` · ${t("dashboard.settle.nextImport", { source: next })}` : ""}
      </Link>
      <span className="flex shrink-0 gap-3">
        {due.data && due.data.length > 0 && (
          <Link to="/sources" className="text-amber-700 hover:underline dark:text-amber-400">
            {t("dashboard.settle.statementsDue", { count: due.data.length })}
          </Link>
        )}
        <Link to="/sources" className="text-neutral-600 hover:underline dark:text-neutral-400">
          {t("dashboard.settle.allSources")}
        </Link>
      </span>
    </div>
  );
}
