// On every page while the figures are of part of the data: a rebuild did not reach its end, or an import was taken out
// for a file that then never went in.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import { forgetRemoved, leftOut } from "@/core/importers/unfinished";
import { withLedgerLock } from "@/core/ledgerLock";
import { unfinishedRebuild } from "@/core/rebuild/unfinished";
import type { SettingsOpenState } from "@/features/settings/RebuildFromStatements";
import { asWritten, t } from "@/strings";
import { useDb } from "./DbProvider";
import { useJobs } from "./runGuard";

const BAR = "border-b border-amber-200 bg-amber-50 px-6 py-1.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300";

export function UnfinishedNotice() {
  const { db } = useDb();
  const { pathname } = useLocation();
  const running = useJobs().size > 0;
  const { data } = useQuery({ queryKey: ["rebuildUnfinished"], queryFn: () => unfinishedRebuild(db) });
  // Settings says it in full, beside the button that carries on
  if (!data || running || pathname === "/settings") return null;
  return (
    <div role="status" className={BAR}>
      {t("app.unfinishedRebuild.message")}{" "}
      <Link to="/settings" state={{ rebuild: true } satisfies SettingsOpenState} className="underline">
        {t("app.unfinishedRebuild.open")}
      </Link>
    </div>
  );
}

/** Each import taken out for a file that is not in (importers/unfinished.ts), until one of the two is imported or the user leaves it. */
export function ImportLeftOutNotice() {
  const { db } = useDb();
  const qc = useQueryClient();
  const running = useJobs().size > 0;
  const { data } = useQuery({ queryKey: ["importsLeftOut"], queryFn: () => leftOut(db) });
  if (!data || data.length === 0 || running) return null;
  async function leave(batchId: string) {
    await withLedgerLock(db, () => forgetRemoved(db, [batchId]));
    await qc.invalidateQueries({ queryKey: ["importsLeftOut"] });
  }
  return (
    <div role="status" className={BAR}>
      {data.map((r) => {
        const file = asWritten(r.replacedBy.filename);
        return (
          <div key={r.batchId}>
            {r.filename === r.replacedBy.filename ? t("app.importLeftOut.same", { file }) : t("app.importLeftOut.replaced", { earlier: asWritten(r.filename), file })}{" "}
            <Link to="/import" className="underline">
              {t("app.importLeftOut.open")}
            </Link>{" "}
            <button type="button" className="underline" onClick={() => void leave(r.batchId)}>
              {t("app.importLeftOut.leave")}
            </button>
          </div>
        );
      })}
    </div>
  );
}
