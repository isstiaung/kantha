import { t } from "@/strings";
import { ErrorText } from "./primitives";
import type { TaskState } from "./task";

/** What a task has to say, in one line under its buttons: grey while it works and when it was cancelled, green only when it is done,
 * red when it failed. Both places are always there, so a screen reader is told of a text that comes into them. */
export function TaskLine({ state, className = "" }: { state: TaskState; className?: string }) {
  const said = state.step === "working" ? state.label : state.step === "done" ? state.text : state.step === "cancelled" ? t("app.state.cancelled") : null;
  const tone = state.step === "done" ? "text-emerald-700 dark:text-emerald-400" : "text-neutral-600 dark:text-neutral-400";
  return (
    <>
      <div role="status" className={said ? `${className} break-words text-xs ${tone}` : "sr-only"}>
        {said}
      </div>
      <div role="alert" className={state.step === "failed" ? className : "sr-only"}>
        {state.step === "failed" && <ErrorText error={state.error} />}
      </div>
    </>
  );
}

/** What a card says after its work: green when something was done, grey when it was cancelled. */
export function SaidLine({ text, className = "" }: { text: string | null; className?: string }) {
  if (!text) return null;
  const tone = text === t("app.state.cancelled") ? "text-neutral-600 dark:text-neutral-400" : "text-emerald-700 dark:text-emerald-400";
  return (
    <div role="status" className={`${className} break-all text-xs ${tone}`}>
      {text}
    </div>
  );
}
