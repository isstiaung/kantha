// What a page was showing (its period, its filters, what was opened), kept for each stop of the trail (trail.ts), so that Back
// brings the page as it was left and not as it starts. Kept in memory with the window: a new visit from the menu starts fresh.
import { createContext, useContext, useEffect, useState, type Dispatch, type SetStateAction } from "react";

/** The key of the stop the page is shown at; the app's frame gives it. Null for a part drawn by itself, which then keeps nothing. */
export const StopKey = createContext<string | null>(null);

const kept = new Map<string, Map<string, unknown>>();

/** What was kept under `name` at the stop `key`; `found` is false when nothing was. */
export function keptAt(key: string, name: string): { found: boolean; value: unknown } {
  const at = kept.get(key);
  return at?.has(name) ? { found: true, value: at.get(name) } : { found: false, value: undefined };
}

export function keepAt(key: string, name: string, value: unknown): void {
  let at = kept.get(key);
  if (!at) kept.set(key, (at = new Map()));
  at.set(name, value);
}

/** Forgets every stop but these: one the trail has dropped cannot be come back to. */
export function keepOnlyStops(keys: ReadonlySet<string>): void {
  for (const key of [...kept.keys()]) if (!keys.has(key)) kept.delete(key);
}

/**
 * `useState` for what a page shows, remembered for the stop it is shown at. `name` tells a page's values apart: one name is used
 * once on a page. Not for what is being typed into a form or a dialog, which is not there to come back to.
 */
export function useViewState<T>(name: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const key = useContext(StopKey);
  const [value, setValue] = useState<T>(() => {
    const was = key === null ? { found: false, value: undefined } : keptAt(key, name);
    return was.found ? (was.value as T) : typeof initial === "function" ? (initial as () => T)() : initial;
  });
  useEffect(() => {
    if (key !== null) keepAt(key, name, value);
  }, [key, name, value]);
  return [value, setValue];
}
