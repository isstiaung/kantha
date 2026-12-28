// What a row of a list says of its own actions (Delete, Link, Remove …), so an error is shown on the row it is about and one row's
// two buttons never run at once.

/** The part of a mutation's result this reads. */
export interface Tried<V = unknown> {
  readonly isPending: boolean;
  readonly error: unknown;
  readonly variables: V | undefined;
  readonly submittedAt: number;
}

const latest = <A extends Tried>(actions: readonly A[]): A | null => actions.reduce<A | null>((last, a) => (a.submittedAt > 0 && (last === null || a.submittedAt >= last.submittedAt) ? a : last), null);

/** The error of whichever of these was tried last; null when that one went well or is under way. */
export const lastError = (actions: readonly Tried[]): unknown => latest(actions)?.error ?? null;

/** For the row `mine` tells: `busy` while any of the actions runs, on any row (a second click would lose sight of the first), and
 * `error` when the last one tried was this row's and failed. */
export function rowAction<V>(mine: (tried: V) => boolean, actions: readonly Tried<V>[]): { busy: boolean; error: unknown } {
  const last = latest(actions);
  return { busy: actions.some((a) => a.isPending), error: last && last.error && last.variables !== undefined && mine(last.variables) ? last.error : null };
}
