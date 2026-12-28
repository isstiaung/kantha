import { dataChangedAt } from "@/core/db/once";
import { localDate } from "@/core/model/dates";

/**
 * How long a page's answer stays good: until something is written, or the day changes (many figures are "as of today").
 * Every page query reads the database and nothing else, and only the app writes it. So coming back to a page or to the window
 * loads nothing again unless something changed; an answer read before or at the moment of a write is read again.
 */
export function staleTime(query: { state: { dataUpdatedAt: number } }): number {
  const at = query.state.dataUpdatedAt;
  return at > dataChangedAt() && localDate(new Date(at)) === localDate(new Date()) ? Infinity : 0;
}

/** An answer no page shows is kept this long, so going round the pages does not work it out again. */
export const KEEP_UNSHOWN_MS = 30 * 60_000;
