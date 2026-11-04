// Whole-database maintenance: starting over.

import { eq } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { accounts, checkpoints, corporateActions, decisions, fundEvents, fxRates, goalLinks, goals, importBatches, importPresets, instrumentAliases, instruments, prices, reportedIncome, reportedLots, settings, targets, transactions, transferLinks, valuations } from "@/core/db/schema";

/** The setting naming the one-off maintenance rules already run (src/core/maintenance.ts). */
export const MAINTENANCE_DONE_SETTING = "maintenance.done";

/**
 * Delete every row of user data, children before parents, and leave the schema in place. The
 * caller takes a backup first and asks the user twice; this only clears tables. The one-off maintenance rules already run stay
 * run: they mended data of older builds, and the data imported again is this build's; run again, they would undo replayed
 * decisions.
 */
export async function resetAllData(db: Db): Promise<void> {
  const [done] = await db.select().from(settings).where(eq(settings.key, MAINTENANCE_DONE_SETTING));
  for (const table of [decisions, goalLinks, goals, targets, transferLinks, fundEvents, reportedIncome, reportedLots, corporateActions, checkpoints, valuations, prices, fxRates, transactions, importBatches, importPresets, instrumentAliases, instruments, accounts, settings]) {
    await db.delete(table);
  }
  if (done) await db.insert(settings).values(done);
}
