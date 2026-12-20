// While an import or a rebuild runs, leaving its page would drop its progress and its password prompt (both live on the page), so
// a password the run asks for could never be given and the run would wait for ever. The run says it is running; the layout blocks
// every move to another page while any run is, and says why in the app's own dialog.
import { createContext, useContext, useEffect, useId, useState, type ReactNode } from "react";
import { useBlocker } from "react-router";
import { Button, Dialog } from "@/ui/primitives";

type Register = (id: string, label: string | null) => void;

const RunGuardContext = createContext<Register>(() => {});

/** Marks `label` (an import, the rebuild) as running while `running` is true: the app stays on this page until it ends. */
export function useGuardWhileRunning(label: string, running: boolean): void {
  const register = useContext(RunGuardContext);
  const id = useId();
  useEffect(() => {
    register(id, running ? label : null);
    return () => register(id, null);
  }, [register, id, label, running]);
}

/** Holds the runs in progress and blocks navigation while there is one. Used once, around the pages. */
export function RunGuard({ children }: { children: ReactNode }) {
  const [runs, setRuns] = useState<ReadonlyMap<string, string>>(new Map());
  const [register] = useState<Register>(() => (id: string, label: string | null) =>
    setRuns((m) => {
      if ((m.get(id) ?? null) === label) return m;
      const next = new Map(m);
      if (label === null) next.delete(id);
      else next.set(id, label);
      return next;
    }),
  );
  const blocker = useBlocker(({ currentLocation, nextLocation }) => runs.size > 0 && currentLocation.pathname !== nextLocation.pathname);
  // the run ended while the dialog was up: close it and stay, so the run's result is seen; the next click on a page goes there
  useEffect(() => {
    if (blocker.state === "blocked" && runs.size === 0) blocker.reset();
  }, [blocker, runs.size]);
  const what = [...runs.values()];
  return (
    <RunGuardContext.Provider value={register}>
      {children}
      <Dialog open={blocker.state === "blocked"} onClose={() => blocker.reset?.()} title="Still running" width="max-w-md">
        <div className="space-y-4 text-sm">
          <p>
            {what.length ? what.join(" and ") : "A run"} {what.length > 1 ? "are" : "is"} still in progress on this page. Stay here until it finishes: its progress and any password it asks for show only on this page.
          </p>
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => blocker.reset?.()}>
              Stay on this page
            </Button>
          </div>
        </div>
      </Dialog>
    </RunGuardContext.Provider>
  );
}
