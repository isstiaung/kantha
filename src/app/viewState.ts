// What a page was showing (its period, its filters, what was opened), kept for each stop of the trail (trail.ts), so that Back
// brings the page as it was left and not as it starts. Kept in memory with the window: a new visit from the menu starts fresh.
import { createContext, useContext, useEffect, useState, type Dispatch, type SetStateAction } from "react";

/**
 * Where the page is shown: `stop` is the trail's name for the stop (`stopId`), `turn` goes up each time the page is asked for
 * afresh at it. The app's frame gives it. Null for a part drawn by itself, which then keeps nothing.
 */
export const ShownAt = createContext<{ stop: string; turn: number } | null>(null);

const kept = new Map<string, Map<string, unknown>>();
const named = (turn: number, name: string) => `${turn} ${name}`;

/** What was kept under `name` at a stop; `found` is false when nothing was. */
export function keptAt(stop: string, name: string, turn = 0): { found: boolean; value: unknown } {
  const at = kept.get(stop);
  return at?.has(named(turn, name)) ? { found: true, value: at.get(named(turn, name)) } : { found: false, value: undefined };
}

export function keepAt(stop: string, name: string, value: unknown, turn = 0): void {
  let at = kept.get(stop);
  if (!at) kept.set(stop, (at = new Map()));
  at.set(named(turn, name), value);
}

/** Forgets every stop but these: one the trail has dropped cannot be come back to. */
export function keepOnlyStops(stops: ReadonlySet<string>): void {
  for (const stop of [...kept.keys()]) if (!stops.has(stop)) kept.delete(stop);
}

/** Forgets everything: the data was replaced (a restore, a rebuild, all of it deleted), and what was kept names rows that are gone. */
export const forgetAllViews = (): void => kept.clear();

/** What `from` kept is kept for `to` as well, where `to` has nothing of that name: the same page under a new stop (its query changed). */
export function carryViews(from: string, to: string): void {
  const was = kept.get(from);
  if (!was || from === to) return;
  let at = kept.get(to);
  if (!at) kept.set(to, (at = new Map()));
  for (const [name, value] of was) if (!at.has(name)) at.set(name, value);
}

/**
 * `useState` for what a page shows, remembered for the stop it is shown at. `name` tells a page's values apart: one name is used
 * once on a page (a part drawn several times puts what tells them apart in the name). Not for what is being typed into a form or
 * a dialog, which is not there to come back to.
 */
export function useViewState<T>(name: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const at = useContext(ShownAt);
  const stop = at?.stop ?? null;
  const turn = at?.turn ?? 0;
  const [value, setValue] = useState<T>(() => {
    const was = stop === null ? { found: false, value: undefined } : keptAt(stop, name, turn);
    return was.found ? (was.value as T) : typeof initial === "function" ? (initial as () => T)() : initial;
  });
  useEffect(() => {
    if (stop !== null) keepAt(stop, name, value, turn);
  }, [stop, turn, name, value]);
  return [value, setValue];
}
