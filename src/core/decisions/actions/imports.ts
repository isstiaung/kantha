// Deleting an import, as Settings → Import history does it: everything the batch wrote goes, then the account's
// holdings are reconstructed from the evidence that remains.

import { reconstructAfterLedgerChange, reconstructHoldings, RECONSTRUCTION_SOURCE } from "@/core/holdings/reconstruct";
import { attributeInterestPaidToBank, holdingsOfRows, revalueAfterDeletion } from "@/core/fixedincome/payouts";
import { deleteImport } from "@/core/importers/commit";
import { linkOvernightFoliosWithBroker, linkPensionContributionsWithBank, settleOvernightFunds } from "@/core/holdings/settlement";
import * as repo from "@/core/repo";
import { asWritten, t } from "@/strings";
import { describeAccount, describeImport, importRefFor, need, resolveImport, type AccountRef, type ImportRef } from "../refs";
import { defineAction, noAccounts } from "../registry";
import { isStatementBatch } from "../statements";

export const importDelete = defineAction({
  kind: "import.delete",
  ledger: true,
  async prepare(db, input: { batchId: string }): Promise<{ import: ImportRef }> {
    const b = (await repo.listImportBatches(db)).find((x) => x.id === input.batchId);
    if (!b) throw new Error(t("core.errors.notFound.import"));
    return { import: await importRefFor(db, b, !isStatementBatch(b)) };
  },
  async apply(db, p: { import: ImportRef }) {
    const batch = need(await resolveImport(db, p.import));
    // deposits and bonds whose rows (their bank credits included) go with the import: valued again afterwards
    const holdings = await holdingsOfRows(db, (await repo.allTransactions(db)).filter((t) => t.importBatchId === batch.id));
    const result = await deleteImport(db, batch.id);
    // an overnight fund's return stood on two imports: without either it is gone, before the holdings are rebuilt on the cash
    await settleOvernightFunds(db);
    // a pairing one side of which went with the import is undone now, not on the next open: a broker's overnight parking the
    // registrar lists too, a bank payment split for a pension contribution
    for (const brokerId of (await linkOvernightFoliosWithBroker(db)).accounts) if (brokerId !== batch.accountId) await reconstructAfterLedgerChange(db, brokerId);
    await linkPensionContributionsWithBank(db);
    // the account's reconstructed holdings were dropped with the import; what the remaining evidence supports comes back
    if (batch.accountId && batch.source !== RECONSTRUCTION_SOURCE) await reconstructHoldings(db, batch.accountId);
    // a deposit or bond whose rows went with the import: the bank credits typed as its interest follow now
    await attributeInterestPaidToBank(db);
    await revalueAfterDeletion(db, holdings);
    return result;
  },
  describe: (p) => t("core.decisions.importDelete", { statement: asWritten(describeImport(p.import)) }),
});

type ImportAgain = { import: ImportRef };

/**
 * A statement file imported again after an import of it was deleted (`import.delete`). Imports are not journalled, so the journal
 * notes it (`noteImportsAgain`, journal.ts) the first time it meets the file back; on a replay every import.delete of the file
 * before it does nothing, and the file stays imported as the user last left it. It changes no data of its own and requires no
 * file, so it never holds a later decision back.
 */
export const importAgain = defineAction({
  kind: "import.again",
  accounts: noAccounts,
  apply: async (_db, _p: ImportAgain): Promise<void> => undefined,
  describe: (p) => t("core.decisions.importAgain", { statement: asWritten(describeImport(p.import)) }),
});

type ImportAssign = { sha256: string; filename: string; part: string; account: AccountRef | null };

/**
 * The folder import's account for a line, chosen by the user (a file, and the part of it a hint names): the plan reads the latest
 * choice for each from the journal, so a replayed run puts the file where the user put it. Null: do not import that line. It
 * changes no data of its own.
 */
export const importAssign = defineAction({
  kind: "import.assign",
  accounts: noAccounts,
  apply: async (_db, _p: ImportAssign): Promise<void> => undefined,
  describe: (p) => {
    const part = p.part && p.part !== "file" ? p.part.split("|").filter(Boolean).join(", ") : "";
    const file = asWritten(p.filename);
    if (!p.account) return part ? t("core.decisions.importAssignPartNowhere", { file, part }) : t("core.decisions.importAssignNowhere", { file });
    const account = describeAccount(p.account);
    return part ? t("core.decisions.importAssignPart", { file, part, account }) : t("core.decisions.importAssign", { file, account });
  },
});
