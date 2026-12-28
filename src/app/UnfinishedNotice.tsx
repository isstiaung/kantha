// On every page while a rebuild did not reach its end: until it is carried on, each figure is of part of the data.
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import { unfinishedRebuild } from "@/core/rebuild/unfinished";
import { t } from "@/strings";
import { useDb } from "./DbProvider";
import { useJobs } from "./runGuard";

export function UnfinishedNotice() {
  const { db } = useDb();
  const { pathname } = useLocation();
  const running = useJobs().size > 0;
  const { data } = useQuery({ queryKey: ["rebuildUnfinished"], queryFn: () => unfinishedRebuild(db) });
  // Settings says it in full, beside the button that carries on
  if (!data || running || pathname === "/settings") return null;
  return (
    <div role="status" className="border-b border-amber-200 bg-amber-50 px-6 py-1.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
      {t("app.unfinishedRebuild.message")}{" "}
      <Link to="/settings" className="underline">
        {t("app.unfinishedRebuild.open")}
      </Link>
    </div>
  );
}
