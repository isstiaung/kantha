// A rebuild from statements that did not reach its end. It deletes all data and builds it again over several minutes; when
// the app closed in between, nothing said so, and starting again saved the half-built data as "your data". So the wipe leaves
// this note behind, in the same step that deletes: where the saved results, the decisions and the backup are, and how far the run
// came. It goes when the run ends. While it is there the app offers to carry on, and starts no second rebuild.
import type { Db } from "@/core/db/drizzle";
import type { IsoDate, IsoTimestamp } from "@/core/model/dates";
import * as repo from "@/core/repo";

export const REBUILD_UNFINISHED_SETTING = "rebuild.unfinished";

/** The step the run was at: every one before it is done. */
export type RebuildStage = "load" | "import" | "prices" | "compare";

export interface UnfinishedRebuild {
  startedAt: IsoTimestamp;
  stage: RebuildStage;
  /** The results as they were before, and the day they are of. */
  results: { path: string; asOf: IsoDate };
  setupPath: string;
  backupPath: string;
  /** Files the statements folder does not hold, read from the app's kept copies, which stay until the run ends. */
  kept: { sha256: string; filename: string; storedPath: string; fileDay: IsoDate | null }[];
  missing: { sha256: string; filename: string; why: string }[];
}

export const unfinishedRebuild = async (db: Db): Promise<UnfinishedRebuild | null> => (await repo.getSetting<UnfinishedRebuild | null>(db, REBUILD_UNFINISHED_SETTING)) ?? null;

/** The run came to `stage`. Nothing where there is no note (a rebuild run without one, in a test). */
export async function rebuildReached(db: Db, stage: RebuildStage): Promise<void> {
  const note = await unfinishedRebuild(db);
  if (note) await repo.setSetting(db, REBUILD_UNFINISHED_SETTING, { ...note, stage });
}

/** The run ended, or the user keeps the data as it is. */
export async function forgetUnfinishedRebuild(db: Db): Promise<void> {
  await repo.deleteSetting(db, REBUILD_UNFINISHED_SETTING);
}

/**
 * The kept copies a finished rebuild leaves twice: each statement was kept again as it was imported, so an older copy of the same
 * file is spare. `files` are the paths under the folder of kept copies (`<day>/<first of its SHA-256>-<name>`), `stored` where the
 * imports say theirs is. A copy no import has a newer one of is never spare, even when no import refers to it.
 */
export function spareCopies(files: readonly string[], stored: readonly string[]): string[] {
  const inUse = new Set(files.filter((f) => stored.some((s) => s.endsWith(`/${f}`))));
  const name = (f: string) => f.slice(f.lastIndexOf("/") + 1);
  const keptAgain = new Set([...inUse].map(name));
  return files.filter((f) => !inUse.has(f) && keptAgain.has(name(f)));
}
