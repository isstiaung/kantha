// Field helpers shared by the actions: a patch keeps only what changed, compared as the journal keeps it (JSON).

import type { Json } from "../registry";

/** JSON with every object's keys sorted, so equal values compare equal. */
export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  );
}

/** The fields of `patch` whose value differs from `current` (an absent value counts as null). */
export function changedFields<T extends object>(current: object, patch: T): Partial<T> {
  const was = current as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (stableJson(was[k] ?? null) !== stableJson(v ?? null)) out[k] = v;
  }
  return out as Partial<T>;
}

/** A value as the journal keeps it: through JSON and back. */
export function asJson<T>(v: T): T & Json {
  return JSON.parse(JSON.stringify(v)) as T & Json;
}
