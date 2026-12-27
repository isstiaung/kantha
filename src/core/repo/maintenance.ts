// Whole-database maintenance: starting over.

import { ne } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { accounts, checkpoints, corporateActions, decisions, fundEvents, fxRates, goalLinks, goals, importBatches, importPresets, instrumentAliases, instruments, prices, reportedIncome, reportedLots, settings, targets, taxDocuments, transactions, transferLinks, valuations } from "@/core/db/schema";

/** The setting naming the one-off maintenance rules already run (src/core/maintenance.ts). */
export const MAINTENANCE_DONE_SETTING = "maintenance.done";

/**
 * Delete every row of user data, children before parents, and leave the schema in place. The
 * caller takes a backup first and asks the user twice; this only clears tables. The one-off maintenance rules already run stay
 * run: they mended data of older builds, and the data imported again is this build's; run again, they would undo replayed
 * decisions. One transaction (`db.batch`): a failure part-way leaves the data as it was, never half wiped.
 */
export async function resetAllData(db: Db): Promise<void> {
  const [first, ...rest] = [decisions, goalLinks, goals, targets, transferLinks, fundEvents, reportedIncome, reportedLots, corporateActions, checkpoints, valuations, prices, fxRates, transactions, taxDocuments, importBatches, importPresets, instrumentAliases, instruments, accounts].map((t) => db.delete(t));
  await db.batch([first!, ...rest, db.delete(settings).where(ne(settings.key, MAINTENANCE_DONE_SETTING))]);
}
