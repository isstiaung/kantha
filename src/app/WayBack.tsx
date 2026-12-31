// The app's own Back: a line above the page that names the page it goes to, Cmd+[ and Cmd+] on a Mac, and the page's scroll box
// put back where it was left. What the page itself was showing comes back by viewState.ts.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router";
import { t } from "@/strings";
import { isJump, nextTrail, pageOf, scrollOnArrival, stopId, trailAsText, trailFromText, wayBack, wayForward, type Trail, type Way } from "./trail";
import { carryViews, keepOnlyStops } from "./viewState";

/** How long a page come back to is waited for to grow to where it was scrolled, while its figures load. */
const WAIT_FOR_PAGE_MS = 3000;
const USER_SCROLLS = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
/** Where the trail is kept while the window lives: it has pages' addresses in it and nothing else. */
const STORE = "kantha.trail";
const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);

function storedTrail(): Trail {
  try {
    return trailFromText(globalThis.sessionStorage?.getItem(STORE) ?? null);
  } catch {
    return trailFromText(null);
  }
}

export interface WayBackState {
  back: Way | null;
  forward: Way | null;
  /** What the page on screen is shown at, for `ShownAt`. */
  shownAt: { stop: string; turn: number };
  /** The menu's link to the page on screen was clicked: the page is to start afresh when the window has come to its new stop. */
  startAfresh: () => void;
}

/** Keeps the trail, and the scroll of `box` (whose content is `content`) for each stop of it. */
export function useWayBack(box: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>): WayBackState {
  const location = useLocation();
  const move = useNavigationType();
  const [trail, setTrail] = useState(storedTrail);
  const [turn, setTurn] = useState(0);
  const scrolls = useRef(new Map<string, number>());
  /** The stop whose scroll is being kept; null while a page come back to is still being put where it was. */
  const keeping = useRef<string | null>(null);
  /** The stop shown before this one. */
  const last = useRef<{ id: string; page: string } | null>(null);
  const afresh = useRef(false);
  const path = location.pathname + location.search;
  const id = stopId({ key: location.key, path });
  /** The page opened another part of itself (trail.ts, `JUMP`): a stop Back returns from, shown from its top. */
  const jump = isJump(location.state);

  useLayoutEffect(() => {
    const was = last.current;
    const samePage = was !== null && was.page === pageOf(path) && was.id !== id;
    const anew = afresh.current && samePage;
    afresh.current = false;
    last.current = { id, page: pageOf(path) };
    // the same page under a new stop (only its query changed) goes on as it was, the parts of it not on screen too
    if (samePage && !anew && move !== "POP") carryViews(was.id, id);
    if (anew) setTurn((n) => n + 1);
    setTrail((before) => {
      const now = nextTrail(before, move, jump ? { key: location.key, path, jump: true } : { key: location.key, path });
      if (now !== before) {
        const ids = new Set(now.stops.map(stopId));
        keepOnlyStops(ids);
        for (const stop of [...scrolls.current.keys()]) if (!ids.has(stop)) scrolls.current.delete(stop);
        try {
          globalThis.sessionStorage?.setItem(STORE, trailAsText(now));
        } catch {
          // no store (a private window): Back is then not offered after the window is loaded again
        }
      }
      return now;
    });
    const el = box.current;
    if (!el) return;
    const want = scrollOnArrival(move, scrolls.current.get(id), samePage && !jump, anew);
    if (want === null) {
      keeping.current = id;
      scrolls.current.set(id, el.scrollTop);
      return;
    }
    el.scrollTop = want;
    if (el.scrollTop >= want - 1) {
      keeping.current = id;
      return;
    }
    // the page is shorter than it was while its figures load: it is put back as it grows, unless the user scrolls first
    keeping.current = null;
    const done = () => {
      watch.disconnect();
      clearTimeout(late);
      for (const e of USER_SCROLLS) el.removeEventListener(e, done);
      keeping.current = id;
    };
    const watch = new ResizeObserver(() => {
      el.scrollTop = want;
      if (el.scrollTop >= want - 1) done();
    });
    if (content.current) watch.observe(content.current);
    const late = setTimeout(done, WAIT_FOR_PAGE_MS);
    for (const e of USER_SCROLLS) el.addEventListener(e, done, { passive: true });
    return done;
    // a stop is come to once: its id says which
  }, [id]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onScroll = () => {
      if (keeping.current !== null) scrolls.current.set(keeping.current, el.scrollTop);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [box]);

  const back = useMemo(() => wayBack(trail), [trail]);
  const forward = useMemo(() => wayForward(trail), [trail]);
  const navigate = useNavigate();
  useEffect(() => {
    // Cmd+[ and Cmd+], as in a browser on a Mac. Not under a dialog, which is closed first.
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || (e.key !== "[" && e.key !== "]")) return;
      if (document.querySelector("dialog[open]")) return;
      const to = e.key === "[" ? back : forward;
      if (!to) return;
      e.preventDefault();
      void navigate(to.steps);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [back, forward, navigate]);

  const shownAt = useMemo(() => ({ stop: id, turn }), [id, turn]);
  const startAfresh = useCallback(() => void (afresh.current = true), []);
  return { back, forward, shownAt, startAfresh };
}

/**
 * The line above a page that goes back to the page before it; nothing where there is none. It stays in view as the page scrolls.
 * `nameOf` names a page by its address.
 */
export function BackLink({ to, nameOf }: { to: Way | null; nameOf: (path: string) => string | null }) {
  const navigate = useNavigate();
  const here = useLocation().pathname;
  if (!to) return null;
  // back within the page (from a part of it a jump led to): the page's name would say nothing of where
  const page = pageOf(to.stop.path) === here ? null : nameOf(to.stop.path);
  const says = page ? t("app.back.to", { page }) : t("app.back.plain");
  return (
    <div className="back-line sticky top-0 z-10 -mx-6 -mt-6 mb-2 bg-neutral-50/95 px-6 pb-1 pt-2 backdrop-blur-sm dark:bg-neutral-950/95">
      <button
        type="button"
        title={IS_MAC ? t("app.back.withKeys", { what: says }) : undefined}
        aria-keyshortcuts={IS_MAC ? "Meta+[" : undefined}
        onClick={() => void navigate(to.steps)}
        className="-ml-1.5 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-neutral-600 hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
      >
        <span aria-hidden>←</span>
        {says}
      </button>
    </div>
  );
}
