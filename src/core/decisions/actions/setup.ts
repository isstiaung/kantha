// The setup's own decisions: stop waiting for a statement file that will not come back.

import { asWritten, t } from "@/strings";
import { defineAction, noAccounts } from "../registry";

type SkipFile = { sha256: string; filename?: string };

/**
 * The waiting decisions stop waiting for this file: it counts as back (journal.ts reads every such decision in the journal, so
 * a later replay of the same journal does not wait for it either, wherever this decision stands in it).
 */
export const decisionSkipFile = defineAction({
  kind: "decision.skipFile",
  accounts: noAccounts,
  apply: async (_db, _p: SkipFile): Promise<void> => undefined,
  describe: (p) => t("core.decisions.skipFile", { file: asWritten(p.filename ?? `${p.sha256.slice(0, 12)}…`) }),
});
