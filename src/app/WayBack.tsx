// The app's own Back: a line above the page that names the page it goes to, Cmd+[ and Cmd+] on a Mac, and the page's scroll box
// put back where it was left. What the page itself was showing comes back by viewState.ts.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router";
import { t } from "@/strings";
import { nextTrail, NO_TRAIL, scrollOnArrival, stopAfter, stopBefore, type Stop } from "./trail";
import { keepOnlyStops } from "./viewState";

/** How long a page come back to is waited for to grow to where it was scrolled, while its figures load. */
const WAIT_FOR_PAGE_MS = 3000;
const USER_SCROLLS = ["wheel", "pointerdown", "keydown", "touchstart"] as const;

/**
 * Keeps the trail, and the scroll of `box` (whose content is `content`) for each stop of it. Answers the stops Back and Forward
 * go to, null where there is none.
 */
export function useWayBack(box: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>): { back: Stop | null; forward: Stop | null } {
  const location = useLocation();
  const move = useNavigationType();
  const [trail, setTrail] = useState(NO_TRAIL);
  const scrolls = useRef(new Map<string, number>());
  /** The stop whose scroll is being kept; null while a page come back to is still being put where it was. */
  const keeping = useRef<string | null>(null);
  const path = location.pathname + location.search;

  useLayoutEffect(() => {
    setTrail((was) => {
      const now = nextTrail(was, move, { key: location.key, path });
      if (now !== was) {
        const keys = new Set(now.stops.map((s) => s.key));
        keepOnlyStops(keys);
        for (const key of [...scrolls.current.keys()]) if (!keys.has(key)) scrolls.current.delete(key);
      }
      return now;
    });
    const el = box.current;
    if (!el) return;
    const want = scrollOnArrival(move, scrolls.current.get(location.key));
    el.scrollTop = want;
    if (el.scrollTop >= want - 1) {
      keeping.current = location.key;
      return;
    }
    // the page is shorter than it was while its figures load: it is put back as it grows, unless the user scrolls first
    keeping.current = null;
    const done = () => {
      watch.disconnect();
      clearTimeout(late);
      for (const e of USER_SCROLLS) el.removeEventListener(e, done);
      keeping.current = location.key;
    };
    const watch = new ResizeObserver(() => {
      el.scrollTop = want;
      if (el.scrollTop >= want - 1) done();
    });
    if (content.current) watch.observe(content.current);
    const late = setTimeout(done, WAIT_FOR_PAGE_MS);
    for (const e of USER_SCROLLS) el.addEventListener(e, done, { passive: true });
    return done;
    // a stop is come to once: its key says which
  }, [location.key]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onScroll = () => {
      if (keeping.current !== null) scrolls.current.set(keeping.current, el.scrollTop);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [box]);

  const back = stopBefore(trail);
  const forward = stopAfter(trail);
  const navigate = useNavigate();
  useEffect(() => {
    // Cmd+[ and Cmd+], as in a browser on a Mac. Not under a dialog, which is closed first.
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || (e.key !== "[" && e.key !== "]")) return;
      if (document.querySelector("dialog[open]")) return;
      const to = e.key === "[" ? back : forward;
      if (!to) return;
      e.preventDefault();
      void navigate(e.key === "[" ? -1 : 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [back, forward, navigate]);

  return { back, forward };
}

/** The line above a page that goes back to the page before it; nothing at the first page. `nameOf` names a page by its path. */
export function BackLink({ to, nameOf }: { to: Stop | null; nameOf: (path: string) => string | null }) {
  const navigate = useNavigate();
  if (!to) return null;
  const page = nameOf(to.path);
  return (
    <button
      type="button"
      aria-keyshortcuts="Meta+["
      onClick={() => void navigate(-1)}
      className="-ml-1.5 mb-2 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
    >
      <span aria-hidden>←</span>
      {page ? t("app.back.to", { page }) : t("app.back.plain")}
    </button>
  );
}
