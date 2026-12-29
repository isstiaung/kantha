// What a long job is at, over the page it was started from: a backup, a restore, deleting. It comes when the job says its first step
// and stays until the job ends or stops saying (a restore that asks for a password).
import { useEffect, useState, useSyncExternalStore } from "react";
import { t } from "@/strings";
import { Dialog, ProgressBar } from "@/ui/primitives";
import { jobStep, watchJobs } from "./jobs";

/** A job done sooner than this shows nothing. */
const SHOW_AFTER_MS = 200;

export function JobProgress() {
  const step = useSyncExternalStore(watchJobs, jobStep, jobStep);
  const saying = step !== null;
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!saying) {
      setShown(false);
      return;
    }
    const soon = setTimeout(() => setShown(true), SHOW_AFTER_MS);
    return () => clearTimeout(soon);
  }, [saying]);
  return (
    <Dialog open={saying && shown} onClose={() => {}} title={step?.title ?? ""} width="max-w-md" busy>
      <div className="space-y-3 text-sm">
        {/* a count goes up many times a second: a screen reader is told of each new step, not of each number */}
        <p aria-live={step?.total === undefined ? "polite" : "off"} className="num">
          {step?.text}
        </p>
        <ProgressBar done={step?.done} total={step?.total} />
        <p className="text-xs text-neutral-500">{t("app.running.keepOpen")}</p>
      </div>
    </Dialog>
  );
}
