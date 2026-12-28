import type { Detection } from "@/core/importers";

/**
 * The reader a file belongs to when the pick is read by its columns, or null when its columns may be mapped: a file a reader
 * recognises is no flat table, and mapping it would make rows of nothing. `setAside`: the readers the user turned down for
 * their own column layout; a file only such a reader recognises is theirs to map.
 */
export function claimedBy(detections: readonly Detection[] | undefined, setAside: readonly string[], minConfidence: number): Detection["parser"] | null {
  const best = detections?.[0];
  return best && best.confidence >= minConfidence && !setAside.includes(best.parser.id) ? best.parser : null;
}
