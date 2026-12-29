// An import cut off by the app closing, put right on the next open (maintenance.ts), by the mark it left (unfinished.ts):
// one whose rows were still going in is undone, so its file is offered as new again; one being taken out, by hand or because a
// file replaces it, is taken out whole; holdings being worked out again are worked out; and an account whose files are in, but
// whose follow-up steps never all ran, gets them run, as a folder run closes.
// Each part clears its own mark when it is done, so a failure or another quit here leaves the rest for the next open.

import type { Db } from "@/core/db/drizzle";
import { takeBackCutShort } from "@/core/db/whole";
import { afterImportCommitted } from "@/core/decisions";
import { accountDelete } from "@/core/decisions/actions/accounts";
import { importDelete } from "@/core/decisions/actions/imports";
import { NoLongerNeeded, resolveAccount, type ImportRef } from "@/core/decisions/refs";
import { isFixedIncomeKind, rebuildAccrualPrices } from "@/core/fixedincome";
import { reconstructHoldings } from "@/core/holdings/reconstruct";
import { localDate, nowIso } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { afterImport } from "./afterImport";
import { deleteImport, undoCommit } from "./commit";
import { DELETING_ACCOUNT_KEY, finishAccountDelete } from "./deleteAccount";
import { afterImportDeleted } from "./deleteByHand";
import { runAccountSteps } from "./accountSteps";
import { workedOutFromTheStart } from "./opening";
import { afterStatements } from "./statementImport";
import { forgetRemoved, markFollowed, markRebuilt, markRemoved, markUndone, unfinishedImports, type RemovedImport } from "./unfinished";

export async function finishImports(db: Db): Promise<void> {
  // what a decision cut short had written goes first: it was written last. The decision itself is made after this (journal.ts)
  await takeBackCutShort(db);
  const { writing, removing, rebuilding } = await unfinishedImports(db);
  if (writing) {
    await undoCommit(db, writing.batchId, writing.accountId, writing.before);
    await markUndone(db, writing.batchId);
  }
  for (const going of removing) if (!going.out) await takeOut(db, going);
  await finishDeletes(db);
  await finishAccountDeletes(db);
  for (const { accountId } of rebuilding) {
    // worked out from the reports, not a file to import again (what the user changed of the earlier rows is in the mark)
    if (await repo.getAccount(db, accountId)) {
      await workedOutFromTheStart(db, accountId);
      await reconstructHoldings(db, accountId);
    }
    await markRebuilt(db, accountId);
  }
  await followUp(db, (await unfinishedImports(db)).due);
}

async function takeOut(db: Db, going: RemovedImport): Promise<void> {
  await deleteImport(db, going.batchId);
  const account = going.accountId ? await repo.getAccount(db, going.accountId) : null;
  if (account) await workedOutFromTheStart(db, account.id);
  for (const id of going.others ?? []) if (await repo.getAccount(db, id)) await workedOutFromTheStart(db, id);
  // deleted by hand: what the uncut delete does next, and no more; replaced by a file: the steps that follow an import
  if (going.replacedBy === null) await afterImportDeleted(db, going);
  await markRemoved(db, going.batchId, going.replacedBy === null ? null : (account?.id ?? null));
}

/**
 * The imports the user deleted, as the journal of an earlier build has them (one that began is taken back and made by journal.ts): a delete that was only written down is carried out, and one whose import
 * is out is marked done. Asking the user whether it was made would leave a half-deleted import listed until they answer.
 */
async function finishDeletes(db: Db): Promise<void> {
  const out = (await unfinishedImports(db)).removing.filter((r) => r.out && r.replacedBy === null);
  const begun = await repo.begunDecisions(db);
  for (const d of await repo.listDecisions(db)) {
    if (d.kind !== "import.delete" || d.status !== "applying" || begun.has(d.id)) continue;
    const ref = (d.payload as { import: ImportRef }).import;
    const account = ref.account ? await resolveAccount(db, ref.account) : null;
    const isOut = out.some((r) => (ref.sha256 === null ? r.source === ref.source : r.sha256 === ref.sha256) && (!account || !("found" in account) || r.accountId === account.found.id));
    if (!isOut) {
      try {
        await importDelete.apply(db, { import: ref }, { recordedAt: d.recordedAt, today: localDate(new Date(d.recordedAt)), replay: true });
      } catch (e) {
        if (!(e instanceof NoLongerNeeded)) throw e;
      }
    }
    await repo.markDecision(db, d.id, { status: "applied", message: null, appliedAt: nowIso() });
  }
  const done = (await unfinishedImports(db)).removing.filter((r) => r.out && r.replacedBy === null);
  if (done.length > 0) await forgetRemoved(db, done.map((r) => r.batchId));
}

/** The accounts the user deleted, the same way: one begun is ended, one only written down is carried out, and nothing is asked. */
async function finishAccountDeletes(db: Db): Promise<void> {
  const ended = await finishAccountDelete(db);
  const begun = await repo.begunDecisions(db);
  for (const d of await repo.listDecisions(db)) {
    if (d.kind !== "account.delete" || d.status !== "applying" || begun.has(d.id)) continue;
    if (d.recordedAt !== ended) {
      const payload = d.payload as Parameters<typeof accountDelete.apply>[1];
      // an account that cannot be found was not deleted by this decision: the user is asked, as before
      if (!("found" in (await resolveAccount(db, payload.account)))) continue;
      await accountDelete.apply(db, payload, { recordedAt: d.recordedAt, today: localDate(new Date(d.recordedAt)), replay: true });
    }
    await repo.markDecision(db, d.id, { status: "applied", message: null, appliedAt: nowIso() });
  }
  if (await repo.getSetting(db, DELETING_ACCOUNT_KEY)) await repo.deleteSetting(db, DELETING_ACCOUNT_KEY);
}

/** The steps that follow the imports of these accounts, as a folder run closes with them. */
async function followUp(db: Db, due: readonly string[]): Promise<void> {
  let last: string | null = null;
  for (const accountId of due) {
    const account = await repo.getAccount(db, accountId);
    if (!account) continue;
    // the end of a file's own commit (statementImport.ts `commitStatement`), which may not have run either
    await runAccountSteps(db, account.id);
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
