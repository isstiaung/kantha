// A dialog that saves one thing: what it is open on, whether its save is under way, and what went wrong with the last try. One
// state, so that a dialog cannot be closed under its own save, an old error cannot show on the next thing opened, and a save that
// ends closes only the dialog it was made in. `openings` is what tells two openings apart, also of the same thing.
import { useCallback, useRef, useState } from "react";

export type SavingDialogState<T> =
  | { step: "closed"; openings: number }
  | { step: "open"; target: T; openings: number }
  | { step: "saving"; target: T; openings: number }
  | { step: "failed"; target: T; error: unknown; openings: number };

export type SavingDialogEvent<T> =
  | { type: "open"; target: T }
  | { type: "close" }
  | { type: "save" }
  /** The save made in that opening ended. */
  | { type: "saved"; opening: number }
  | { type: "failed"; opening: number; error: unknown };

/** The dialog after an event. An event that has no place in the present step changes nothing: the same state comes back. */
export function nextSavingDialog<T>(state: SavingDialogState<T>, event: SavingDialogEvent<T>): SavingDialogState<T> {
  const { openings } = state;
  switch (event.type) {
    case "open":
      return state.step === "saving" ? state : { step: "open", target: event.target, openings: openings + 1 };
    case "close":
      return state.step === "saving" || state.step === "closed" ? state : { step: "closed", openings };
    case "save":
      return state.step === "open" || state.step === "failed" ? { step: "saving", target: state.target, openings } : state;
    case "saved":
      return state.step === "saving" && event.opening === openings ? { step: "closed", openings } : state;
    case "failed":
      return state.step === "saving" && event.opening === openings ? { step: "failed", target: state.target, error: event.error, openings } : state;
  }
}

/** What a form inside such a dialog needs of it. */
export interface SavingWork {
  /** A save is under way: the dialog stays, and its buttons wait. */
  busy: boolean;
  error: unknown;
  close: () => void;
  /** Runs the save. The dialog closes when it succeeds and `saved` is then told of the result; it stays, with what was typed and
   * the error, when it fails. A second save while one runs does nothing. */
  save: <R>(work: () => Promise<R>, saved?: (result: R) => void) => void;
}

export interface SavingDialog<T> extends SavingWork {
  /** What the dialog is open on; null when it is closed. */
  target: T | null;
  open: (target: T) => void;
}

export function useSavingDialog<T>(): SavingDialog<T> {
  const [state, setState] = useState<SavingDialogState<T>>({ step: "closed", openings: 0 });
  // the present step, read by a second click that comes before the first one is drawn
  const now = useRef(state);
  const send = useCallback((event: SavingDialogEvent<T>): boolean => {
    const next = nextSavingDialog(now.current, event);
    if (next === now.current) return false;
    now.current = next;
    setState(next);
    return true;
  }, []);
  const open = useCallback((target: T) => void send({ type: "open", target }), [send]);
  const close = useCallback(() => void send({ type: "close" }), [send]);
  const save = useCallback(
    <R>(work: () => Promise<R>, saved?: (result: R) => void) => {
      if (!send({ type: "save" })) return;
      const opening = now.current.openings;
      void work().then(
        (result) => {
          send({ type: "saved", opening });
          saved?.(result);
        },
        (error: unknown) => send({ type: "failed", opening, error }),
      );
    },
    [send],
  );
  return { target: state.step === "closed" ? null : state.target, busy: state.step === "saving", error: state.step === "failed" ? state.error : null, open, close, save };
}
