// Applies the saved decisions whose statements are all in, when nothing is being imported: the app closed before it
// came to them. The app's own steps first, as at the end of an import: a decision may be about a link they make.
import type { Db } from "@/core/db/drizzle";
import { replayWaiting, type ReplayResult } from "@/core/decisions";
import { afterImport } from "@/core/importers/afterImport";
import { withLedgerLock } from "@/core/ledgerLock";
import * as repo from "@/core/repo";

export function applyReady(db: Db): Promise<ReplayResult> {
  return withLedgerLock(db, async () => {
    // the steps run across every account; the one named only says that there is one
    const imported = (await repo.listImportBatches(db)).find((b) => b.accountId !== null);
    if (imported?.accountId) await afterImport(db, { accountId: imported.accountId });
    return replayWaiting(db);
  });
}
