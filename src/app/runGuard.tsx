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

// Work on a page that is not running but would be lost by leaving it (an import picked and not yet imported): leaving is asked about.
let unfinished: ReadonlyMap<string, string> = new Map();
const unfinishedListeners = new Set<() => void>();
const watchUnfinished = (l: () => void) => (unfinishedListeners.add(l), () => void unfinishedListeners.delete(l));
const unfinishedNow = () => unfinished;
function noteUnfinished(id: string, label: string | null): void {
  if ((unfinished.get(id) ?? null) === label) return;
  const next = new Map(unfinished);
  if (label === null) next.delete(id);
  else next.set(id, label);
  unfinished = next;
  for (const l of [...unfinishedListeners]) l();
}

/** While `on`, leaving the page (by the menu, a link or Back) asks first, naming `label`: what was picked and typed on it would be lost. */
export function useAskBeforeLeaving(label: string, on: boolean): void {
  const id = useId();
  useEffect(() => {
    noteUnfinished(id, on ? label : null);
    return () => noteUnfinished(id, null);
  }, [id, label, on]);
}

/** Blocks every move to another page while something runs, and asks before one that would lose unfinished work. Used once, around the pages. */
export function RunGuard({ children }: { children: ReactNode }) {
  const runs = useJobs();
  const left = useSyncExternalStore(watchUnfinished, unfinishedNow, unfinishedNow);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => (runs.size > 0 || left.size > 0) && currentLocation.pathname !== nextLocation.pathname);
  // the run ended while the dialog was up: close it and stay, so the run's result is seen; the next click on a page goes there
  useEffect(() => {
    if (blocker.state === "blocked" && runs.size === 0 && left.size === 0) blocker.reset();
  }, [blocker, runs.size, left.size]);
  // the runs by name, joined as the language joins a list ("The import and the rebuild")
  const what = list([...runs.values()]);
  return (
    <>
      {children}
      <JobProgress />
      <Dialog open={blocker.state === "blocked" && runs.size === 0 && left.size > 0} onClose={() => blocker.reset?.()} title={t("app.leaving.title")} width="max-w-md">
        <div className="space-y-4 text-sm">
          <p>{t("app.leaving.message", { what: list([...left.values()]) })}</p>
          <div className="flex justify-end gap-2">
            <Button variant="danger" onClick={() => blocker.proceed?.()}>
              {t("app.leaving.leave")}
            </Button>
            <Button variant="primary" onClick={() => blocker.reset?.()}>
              {t("app.running.stay")}
            </Button>
          </div>
        </div>
      </Dialog>
      <Dialog open={blocker.state === "blocked" && (runs.size > 0 || left.size === 0)} onClose={() => blocker.reset?.()} title={t("app.running.title")} width="max-w-md">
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
