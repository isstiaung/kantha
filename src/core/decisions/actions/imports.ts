// Deleting an import, as Settings → Import history does it: everything the batch wrote goes, then the account's
// holdings are reconstructed from the evidence that remains.

import { deleteImportByHand } from "@/core/importers/deleteByHand";
import * as repo from "@/core/repo";
import { asWritten, t } from "@/strings";
import { describeAccount, describeImport, importRefFor, NoLongerNeeded, resolveImport, type AccountRef, type ImportRef } from "../refs";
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
    const found = await resolveImport(db, p.import);
    // the import is gone already, which is all the decision asked for: a delete finished on opening after the app was closed in
    // the middle of it, or a replay that never met the file
    if ("missing" in found) throw new NoLongerNeeded(found.missing);
    return deleteImportByHand(db, found.found);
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
