// An import cut off by the app closing, put right on the next open (maintenance.ts), by the mark it left (unfinished.ts):
// one whose rows were still going in is undone, so its file is offered as new again; an earlier import being replaced is taken
// out whole; and an account whose files are in, but whose follow-up steps never all ran, gets them run, as a folder run closes.
// Each part clears its own mark when it is done, so a failure or another quit here leaves the rest for the next open.

import type { Db } from "@/core/db/drizzle";
import { afterImportCommitted } from "@/core/decisions";
import { isFixedIncomeKind, rebuildAccrualPrices } from "@/core/fixedincome";
import { reconstructHoldings } from "@/core/holdings/reconstruct";
import * as repo from "@/core/repo";
import { afterImport } from "./afterImport";
import { deleteImport, undoCommit } from "./commit";
import { RECONSTRUCTION_SOURCE } from "./derived";
import { adjustToStatementCheckpoints, hasStatementStarts, rederiveOpeningPlugs } from "./opening";
import { afterStatements } from "./statementImport";
import { markFollowed, markRemoved, markWritten, unfinishedImports } from "./unfinished";

/** Before any row's date. */
const FROM_THE_START = "0000-01-01";

export async function finishImports(db: Db): Promise<void> {
  const { writing, removing } = await unfinishedImports(db);
  if (writing) {
    await undoCommit(db, writing.batchId, writing.accountId, writing.before);
    // holdings worked out from a broker's reports are no file to import again: they are worked out again here
    if (writing.source === RECONSTRUCTION_SOURCE) await reconstructHoldings(db, writing.accountId);
    await markWritten(db, writing.batchId, null);
  }
  for (const { batchId, accountId } of removing) {
    await deleteImport(db, batchId);
    const account = accountId ? await repo.getAccount(db, accountId) : null;
    if (account) {
      // the rows may have gone before the app closed: what they changed of the account is worked out from its start
      await rederiveOpeningPlugs(db, account.id, FROM_THE_START);
      if (await hasStatementStarts(db, account.id)) await adjustToStatementCheckpoints(db, account.id);
    }
    await markRemoved(db, batchId, account?.id ?? null);
  }
  const { due } = await unfinishedImports(db);
  let last: string | null = null;
  for (const accountId of due) {
    const account = await repo.getAccount(db, accountId);
    if (!account) continue;
    // the end of a file's own commit (statementImport.ts `commitStatement`), which may not have run either
    const { rows } = await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0 });
    const held = new Set([...rows, ...(await repo.allCheckpoints(db)).filter((c) => c.accountId === accountId)].map((r) => r.instrumentId));
    for (const i of await repo.listInstruments(db)) if (held.has(i.id) && isFixedIncomeKind(i.kind)) await rebuildAccrualPrices(db, i);
    await afterStatements(db, account, { committed: true, auto: false });
    last = account.id;
  }
  if (last) {
    await afterImport(db, { accountId: last });
    await afterImportCommitted(db);
  }
  if (due.length > 0) await markFollowed(db, due);
}
