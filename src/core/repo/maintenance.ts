// Whole-database maintenance: starting over.

import type { Db } from "@/core/db/drizzle";
import { accounts, checkpoints, fxRates, goalLinks, goals, importBatches, importPresets, instrumentAliases, instruments, prices, settings, targets, transactions, transferLinks, valuations } from "@/core/db/schema";

/**
 * Delete every row of user data, children before parents, and leave the schema in place. The
 * caller takes a backup first and asks the user twice; this only clears tables.
 */
export async function resetAllData(db: Db): Promise<void> {
  for (const table of [goalLinks, goals, targets, transferLinks, checkpoints, valuations, prices, fxRates, transactions, importBatches, importPresets, instrumentAliases, instruments, accounts, settings]) {
    await db.delete(table);
  }
}
