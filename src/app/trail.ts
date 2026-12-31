// Where this window has been, in order: what the app's own Back goes by. The desktop window has no browser bar, so without it a
// page reached from another (the transactions behind a figure on Spending) had no way back.
export interface Stop {
  /** The history entry's own key (react-router's `location.key`). Every entry the router did not make has the key "default". */
  key: string;
  /** The page's address with its query. */
  path: string;
  /**
   * Come to by a jump the page made within itself (`JUMP`): a stop of its own, though on the same page as the one before it.
   * Back from it returns to the part of the page it was made from. A page put in its place (the menu asking for the page
   * afresh) is a jump only if it says so too.
   */
  jump?: true;
}

/**
 * What a page passes as the router's state, with whatever else it needs to know of it, when one of its parts opens another (a
 * figure on Tax that needs the slab rate opens Tax's own Settings tab). Choosing a part from the page's own tabs is no jump.
 */
export const JUMP = { jump: true } as const;

/** Whether a stop's router state says it was come to by a jump within its page. */
export const isJump = (state: unknown): boolean => typeof state === "object" && state !== null && (state as { jump?: unknown }).jump === true;

export interface Trail {
  stops: readonly Stop[];
  /** Which stop is on screen; -1 before the first. */
  at: number;
}

export const NO_TRAIL: Trail = { stops: [], at: -1 };

/** How the window came to a stop: a new one, one in place of the present one, or one it had been at (back, forward). */
export type Move = "PUSH" | "REPLACE" | "POP";

/** The page of an address: the address without its query. */
export const pageOf = (path: string): string => path.split("?")[0]!;

/** What a stop is known by: its key and its page. The key alone is not enough, as an address typed into the bar has the first page's key. */
export const stopId = (stop: Stop): string => `${stop.key}|${pageOf(stop.path)}`;

/** The trail after the window came to `stop`. The same stop again changes nothing but its query. */
export function nextTrail(trail: Trail, move: Move, stop: Stop): Trail {
  const here = trail.stops[trail.at];
  if (!here) return { stops: [stop], at: 0 };
  if (stopId(here) === stopId(stop)) return here.path === stop.path ? trail : { stops: trail.stops.map((s, i) => (i === trail.at ? stop : s)), at: trail.at };
  if (move === "PUSH") return { stops: [...trail.stops.slice(0, trail.at + 1), stop], at: trail.at + 1 };
  if (move === "REPLACE") return { stops: trail.stops.map((s, i) => (i === trail.at ? stop : s)), at: trail.at };
  const at = trail.stops.findIndex((s) => stopId(s) === stopId(stop));
  // a stop the trail does not know (an address typed into the bar): what led to it is not known
  return at < 0 ? { stops: [stop], at: 0 } : { ...trail, at };
}

/** A stop to go to, and how many steps of the window's history away it is (-2: two back). */
export interface Way {
  stop: Stop;
  steps: number;
}

function wayFrom(trail: Trail, direction: -1 | 1): Way | null {
  const here = trail.stops[trail.at];
  if (!here) return null;
  // the nearest stop on another page: a page that only changed its own query (a list it opened, an account it was told of) is one page.
  // A jump within the page is a step of its own: back to the stop the jump was made from, forward to the stop it led to.
  for (let i = trail.at + direction; i >= 0 && i < trail.stops.length; i += direction) {
    const stop = trail.stops[i]!;
    const jumped = direction === -1 ? trail.stops[i + 1]!.jump === true : stop.jump === true;
    if (jumped || pageOf(stop.path) !== pageOf(here.path)) return { stop, steps: i - trail.at };
  }
  return null;
}

/** Where Back goes: the last stop on another page, or the part of this page a jump was made from; null when there is none. */
export const wayBack = (trail: Trail): Way | null => wayFrom(trail, -1);

/** Where Forward goes: the next stop on another page, or the part of this page a jump led to; null when there is none. */
export const wayForward = (trail: Trail): Way | null => wayFrom(trail, 1);

/**
 * Where the page's scroll box goes on coming to a stop: where it was left for a stop come back to, the top for a new page, and
 * null (left alone) for the same page with another query, unless it was asked for afresh from the menu.
 */
export function scrollOnArrival(move: Move, left: number | undefined, samePage: boolean, afresh: boolean): number | null {
  if (move === "POP") return left ?? 0;
  return samePage && !afresh ? null : 0;
}

/** The trail as text, for the window's own session store: it outlives the window being loaded again (the app locking itself). */
export const trailAsText = (trail: Trail): string => JSON.stringify(trail);

/** The trail from that text; none from anything else. */
export function trailFromText(text: string | null): Trail {
  try {
    const t = JSON.parse(text ?? "") as Partial<Trail> | null;
    const stops = Array.isArray(t?.stops) ? t.stops : null;
    if (!stops || stops.length === 0 || stops.length > 500 || !stops.every((s) => typeof s?.key === "string" && typeof s?.path === "string" && s.path.startsWith("/"))) return NO_TRAIL;
    const at = typeof t?.at === "number" && Number.isInteger(t.at) && t.at >= 0 && t.at < stops.length ? t.at : stops.length - 1;
    return { stops: stops.map((s) => (s.jump === true ? { key: s.key, path: s.path, jump: true } : { key: s.key, path: s.path })), at };
  } catch {
    return NO_TRAIL;
  }
}
