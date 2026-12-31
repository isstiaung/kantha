// Where this window has been, in order: what the app's own Back goes by. The desktop window has no browser bar, so without it a
// page reached from another (the transactions behind a figure on Spending) had no way back.
export interface Stop {
  /** The history entry's own key (react-router's `location.key`): the same entry has the same key when it is come back to. */
  key: string;
  path: string;
}

export interface Trail {
  stops: readonly Stop[];
  /** Which stop is on screen; -1 before the first. */
  at: number;
}

export const NO_TRAIL: Trail = { stops: [], at: -1 };

/** How the window came to a stop: a new one, one in place of the present one, or one it had been at (back, forward). */
export type Move = "PUSH" | "REPLACE" | "POP";

/** The trail after the window came to `stop`. The same stop again changes nothing. */
export function nextTrail(trail: Trail, move: Move, stop: Stop): Trail {
  const here = trail.stops[trail.at];
  if (!here) return { stops: [stop], at: 0 };
  if (here.key === stop.key) return trail;
  if (move === "PUSH") return { stops: [...trail.stops.slice(0, trail.at + 1), stop], at: trail.at + 1 };
  if (move === "REPLACE") return { stops: trail.stops.map((s, i) => (i === trail.at ? stop : s)), at: trail.at };
  const at = trail.stops.findIndex((s) => s.key === stop.key);
  // a stop from before the window was loaded again (the app was locked, the language changed): what led to it is not known any more
  return at < 0 ? { stops: [stop], at: 0 } : { ...trail, at };
}

/** The stop Back goes to, or null at the first one. */
export const stopBefore = (trail: Trail): Stop | null => trail.stops[trail.at - 1] ?? null;

/** The stop Forward goes to, or null at the last one. */
export const stopAfter = (trail: Trail): Stop | null => (trail.at < 0 ? null : (trail.stops[trail.at + 1] ?? null));

/** Where the page's scroll box goes on coming to a stop: back where it was left for one come back to, the top for a new one. */
export const scrollOnArrival = (move: Move, left: number | undefined): number => (move === "POP" ? (left ?? 0) : 0);
