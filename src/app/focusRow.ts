// Arriving on a page at one row of it: the page that leads there names the row in what it passes the router (`focusOn`), and
// the page come to brings that row into view once and marks it for a moment (`useFocusRow`). A link that only opens a page
// leaves its reader to find the row it was about.
import { useCallback, useEffect, useState } from "react";
import { useLocation } from "react-router";
import { useViewState } from "./viewState";

/** What a link passes the router to land on a row: `<Link to="/market" state={focusOn(instrumentId)}>`. */
export interface FocusState {
  /** What the row is known by on the page come to: an account's, a holding's or a transaction's id, or a part of the page by its name. */
  focus: string;
}

export const focusOn = (id: string): FocusState => ({ focus: id });

/** The row a router state asks for; null for any other state, or none. */
export function focusOf(state: unknown): string | null {
  if (typeof state !== "object" || state === null) return null;
  const focus = (state as { focus?: unknown }).focus;
  return typeof focus === "string" && focus !== "" ? focus : null;
}

/** How long a row come to stays marked. */
const MARKED_MS = 4000;
const ATTR = "data-focus-row";
/** What a reader does to a page they have taken in hand. */
const USER_ACTS = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
/** Clear of the Back line and of a table's headings, which both stay in view above the row. */
const PLACED = "scroll-mt-28";
const MARK = "bg-amber-50 dark:bg-amber-950/40";
const FADES = "transition-colors duration-700 motion-reduce:transition-none";

/** The classes of a row that can be come to: `marked` while it is the one pointed out, `fades` once it has been. */
export function focusRowClass(className: string, marked: boolean, fades: boolean): string {
  return [PLACED, className, fades ? FADES : "", marked ? MARK : ""].filter((c) => c !== "").join(" ");
}

export interface FocusRow {
  /**
   * The row the page that led here asked for, null when none was. A page draws it even where a filter, a fold or a "first 50"
   * would leave it out.
   */
  asked: string | null;
  /** What a row is given so that it can be found and marked: `<tr {...focus.row(a.id, "hover:bg-neutral-50")}>`. */
  row: (id: string, className?: string) => { [ATTR]: string; className: string };
  /** Brings a row of the page on screen into view and marks it, now: for a link that stays on its page. */
  show: (id: string) => void;
}

/**
 * The row a page was opened on, brought into view when it is first drawn and marked for a moment. Once for a stop of the
 * trail: a page come back to is where it was left (viewState.ts), not at the row again.
 */
export function useFocusRow(): FocusRow {
  const asked = focusOf(useLocation().state);
  const [arrived, setArrived] = useViewState("focusRow.arrived", false);
  const [wanted, setWanted] = useState<string | null>(null);
  const [marked, setMarked] = useState<string | null>(null);
  /** The row last marked: it alone fades, so that no other row's own colours are slowed. */
  const [last, setLast] = useState<string | null>(null);
  const seeking = wanted ?? (arrived ? null : asked);

  // after every draw while a row is looked for: it is there once the page has read what it shows
  useEffect(() => {
    if (seeking === null) return;
    const el = [...document.querySelectorAll<HTMLElement>(`[${ATTR}]`)].find((e) => e.getAttribute(ATTR) === seeking);
    if (!el) return;
    if (wanted !== null) setWanted(null);
    else setArrived(true);
    setMarked(seeking);
    setLast(seeking);
    el.scrollIntoView({ block: "start" });
  });

  // a row not drawn by the time the reader takes the page in hand is not gone to any more: the page is theirs, and a row
  // that turns up later (a list they widened) must not pull it away from them
  useEffect(() => {
    if (seeking === null) return;
    const stop = () => {
      setWanted(null);
      setArrived(true);
    };
    for (const e of USER_ACTS) window.addEventListener(e, stop, { passive: true });
    return () => {
      for (const e of USER_ACTS) window.removeEventListener(e, stop);
    };
  }, [seeking, setArrived]);

  useEffect(() => {
    if (marked === null) return;
    const timer = setTimeout(() => setMarked(null), MARKED_MS);
    return () => clearTimeout(timer);
  }, [marked]);

  const row = useCallback((id: string, className = "") => ({ [ATTR]: id, className: focusRowClass(className, marked === id, last === id) }), [marked, last]);
  const show = useCallback((id: string) => setWanted(id), []);
  return { asked, row, show };
}
