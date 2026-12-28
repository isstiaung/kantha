// One piece of work a button starts (an export, saving a file, a password kept): idle, working, and one way of ending. One state,
// so that a page cannot say "Saved" and an error together, or show a cancel in the green of something done.
import { useCallback } from "react";
import { useSteps } from "./useSteps";

export type TaskState =
  | { step: "idle" }
  /** `of` is which of a card's buttons started it; `label` what it is at, when it says. */
  | { step: "working"; of: string | null; label: string | null }
  | { step: "done"; text: string | null }
  | { step: "cancelled" }
  | { step: "failed"; error: unknown };

export type TaskEvent =
  | { type: "start"; of: string | null }
  | { type: "say"; label: string }
  | { type: "done"; text: string | null }
  | { type: "cancel" }
  | { type: "fail"; error: unknown }
  /** What was said of the last one goes: another thing is being started. */
  | { type: "clear" };

/** The task after an event. An event with no place in the present step changes nothing: the same state comes back. */
export function nextTask(state: TaskState, event: TaskEvent): TaskState {
  const working = state.step === "working";
  switch (event.type) {
    case "start":
      return working ? state : { step: "working", of: event.of, label: null };
    case "say":
      return working ? { ...state, label: event.label } : state;
    case "done":
      return working ? { step: "done", text: event.text } : state;
    case "cancel":
      return working ? { step: "cancelled" } : state;
    case "fail":
      return working ? { step: "failed", error: event.error } : state;
    case "clear":
      return working || state.step === "idle" ? state : { step: "idle" };
  }
}

/** What the work answers: a text to show as done, nothing to show, or `CANCELLED` when the user stopped it before it did anything. */
export const CANCELLED = Symbol("cancelled");
export type TaskResult = string | void | typeof CANCELLED;

export interface Task {
  state: TaskState;
  busy: boolean;
  /** Which button's work is under way. */
  workingOn: string | null;
  /** Runs the work; one at a time, so a second one while it runs is not started. Resolves to whether it was done. */
  run: (work: (say: (label: string) => void) => Promise<TaskResult>, of?: string) => Promise<boolean>;
  clear: () => void;
}

const IDLE: TaskState = { step: "idle" };

export function useTask(): Task {
  const { state, send } = useSteps(nextTask, IDLE);
  const run = useCallback<Task["run"]>(
    async (work, of) => {
      if (!send({ type: "start", of: of ?? null })) return false;
      try {
        const result = await work((label) => void send({ type: "say", label }));
        send(result === CANCELLED ? { type: "cancel" } : { type: "done", text: result ?? null });
        return result !== CANCELLED;
      } catch (error) {
        send({ type: "fail", error });
        return false;
      }
    },
    [send],
  );
  const clear = useCallback(() => void send({ type: "clear" }), [send]);
  return { state, busy: state.step === "working", workingOn: state.step === "working" ? state.of : null, run, clear };
}
