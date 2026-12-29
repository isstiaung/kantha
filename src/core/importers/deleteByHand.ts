// Deleting an import by hand (`import.delete`): the import goes, then what stood on it. Marked from before its first row
// goes until the last of this is done (unfinished.ts). The mark goes with the decision's last write: a delete cut off by the app
// closing is taken back on the next open, mark and all, and made again (journal.ts).

import type { Db } from "@/core/db/drizzle";
import type { ImportBatch } from "@/core/db/schema";
import { attributeInterestPaidToBank, holdingsOfRows, revalueAfterDeletion } from "@/core/fixedincome/payouts";
import { reconstructAfterLedgerChange, reconstructHoldings, RECONSTRUCTION_SOURCE } from "@/core/holdings/reconstruct";
import { linkOvernightFoliosWithBroker, linkPensionContributionsWithBank, settleOvernightFunds } from "@/core/holdings/settlement";
import * as repo from "@/core/repo";
import { deleteImport, othersStandingOn, type DeleteImportResult } from "./commit";
import { forgetRemoved, markRemoving, type RemovedImport } from "./unfinished";

export async function deleteImportByHand(db: Db, batch: ImportBatch): Promise<DeleteImportResult> {
  // deposits and bonds whose rows (their bank credits included) go with the import: valued again afterwards
  const all = await repo.allTransactions(db);
  const own = all.filter((t) => t.importBatchId === batch.id);
  const holdings = await holdingsOfRows(db, own);
  const going = { batchId: batch.id, accountId: batch.accountId, source: batch.source, sha256: batch.sha256, filename: batch.filename, holdings, others: othersStandingOn(all, own, batch.accountId), replacedBy: null };
  await markRemoving(db, going);
  const result = await deleteImport(db, batch.id);
  await afterImportDeleted(db, going);
  await forgetRemoved(db, [batch.id]);
  return result;
}

/** What follows from an import's going, in this order; safe to run again. */
export async function afterImportDeleted(db: Db, gone: Pick<RemovedImport, "accountId" | "source" | "holdings">): Promise<void> {
  // an overnight fund's return stood on two imports: without either it is gone, before the holdings are rebuilt on the cash
  await settleOvernightFunds(db);
  // a pairing one side of which went with the import is undone now, not on the next open: a broker's overnight parking the
  // registrar lists too, a bank payment split for a pension contribution
  for (const brokerId of (await linkOvernightFoliosWithBroker(db)).accounts) if (brokerId !== gone.accountId) await reconstructAfterLedgerChange(db, brokerId);
  await linkPensionContributionsWithBank(db);
  // the account's reconstructed holdings were dropped with the import; what the remaining evidence supports comes back
  if (gone.accountId && gone.source !== RECONSTRUCTION_SOURCE) await reconstructHoldings(db, gone.accountId);
  // a deposit or bond whose rows went with the import: the bank credits typed as its interest follow now
  await attributeInterestPaidToBank(db);
  await revalueAfterDeletion(db, gone.holdings);
}
