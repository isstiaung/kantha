import type { Db } from "@/core/db/drizzle";
import type { ImportBatch, Transaction } from "@/core/db/schema";
import type { Dec } from "@/core/model/decimal";
import { settlePaidOut } from "@/core/fixedincome/paidOut";
import { nowIso, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import type { HashedRow } from "./hash";
import { dropMirrorsDisprovedByRows, replaceMirrorsWithRows } from "@/core/transfers";
import { sourceListsCashMovements } from "./bespoke/registry";
import { unattributeReportedIncome } from "@/core/income";
import { adjustToStatementCheckpoints, hasStatementStarts, heldStartsHeldBy, openingParam, rederiveOpeningPlugs, resizeAdjustments, settleCloseWriteOff, statementStartOf, type ImpliedOpening, type PlugChange } from "./opening";
import { runAccountSteps } from "./accountSteps";
import { toNewTransactions } from "./toTransactions";
import { balanceCashlessAccounts, TRADES_SETTLED_OUTSIDE_TYPES } from "@/core/holdings/cashless";
import { LIABILITY_ACCOUNT_TYPES } from "@/core/model/enums";
import type { CanonicalRow } from "./types";
import { applyFundEvents } from "@/core/fundevents";
import { deleteTaxDocsOfBatch } from "@/core/taxdocs/store";
import { markRemoved, markRemoving, markUndone, markWriting, markWritten, type AccountBefore, type FileNamed } from "./unfinished";

export interface CommitImportParams {
  source: string;
  accountId: string;
  currency: string;
  filename: string;
  sha256: string;
  storedPath: string | null;
  params: Record<string, unknown>;
  fresh: readonly HashedRow[];
  checkpoint: { date: IsoDate; balance: Dec } | null;
  /**
   * Balance the statement implies before its first row: recorded with the import as the statement's start, and plugged on the
   * day before that row whenever the ledger does not reach it, re-derived as rows arrive.
   */
  opening?: ImpliedOpening | null;
  /** Statement holdings (CAS closing units, demat snapshot); written as "holding" checkpoints on the same batch. */
  holdingCheckpoints?: readonly { date: IsoDate; instrumentId: string | null; quantity: Dec | null; value: Dec | null; currency: string }[];
  /** Further statement balances the file reports (a report's opening balance next to its closing one); same dedupe as `checkpoint`. */
  extraBalanceCheckpoints?: readonly { date: IsoDate; balance: Dec }[];
  /** Dividends / interest the source reports but did not receive; stored for matching against bank credits. */
  reportedIncome?: readonly { kind: "DIVIDEND" | "INTEREST"; date: IsoDate; instrumentId: string | null; symbol?: string; isin?: string; quantity?: Dec; perUnit?: Dec; amount: Dec; currency: string }[];
  /** Sold lots a report describes (entry date, cost), stored for reconstructing acquisitions the ledger never saw. */
  lots?: readonly { instrumentId: string | null; symbol?: string; isin?: string; section: string; entryDate: IsoDate; exitDate: IsoDate; quantity: Dec; buyValue: Dec; sellValue: Dec }[];
  instrumentIdFor?: (ref: { symbol?: string; isin?: string; name?: string }) => string | null;
  /** A row as it is booked, and what is booked with it (accountSteps.ts). */
  booked?: (row: CanonicalRow, hash: string) => CanonicalRow[];
  /** Numbers the statement prints for this account (its demat), merged into the account's identifiers. */
  accountIdentifiers?: Record<string, string>;
  /** The follow-up steps (`afterStatements`) are the caller's to run: until they have, the account is marked as due for them. */
  followUpsDue?: boolean;
}

export interface CommitImportResult {
  batchId: string;
  inserted: number;
  checkpointed: boolean;
  holdingCheckpoints: number;
  /** An opening-balance plug was written for this statement's start (the ledger did not reach the balance it implies). */
  openingRecorded: boolean;
  /** Earlier-recorded plugs this statement reached back over, re-derived or removed. */
  openingChanges: PlugChange[];
  /** Counterpart rows created from another account's statement that this statement's own rows replaced. */
  mirrorsReplaced: number;
  /** Created counterparts this statement covers but does not show, removed with their links. */
  mirrorsDropped: number;
  /** Reported dividends / interest stored for matching. */
  incomeReported: number;
  /** Sold lots stored for reconstruction. */
  lotsReported: number;
}

/**
 * Writes an import batch + its transactions (+ balance checkpoint). Not atomic across the
 * IPC bridge, so a failure mid-way compensates by deleting whatever the batch wrote. Cut off instead (the app closed), it is
 * undone the same way on the next open, from the mark written before its first row (unfinished.ts, finishImports.ts).
 */
export async function commitImport(db: Db, p: CommitImportParams): Promise<CommitImportResult> {
  const fresh = [...p.fresh];
  // the statement's start is recorded whatever the ledger holds; its plug is the re-derivation's to write
  const startParams = p.opening ? openingParam(p.opening, p.currency) : {};
  // What this commit changes outside its own batch, kept so a failure part-way puts it back: the account's
  // identifiers and its plugs (an adjustment to a statement adopted or removed, an opening plug re-derived).
  const accountBefore = await repo.getAccount(db, p.accountId);
  const accountRowsBefore = (await repo.listTransactions(db, { accountId: p.accountId }, { limit: 1_000_000, offset: 0 })).rows;
  const plugsBefore = accountRowsBefore.filter((t) => t.type === "OPENING_BALANCE");
  // and the counterparts created for this account with their links: replacing or dropping them deletes both
  const mirrorsBefore = accountRowsBefore.filter((t) => !!(t.raw as Record<string, unknown> | null)?.mirrorOf);
  const mirrorLinksBefore = await repo.listTransferLinksForTransactions(db, mirrorsBefore.map((t) => t.id));
  const before: AccountBefore = { identifiers: accountBefore?.identifiers ?? null, plugs: plugsBefore, mirrors: mirrorsBefore, mirrorLinks: mirrorLinksBefore };
  const batchId = repo.newId();
  await markWriting(db, { batchId, accountId: p.accountId, before });
  try {
    const batch = await repo.createImportBatch(db, {
      id: batchId,
      source: p.source,
      accountId: p.accountId,
      filename: p.filename,
      sha256: p.sha256,
      storedPath: p.storedPath,
      rowCount: fresh.length,
      params: { ...p.params, ...startParams },
    });
    const rows = toNewTransactions(fresh, {
      accountId: p.accountId,
      importBatchId: batch.id,
      instrumentIdFor: p.instrumentIdFor,
      ...(p.booked ? { booked: p.booked } : {}),
      now: nowIso(),
      makeId: repo.newId,
      // the rows' printed balances read as the account's statements print them: amount owed on a card
      liability: accountBefore ? LIABILITY_ACCOUNT_TYPES.has(accountBefore.type) : false,
    });
    await repo.insertTransactions(db, rows);
    let checkpointed = false;
    for (const cp of [...(p.checkpoint ? [p.checkpoint] : []), ...(p.extraBalanceCheckpoints ?? [])]) {
      // the same closing balance from an overlapping file is not written twice
      if (await repo.hasBalanceCheckpoint(db, p.accountId, cp.date, cp.balance)) continue;
      await repo.addCheckpoint(db, {
        accountId: p.accountId,
        date: cp.date,
        kind: "balance",
        value: cp.balance,
        currency: p.currency,
        source: p.source,
        importBatchId: batch.id,
      });
      if (cp === p.checkpoint) checkpointed = true;
    }
    const existingHoldings = (p.holdingCheckpoints?.length ?? 0) > 0 ? await repo.allCheckpoints(db) : [];
    let holdingsWritten = 0;
    for (const h of p.holdingCheckpoints ?? []) {
      // the same statement imported twice must not double its month-end values
      const dup = existingHoldings.some((c) => c.accountId === p.accountId && c.kind === "holding" && c.date === h.date && c.instrumentId === h.instrumentId && (c.value?.toFixed() ?? null) === (h.value?.toFixed() ?? null) && (c.quantity?.toFixed() ?? null) === (h.quantity?.toFixed() ?? null));
      if (dup) continue;
      holdingsWritten += 1;
      await repo.addCheckpoint(db, {
        accountId: p.accountId,
        date: h.date,
        kind: "holding",
        instrumentId: h.instrumentId,
        quantity: h.quantity,
        value: h.value,
        currency: h.currency,
        source: p.source,
        importBatchId: batch.id,
      });
    }
    if (p.reportedIncome && p.reportedIncome.length > 0) {
      const now = nowIso();
      await repo.insertReportedIncome(
        db,
        p.reportedIncome.map((r) => ({
          id: repo.newId(),
          accountId: p.accountId,
          instrumentId: r.instrumentId,
          importBatchId: batch.id,
          kind: r.kind,
          date: r.date,
          quantity: r.quantity ?? null,
          perUnit: r.perUnit ?? null,
          amount: r.amount,
          currency: r.currency,
          symbol: r.symbol ?? null,
          isin: r.isin ?? null,
          source: p.source,
          createdAt: now,
        })),
      );
    }
    if (p.lots && p.lots.length > 0) {
      const now = nowIso();
      await repo.insertReportedLots(
        db,
        p.lots.map((l) => ({ id: repo.newId(), accountId: p.accountId, instrumentId: l.instrumentId, importBatchId: batch.id, symbol: l.symbol ?? null, isin: l.isin ?? null, section: l.section, entryDate: l.entryDate, exitDate: l.exitDate, quantity: l.quantity, buyValue: l.buyValue, sellValue: l.sellValue, source: p.source, createdAt: now })),
      );
    }
    // Everything below changes rows outside this batch; the catch restores them from the snapshot above.
    if (accountBefore && p.accountIdentifiers && Object.entries(p.accountIdentifiers).some(([k, v]) => accountBefore.identifiers[k] !== v)) {
      await repo.updateAccount(db, p.accountId, { identifiers: { ...accountBefore.identifiers, ...p.accountIdentifiers } });
    }
    // A balance adjustment left behind by a report this one replaced follows the new report when it
    // carries a checkpoint on that date; with no checkpoint left on its date it has nothing to stand on and goes.
    const written = new Set([...(p.checkpoint ? [p.checkpoint.date] : []), ...(p.extraBalanceCheckpoints ?? []).map((c) => c.date)]);
    const onDate = new Set((await repo.allCheckpoints(db)).filter((c) => c.accountId === p.accountId && c.kind === "balance").map((c) => c.date));
    for (const t of plugsBefore) {
      if (t.importBatchId !== null || (t.raw as Record<string, unknown> | null)?.adjustment !== "statement_gap") continue;
      if (written.has(t.tradeDate)) await repo.updateTransaction(db, t.id, { importBatchId: batch.id });
      else if (!onDate.has(t.tradeDate)) await repo.deleteTransaction(db, t.id);
    }
    // Rows dated on/before an earlier-recorded opening plug change what that plug has to cover, and this statement's start is
    // plugged if the ledger does not reach it
    let earliest: IsoDate | null = p.opening?.date ?? null;
    for (const h of p.fresh) if (earliest === null || h.row.tradeDate < earliest) earliest = h.row.tradeDate;
    // this statement's own plug is reported as recorded, not as a change to an earlier one
    const own = p.opening;
    const openingChanges = (earliest ? await rederiveOpeningPlugs(db, p.accountId, earliest) : []).filter((c) => !(own && c.date === own.date && c.before.isZero() && c.impliedBalance.eq(own.balance)));
    const openingRecorded = p.opening ? (await repo.listTransactions(db, { importBatchId: batch.id, type: "OPENING_BALANCE" }, { limit: 1_000, offset: 0 })).rows.some((t) => typeof (t.raw as Record<string, unknown> | null)?.statementStart === "string") : false;
    // last, once nothing else can fail: this account's own rows replace the counterparts created for it
    const mirrorsReplaced = await replaceMirrorsWithRows(db, p.accountId, rows as unknown as Transaction[]);
    // and the ones it covers without showing are not this account's money
    const mirrorsDropped = sourceListsCashMovements(p.source) ? await dropMirrorsDisprovedByRows(db, p.accountId, rows as unknown as Transaction[]) : 0;
    // a fund's payout finds its bank credit again in a re-imported statement
    await refreshFundEvents(db);
    // a closed account's write-off is what is left with these rows in
    await settleCloseWriteOff(db, p.accountId);
    await markWritten(db, { batchId, accountId: p.accountId, sha256: p.sha256, followUpsDue: p.followUpsDue ?? false });
    return {
      batchId: batch.id,
      // what an add-on books with a row is not a row of the file
      inserted: fresh.length + (openingRecorded ? 1 : 0),
      checkpointed,
      holdingCheckpoints: holdingsWritten,
      openingRecorded,
      openingChanges,
      mirrorsReplaced,
      mirrorsDropped,
      incomeReported: p.reportedIncome?.length ?? 0,
      lotsReported: p.lots?.length ?? 0,
    };
  } catch (e) {
    await undoCommit(db, batchId, p.accountId, before, (step) => step().then(() => undefined, () => undefined));
    await markUndone(db, batchId).catch(() => undefined);
    throw e;
  }
}

/**
 * Take back an import that did not finish: everything it wrote, and what it changed of the account put back as it found it.
 * Safe to run again if it is itself cut off. `attempt` runs each step; a failed commit goes on past a step that fails.
 */
export async function undoCommit(db: Db, batchId: string, accountId: string, before: AccountBefore, attempt: (step: () => Promise<unknown>) => Promise<unknown> = (step) => step()): Promise<void> {
  // plugs the commit adopted, removed or re-derived, and the account's identifiers, go back as they were
  await attempt(() => restorePlugs(db, accountId, before.plugs));
  const { identifiers } = before;
  if (identifiers) await attempt(() => repo.updateAccount(db, accountId, { identifiers }));
  // links on the batch's rows would refuse the row delete; they go first
  await attempt(async () => {
    const { rows } = await repo.listTransactions(db, { importBatchId: batchId }, { limit: 1_000_000, offset: 0 });
    await repo.deleteTransferLinksForTransactions(db, rows.map((r) => r.id));
  });
  await attempt(() => repo.deleteReportedIncomeByBatch(db, batchId));
  await attempt(() => repo.deleteReportedLotsByBatch(db, batchId));
  await attempt(() => repo.deleteCheckpointsByBatch(db, batchId));
  await attempt(() => repo.deleteTransactionsByBatch(db, batchId));
  await attempt(() => repo.deleteImportBatch(db, batchId));
  // the counterparts this commit replaced or dropped come back, with their links
  await attempt(() => restoreMirrors(db, before.mirrors, before.mirrorLinks));
}

/** Put back the created counterparts (and their links) a failed commit deleted; a link it handed to a batch row went with that row. */
async function restoreMirrors(db: Db, mirrors: readonly Transaction[], links: Awaited<ReturnType<typeof repo.listTransferLinksForTransactions>>): Promise<void> {
  const gone: Transaction[] = [];
  for (const m of mirrors) if (!(await repo.getTransaction(db, m.id))) gone.push(m);
  if (gone.length > 0) await repo.insertTransactions(db, gone);
  // a leg in a link now (the link kept, or one made since) keeps it: one link per row
  const taken = new Set((await repo.listTransferLinksForTransactions(db, links.flatMap((l) => [l.outTxnId, l.inTxnId]))).flatMap((l) => [l.outTxnId, l.inTxnId]));
  await repo.restoreTransferLinks(db, links.filter((l) => !taken.has(l.outTxnId) && !taken.has(l.inTxnId)));
}

/** Put the account's plugs back as a failed commit found them: adopted ones detached, removed ones re-inserted, re-derived ones reverted, written ones removed. */
async function restorePlugs(db: Db, accountId: string, before: readonly Transaction[]): Promise<void> {
  const was = new Set(before.map((t) => t.id));
  for (const t of (await repo.listTransactions(db, { accountId, type: "OPENING_BALANCE" }, { limit: 1_000_000, offset: 0 })).rows) {
    const raw = t.raw as Record<string, unknown> | null;
    if (!was.has(t.id) && (typeof raw?.statementStart === "string" || raw?.adjustment === "closed")) await repo.deleteTransaction(db, t.id);
  }
  for (const t of before) {
    const now = await repo.getTransaction(db, t.id);
    if (!now) await repo.insertTransactions(db, [t]);
    else if (now.importBatchId !== t.importBatchId || !now.amount.eq(t.amount) || now.narration !== t.narration) {
      await repo.updateTransaction(db, t.id, { importBatchId: t.importBatchId, amount: t.amount, narration: t.narration });
    }
  }
}

export interface DeleteImportResult {
  transactions: number;
  checkpoints: number;
  links: number;
  openingChanges: PlugChange[];
  /** Reported dividends / interest removed with the batch; their bank matches were undone first. */
  incomeReported: number;
  /** Sold lots removed with the batch. */
  lotsReported: number;
}

/** The rows the app wrote, or read differently, because of rows that are going: see `deleteRowsStandingOn`. */
export const rowsStandingOn = (all: readonly Transaction[], goneIds: ReadonlySet<string>): Transaction[] =>
  all.filter((t) => ["standsOn", "mirrorOf", "bookedWith", "paidOutBy"].some((k) => goneIds.has(String((t.raw as Record<string, unknown> | null)?.[k]))));

/** The other accounts those are in. */
export const othersStandingOn = (all: readonly Transaction[], going: readonly Transaction[], accountId: string | null): string[] =>
  [...new Set(rowsStandingOn(all, new Set(going.map((t) => t.id))).map((t) => t.accountId))].filter((id) => id !== accountId);

/**
 * The rows the app wrote that stand on rows that are going (raw.standsOn: a payout booked from its bank credit; raw.mirrorOf: the
 * other side created for one; raw.bookedWith: what an add-on booked with one) go with them, links too. Those of `batchId` are left to the import that takes them.
 * Returns them as they were.
 */
export async function deleteRowsStandingOn(db: Db, goneIds: ReadonlySet<string>, batchId?: string): Promise<Transaction[]> {
  const gone: Transaction[] = [];
  for (const t of await repo.allTransactions(db)) {
    const raw = t.raw as Record<string, unknown> | null;
    // a statement's own row read as a maturity because of one of them (paidOut.ts) is what it printed again
    if (typeof raw?.paidOutBy === "string" && goneIds.has(raw.paidOutBy) && !(batchId !== undefined && t.importBatchId === batchId)) {
      const { paidOutBy: _credit, ...rest } = raw;
      await repo.updateTransaction(db, t.id, { type: "DEPOSIT", instrumentId: null, raw: rest });
      gone.push(t);
      continue;
    }
    const on = [raw?.standsOn, raw?.bookedWith, raw?.mirrorOf].find((x) => typeof x === "string");
    if (typeof on !== "string" || !goneIds.has(on) || (batchId !== undefined && t.importBatchId === batchId)) continue;
    await repo.deleteTransferLinksForTransactions(db, [t.id]);
    await repo.deleteTransaction(db, t.id);
    gone.push(t);
  }
  return gone;
}

/**
 * Remove an import batch and everything it wrote: transfer links touching its rows first (they
 * reference them, and the database refuses otherwise), then its checkpoints, its rows and the
 * batch itself. The opening-balance plugs the remaining statements lean on are re-derived,
 * so deleting an older statement gives the newer one back the balance it implies.
 */
export async function deleteImport(db: Db, batchId: string): Promise<DeleteImportResult> {
  const rows = (await repo.listTransactions(db, { importBatchId: batchId }, { limit: 1_000_000, offset: 0 })).rows;
  const accountIds = new Set(rows.map((r) => r.accountId));
  let earliest: IsoDate | null = null;
  for (const r of rows) if (earliest === null || r.tradeDate < earliest) earliest = r.tradeDate;
  // the statement's start goes with it: another import of the same start plugs it now, if the ledger needs it
  const goingBatch = (await repo.listImportBatches(db)).find((b) => b.id === batchId);
  const start = goingBatch ? statementStartOf(goingBatch.params) : null;
  if (start && goingBatch?.accountId) {
    accountIds.add(goingBatch.accountId);
    if (earliest === null || start.date < earliest) earliest = start.date;
  }
  // and the starts of statements whose rows it held: no longer held, their plugs go
  const heldFrom = new Map<string, IsoDate>();
  for (const h of await heldStartsHeldBy(db, batchId)) if (!heldFrom.has(h.accountId) || h.date < heldFrom.get(h.accountId)!) heldFrom.set(h.accountId, h.date);
  const links = await repo.deleteTransferLinksForTransactions(db, rows.map((r) => r.id));
  // the bank rows this report re-typed go back to what they were before its matches are forgotten
  const income = await repo.listReportedIncome(db, { importBatchId: batchId });
  await unattributeReportedIncome(db, income);
  const incomeReported = await repo.deleteReportedIncomeByBatch(db, batchId);
  const lotsDeleted = await repo.deleteReportedLotsByBatch(db, batchId);
  // a tax document goes with the import of its file (src/core/taxdocs/store.ts): it is no account's, so nothing else here finds it
  await deleteTaxDocsOfBatch(db, batchId);
  const checkpoints = await repo.deleteCheckpointsByBatch(db, batchId);
  // rows the app wrote that stand on one of these (a redemption's payout: raw.standsOn) say nothing once it is gone
  const stood = await deleteRowsStandingOn(db, new Set(rows.map((r) => r.id)), batchId);
  const transactions = await repo.deleteTransactionsByBatch(db, batchId);
  const batch = (await repo.listImportBatches(db)).find((b) => b.id === batchId);
  await repo.deleteImportBatch(db, batchId);
  // holdings reconstructed for this account were built on evidence or ledger rows that are gone now: the caller rebuilds them
  if (batch?.accountId && batch.source !== "holdings_reconstruction") {
    for (const b of await repo.listImportBatches(db)) if (b.source === "holdings_reconstruction" && b.accountId === batch.accountId) await deleteImport(db, b.id);
  }
  // an add-on's own rows follow the rows and imports that remain
  for (const accountId of new Set([...accountIds, ...(goingBatch?.accountId ? [goingBatch.accountId] : [])])) await runAccountSteps(db, accountId);
  const openingChanges: PlugChange[] = [];
  if (earliest !== null) for (const accountId of accountIds) openingChanges.push(...(await rederiveOpeningPlugs(db, accountId, heldFrom.has(accountId) && heldFrom.get(accountId)! < earliest ? heldFrom.get(accountId)! : earliest)));
  for (const [accountId, from] of heldFrom) if (!accountIds.has(accountId) || earliest === null) openingChanges.push(...(await rederiveOpeningPlugs(db, accountId, from)));
  // and a printed balance the rows that went had reached is a difference inside a statement again: its adjustment is back, as
  // if the file had never been imported
  for (const accountId of new Set([...accountIds, ...heldFrom.keys(), ...(goingBatch?.accountId ? [goingBatch.accountId] : [])])) if (await hasStatementStarts(db, accountId)) await adjustToStatementCheckpoints(db, accountId);
  // the other accounts whose rows stood on these: their adjustments and closing write-offs are sized without them
  const stoodFrom = new Map<string, IsoDate>();
  for (const r of stood) if (!stoodFrom.has(r.accountId) || r.tradeDate < stoodFrom.get(r.accountId)!) stoodFrom.set(r.accountId, r.tradeDate);
  for (const [accountId, from] of stoodFrom) if (!accountIds.has(accountId)) await resizeAdjustments(db, accountId, from);
  for (const accountId of new Set([...accountIds, ...(goingBatch?.accountId ? [goingBatch.accountId] : [])])) await settleCloseWriteOff(db, accountId);
  // a deposit marked paid out whose money leaving, or closing, these rows showed: the app's own stand in (paidOut.ts)
  if (batch?.source !== "holdings_reconstruction") await settlePaidOut(db);
  // an account that holds things, not money: the money its deleted purchases and sales moved goes with them
  for (const a of await repo.listAccounts(db)) if (accountIds.has(a.id) && TRADES_SETTLED_OUTSIDE_TYPES.has(a.type)) await balanceCashlessAccounts(db, a.id);
  // a fund's payout whose bank credit went with this statement is marked so, and its event says to pick it again
  await refreshFundEvents(db);
  return { transactions, checkpoints, links, openingChanges, incomeReported, lotsReported: lotsDeleted };
}

/**
 * Re-apply the fund events after the ledger under them changed. Never fails an import: whatever it could not do is done
 * on the next open, when the maintenance runs it again.
 */
async function refreshFundEvents(db: Db): Promise<void> {
  try {
    if ((await repo.listFundEvents(db)).length > 0) await applyFundEvents(db);
  } catch {
    // the every-open maintenance applies them again
  }
}

/**
 * Remove an earlier import that `by` replaces. Cut off part-way, the removal is finished on the next open (finishImports.ts);
 * cut off before the file itself is in, the app names both until one of them is.
 */
export async function replaceImport(db: Db, batch: ImportBatch, by?: FileNamed): Promise<void> {
  const all = await repo.allTransactions(db);
  const others = othersStandingOn(all, all.filter((t) => t.importBatchId === batch.id), batch.accountId);
  await markRemoving(db, { batchId: batch.id, accountId: batch.accountId, source: batch.source, sha256: batch.sha256, filename: batch.filename, holdings: [], others, replacedBy: by ? { sha256: by.sha256, filename: by.filename } : null });
  await deleteImport(db, batch.id);
  // the account's holdings went with it, and are worked out again by the steps that follow
  await markRemoved(db, batch.id, batch.accountId);
}

export interface SupersededImport {
  batchId: string;
  filename: string;
  period: { from: IsoDate; to: IsoDate };
}

/** The period a summary report covers, as `commitImport` stores it in the batch params. */
export function periodOfBatch(params: Record<string, unknown>): { from: IsoDate; to: IsoDate; scope?: string } | null {
  const p = params.period as { from?: unknown; to?: unknown; scope?: unknown } | undefined;
  return p && typeof p.from === "string" && typeof p.to === "string" ? { from: p.from, to: p.to, ...(typeof p.scope === "string" ? { scope: p.scope } : {}) } : null;
}

/** Two reports of one source and account are about the same thing only within one scope (a funds statement's segment). */
const sameScope = (a: { scope?: string }, b: { scope?: string }): boolean => (a.scope ?? null) === (b.scope ?? null);

export interface ImportConflicts {
  /** The same file (sha256) is already imported for this source and account: skip it. */
  duplicate?: ImportBatch;
  /** An earlier import covers a period that contains this one: the smaller report has nothing to add. */
  containing?: ImportBatch;
  /** Earlier imports whose periods overlap this one only partly: neither can replace the other. */
  partial: ImportBatch[];
  /** Earlier imports whose periods lie inside this one: `supersedeOverlappingImports` removes them. */
  replaces: ImportBatch[];
}

/** What a report's parse carries that an import batch may or may not have stored (`params.features`): a re-import that brings more is an upgrade. */
export function featuresOf(parsed: { reportedIncome?: readonly unknown[]; lots?: readonly unknown[] }): string[] {
  return [...(parsed.reportedIncome?.length ? ["income"] : []), ...(parsed.lots?.length ? ["lots"] : [])];
}

/** What stands in the way of importing a summary report for this period. */
export async function importConflicts(db: Db, p: { source: string; accountId: string; period: { from: IsoDate; to: IsoDate; scope?: string }; sha256?: string; features?: readonly string[] }): Promise<ImportConflicts> {
  const out: ImportConflicts = { partial: [], replaces: [] };
  for (const b of await repo.listImportBatches(db)) {
    if (b.source !== p.source || b.accountId !== p.accountId) continue;
    if (p.sha256 !== undefined && b.sha256 === p.sha256) {
      // the same file again is a duplicate — unless this parse carries evidence the earlier import never stored (the app has since learned to read it)
      const stored = new Set(Array.isArray(b.params.features) ? (b.params.features as string[]) : []);
      const upgrade = (p.features ?? []).some((f) => !stored.has(f));
      if (!upgrade) {
        out.duplicate ??= b;
        continue;
      }
    }
    const period = periodOfBatch(b.params);
    if (!period || !sameScope(period, p.period) || period.from > p.period.to || period.to < p.period.from) continue;
    const inside = period.from >= p.period.from && period.to <= p.period.to;
    if (inside) {
      out.replaces.push(b);
      continue;
    }
    if (period.from <= p.period.from && period.to >= p.period.to) out.containing ??= b;
    else out.partial.push(b);
  }
  return out;
}

/**
 * A summary report (a Tax P&L for a financial year, or part of one) replaces any earlier import
 * of the same source into the same account whose period lies inside its own, the same period
 * included: a part-year download re-taken at year end must not leave two sets of the same charges.
 * A larger or partly overlapping earlier import is never removed (see `importConflicts`).
 * Balance adjustments the user accepted on the removed report's checkpoints are kept: they
 * are detached from the batch before it goes. Returns what was removed; the caller re-checks
 * duplicates afterwards, since the removed rows no longer count as existing.
 */
export async function supersedeOverlappingImports(db: Db, p: { source: string; accountId: string; period: { from: IsoDate; to: IsoDate; scope?: string }; by?: FileNamed }): Promise<SupersededImport[]> {
  const out: SupersededImport[] = [];
  for (const b of await repo.listImportBatches(db)) {
    if (b.source !== p.source || b.accountId !== p.accountId) continue;
    const period = periodOfBatch(b.params);
    if (!period || !sameScope(period, p.period) || period.from < p.period.from || period.to > p.period.to) continue;
    const rows = (await repo.listTransactions(db, { importBatchId: b.id }, { limit: 1_000_000, offset: 0 })).rows;
    for (const r of rows) {
      if (r.type === "OPENING_BALANCE" && (r.raw as Record<string, unknown> | null)?.adjustment === "statement_gap") await repo.updateTransaction(db, r.id, { importBatchId: null });
    }
    await replaceImport(db, b, p.by);
    out.push({ batchId: b.id, filename: b.filename, period });
  }
  return out;
}

export interface DeleteAccountResult {
  imports: number;
  transactions: number;
}

/**
 * Remove an account and everything that hangs off it: each of its imports (links, checkpoints,
 * rows, batch), then its remaining rows (manual ones, plugs), checkpoints and valuations, then
 * the account. Instruments it held stay; they may be held elsewhere.
 */
export async function deleteAccountWithData(db: Db, accountId: string, opts: { keepStanding?: boolean } = {}): Promise<DeleteAccountResult> {
  const total = (await repo.listTransactions(db, { accountId }, { limit: 1, offset: 0 })).total;
  // rows that reference the account and would refuse its deletion go first, before anything is removed
  await repo.detachImportPresetsFromAccount(db, accountId);
  await repo.deleteGoalLinksByAccount(db, accountId);
  const batches = (await repo.listImportBatches(db)).filter((b) => b.accountId === accountId);
  for (const b of batches) await deleteImport(db, b.id);
  await unattributeReportedIncome(db, await repo.listReportedIncome(db, { accountId }));
  await repo.deleteReportedIncomeByAccount(db, accountId);
  await repo.deleteReportedLotsByAccount(db, accountId);
  // fund events recorded on its holdings go with it; their rows are among the account's rows below
  await repo.deleteFundEventsByAccount(db, accountId);
  const rest = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0 })).rows;
  // what the app wrote in other accounts from these rows goes with them, as with a row or an import that is deleted
  const stood = opts.keepStanding ? [] : await deleteRowsStandingOn(db, new Set(rest.map((r) => r.id)));
  await repo.deleteTransferLinksForTransactions(db, rest.map((r) => r.id));
  await repo.deleteTransactionsByAccount(db, accountId);
  for (const r of stood) if (r.accountId !== accountId) await resizeAdjustments(db, r.accountId, r.tradeDate);
  await repo.deleteCheckpointsByAccount(db, accountId);
  await repo.deleteValuationsByAccount(db, accountId);
  await repo.deleteAccount(db, accountId);
  return { imports: batches.length, transactions: total };
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const buf = new Uint8Array(bytes.byteLength);
  buf.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
