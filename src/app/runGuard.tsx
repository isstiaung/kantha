// While an import or a rebuild runs, leaving its page would drop its progress and its password prompt (both live on the page), so
// a password the run asks for could never be given and the run would wait for ever. The run says it is running; the layout blocks
// every move to another page while any run is, and says why in the app's own dialog.
import { useEffect, useId, useSyncExternalStore, type ReactNode } from "react";
import { useBlocker } from "react-router";
import { t } from "@/strings";
import { list } from "@/strings/format";
import { Button, Dialog } from "@/ui/primitives";
import { JobProgress } from "./JobProgress";
import { noteJob, runningJobs, watchJobs } from "./jobs";

/** What is running now, kept up to date on the page that asks. */
export const useJobs = (): ReadonlyMap<string, string> => useSyncExternalStore(watchJobs, runningJobs, runningJobs);

/** Marks `label` (an import) as running while `running` is true: the app stays on this page until it ends, and does not lock. */
export function useGuardWhileRunning(label: string, running: boolean): void {
  const id = useId();
  useEffect(() => {
    noteJob(id, running ? label : null);
    return () => noteJob(id, null);
  }, [id, label, running]);
}

/** Blocks every move to another page while something runs. Used once, around the pages. */
export function RunGuard({ children }: { children: ReactNode }) {
  const runs = useJobs();
  const blocker = useBlocker(({ currentLocation, nextLocation }) => runs.size > 0 && currentLocation.pathname !== nextLocation.pathname);
  // the run ended while the dialog was up: close it and stay, so the run's result is seen; the next click on a page goes there
  useEffect(() => {
    if (blocker.state === "blocked" && runs.size === 0) blocker.reset();
  }, [blocker, runs.size]);
  // the runs by name, joined as the language joins a list ("The import and the rebuild")
  const what = list([...runs.values()]);
  return (
    <>
      {children}
      <JobProgress />
      <Dialog open={blocker.state === "blocked"} onClose={() => blocker.reset?.()} title={t("app.running.title")} width="max-w-md">
        <div className="space-y-4 text-sm">
          <p>{runs.size === 0 ? t("app.running.messageUnnamed") : t("app.running.message", { count: runs.size, what })}</p>
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => blocker.reset?.()}>
              {t("app.running.stay")}
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
