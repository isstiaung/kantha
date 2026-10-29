// Which imports are statement files: a decision requires the files imported when it was made, and waits for them on a
// replay. Batches the app writes itself have no file behind them.

import type { Db } from "@/core/db/drizzle";
import type { ImportBatch } from "@/core/db/schema";
import { DERIVED_BATCH_SOURCES } from "@/core/importers/derived";
import * as repo from "@/core/repo";

export { DERIVED_BATCH_SOURCES };

export const isStatementBatch = (b: Pick<ImportBatch, "source">): boolean => !DERIVED_BATCH_SOURCES.has(b.source);

/** Every statement file imported now: its SHA-256 and name, in SHA order. */
export async function importedStatementFiles(db: Db): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const b of await repo.listImportBatches(db)) if (isStatementBatch(b) && !out.has(b.sha256)) out.set(b.sha256, b.filename);
  return new Map([...out].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
}
