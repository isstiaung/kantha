// Deleting an import, as Settings → Import history does it: everything the batch wrote goes, then the account's
// holdings are reconstructed from the evidence that remains.

import { reconstructHoldings, RECONSTRUCTION_SOURCE } from "@/core/holdings/reconstruct";
import { deleteImport } from "@/core/importers/commit";
import * as repo from "@/core/repo";
import { describeImport, importRefFor, need, resolveImport, type ImportRef } from "../refs";
import { defineAction } from "../registry";
import { isStatementBatch } from "../statements";

export const importDelete = defineAction({
  kind: "import.delete",
  ledger: true,
  async prepare(db, input: { batchId: string }): Promise<{ import: ImportRef }> {
    const b = (await repo.listImportBatches(db)).find((x) => x.id === input.batchId);
    if (!b) throw new Error("Import not found");
    return { import: await importRefFor(db, b, !isStatementBatch(b)) };
  },
  async apply(db, p: { import: ImportRef }) {
    const batch = need(await resolveImport(db, p.import));
    const result = await deleteImport(db, batch.id);
    // the account's reconstructed holdings were dropped with the import; what the remaining evidence supports comes back
    if (batch.accountId && batch.source !== RECONSTRUCTION_SOURCE) await reconstructHoldings(db, batch.accountId);
    return result;
  },
  describe: (p) => `Delete the import of ${describeImport(p.import)}`,
});
