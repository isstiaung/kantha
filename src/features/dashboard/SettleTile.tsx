// The dashboard's line on open items: how many, the money at stake, and the next source to import.
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useDb } from "@/app/DbProvider";
import { today } from "@/core/model/dates";
import { settleList } from "@/core/settle";
import { fmtInrCompact } from "@/ui/format";

export function SettleTile() {
  const { db } = useDb();
  const asOf = today();
  const list = useQuery({ queryKey: ["settle", asOf], queryFn: () => settleList(db, asOf) });
  if (!list.data) return <div className="mt-2 text-xs text-neutral-400">{list.isError ? "Open items could not be worked out" : "Working out open items…"}</div>;
  const { totals, plan } = list.data;
  return (
    <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
      <Link to="/reconcile" className="text-neutral-600 hover:underline dark:text-neutral-400">
        {totals.count === 0 ? "Nothing to settle" : `${totals.count} to settle · ${fmtInrCompact(totals.measuredInr)} off or unrecorded · ${fmtInrCompact(totals.unverifiedInr)} unverified`}
        {plan[0] ? ` · next import: ${plan[0].title.replace(/^Import /, "")}` : ""}
      </Link>
      <Link to="/sources" className="shrink-0 text-neutral-600 hover:underline dark:text-neutral-400">
        All sources →
      </Link>
    </div>
  );
}
