// Whether what a page shows is there yet: one answer over every query it reads, so no page says "you have nothing" of figures that
// are still loading or that could not be loaded.

export interface Loadable {
  readonly isPending: boolean;
  readonly error: unknown;
}

export type LoadState = { step: "loading" } | { step: "failed"; error: unknown } | { step: "ready" };

/** `failed` as soon as one failed, also when an earlier answer of it is still at hand: figures from before a change are not shown
 * as today's. `ready` only when every one has its answer. */
export function loadState(queries: readonly Loadable[]): LoadState {
  const failed = queries.find((q) => q.error);
  if (failed) return { step: "failed", error: failed.error };
  return queries.some((q) => q.isPending) ? { step: "loading" } : { step: "ready" };
}
