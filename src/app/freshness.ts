import type { QueryClient } from "@tanstack/react-query";
import { dataVersion } from "@/core/db/once";
import { localDate } from "@/core/model/dates";

/**
 * How long a page's answer stays good: until something is written, or the day changes (many figures are "as of today").
 * Every page query reads the database and nothing else, and only the app writes it. So coming back to a page or to the window
 * loads nothing again unless something changed.
 *
 * What counts is the data and the day the reading STARTED on, not when it finished: an answer that was being read while
 * something was written may hold what was there before, and is read again.
 */
const started = new WeakMap<object, { version: number; day: string }>();

export function readingStarts(query: object): void {
  started.set(query, { version: dataVersion(), day: localDate(new Date()) });
}

export function staleTime(query: object): number {
  const from = started.get(query);
  return from && from.version === dataVersion() && from.day === localDate(new Date()) ? Infinity : 0;
}

/** Note the start of every reading; called once, when the app's query client is made. */
export function watchReadings(client: QueryClient): void {
  client.getQueryCache().subscribe((e) => {
    if (e.type === "updated" && e.action.type === "fetch") readingStarts(e.query);
  });
}

/** An answer no page shows is kept this long, so going round the pages does not work it out again. */
export const KEEP_UNSHOWN_MS = 30 * 60_000;
