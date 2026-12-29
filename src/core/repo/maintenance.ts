// Whole-database maintenance: starting over.

import { ne } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { nowIso } from "@/core/model/dates";
import { accounts, checkpoints, corporateActions, decisions, decisionUndo, fundEvents, fxRates, goalLinks, goals, importBatches, importPresets, instrumentAliases, instruments, prices, reportedIncome, reportedLots, settings, targets, taxDocuments, transactions, transferLinks, valuations } from "@/core/db/schema";

/** The setting naming the one-off maintenance rules already run (src/core/maintenance.ts). */
export const MAINTENANCE_DONE_SETTING = "maintenance.done";

/**
 * Delete every row of user data, children before parents, and leave the schema in place. The
 * caller takes a backup first and asks the user twice; this only clears tables. The one-off maintenance rules already run stay
 * run: they mended data of older builds, and the data imported again is this build's; run again, they would undo replayed
 * decisions. `note` is a setting written in the same step: that a rebuild began, so the data is never gone with
 * nothing to say why. One transaction (`db.batch`): a failure part-way leaves the data as it was, never half wiped.
 */
export async function resetAllData(db: Db, opts: { note?: { key: string; value: unknown } } = {}): Promise<void> {
  const [first, ...rest] = [decisionUndo, decisions, goalLinks, goals, targets, transferLinks, fundEvents, reportedIncome, reportedLots, corporateActions, checkpoints, valuations, prices, fxRates, transactions, taxDocuments, importBatches, importPresets, instrumentAliases, instruments, accounts].map((t) => db.delete(t));
  await db.batch([first!, ...rest, db.delete(settings).where(ne(settings.key, MAINTENANCE_DONE_SETTING)), ...(opts.note ? [db.insert(settings).values({ ...opts.note, updatedAt: nowIso() })] : [])]);
}
