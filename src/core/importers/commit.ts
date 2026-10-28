import type { Db } from "@/core/db/drizzle";
import type { Dec } from "@/core/model/decimal";
import { nowIso, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import type { HashedRow } from "./hash";
import { hashedOpeningRow, rederiveOpeningPlugs, type ImpliedOpening, type PlugChange } from "./opening";
import { toNewTransactions } from "./toTransactions";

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
  /** Balance the statement implies before its first row; recorded as an OPENING_BALANCE plug unless already on the ledger. */
  opening?: ImpliedOpening | null;
  /** Statement holdings (CAS closing units, demat snapshot); written as "holding" checkpoints on the same batch. */
  holdingCheckpoints?: readonly { date: IsoDate; instrumentId: string | null; quantity: Dec | null; value: Dec | null; currency: string }[];
  instrumentIdFor?: (ref: { symbol?: string; isin?: string; name?: string }) => string | null;
}

export interface CommitImportResult {
  batchId: string;
  inserted: number;
  checkpointed: boolean;
  holdingCheckpoints: number;
  /** An opening-balance plug was written for this statement. */
  openingRecorded: boolean;
  /** Earlier-recorded plugs this statement reached back over, re-derived or removed. */
  openingChanges: PlugChange[];
}

/**
 * Writes an import batch + its transactions (+ balance checkpoint). Not atomic across the
 * IPC bridge, so a failure mid-way compensates by deleting whatever the batch wrote.
 */
export async function commitImport(db: Db, p: CommitImportParams): Promise<CommitImportResult> {
  const opening = p.opening ? await hashedOpeningRow(db, p.source, p.accountId, p.opening, p.currency) : null;
  const fresh = opening ? [opening, ...p.fresh] : [...p.fresh];
  const batch = await repo.createImportBatch(db, {
    source: p.source,
    accountId: p.accountId,
    filename: p.filename,
    sha256: p.sha256,
    storedPath: p.storedPath,
    rowCount: fresh.length,
    params: p.params,
  });
  try {
    const rows = toNewTransactions(fresh, {
      accountId: p.accountId,
      importBatchId: batch.id,
      instrumentIdFor: p.instrumentIdFor,
      now: nowIso(),
      makeId: repo.newId,
    });
    await repo.insertTransactions(db, rows);
    if (p.checkpoint) {
      await repo.addCheckpoint(db, {
        accountId: p.accountId,
        date: p.checkpoint.date,
        kind: "balance",
        value: p.checkpoint.balance,
        currency: p.currency,
        source: p.source,
        importBatchId: batch.id,
      });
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
    // Rows dated on/before an earlier-recorded opening plug change what that plug has to cover.
    let earliest: IsoDate | null = null;
    for (const h of p.fresh) if (earliest === null || h.row.tradeDate < earliest) earliest = h.row.tradeDate;
    const openingChanges = earliest ? await rederiveOpeningPlugs(db, p.accountId, earliest) : [];
    return {
      batchId: batch.id,
      inserted: rows.length,
      checkpointed: p.checkpoint !== null,
      holdingCheckpoints: holdingsWritten,
      openingRecorded: opening !== null,
      openingChanges,
    };
  } catch (e) {
    await repo.deleteCheckpointsByBatch(db, batch.id).catch(() => 0);
    await repo.deleteTransactionsByBatch(db, batch.id).catch(() => 0);
    await repo.deleteImportBatch(db, batch.id).catch(() => undefined);
    throw e;
  }
}

export interface DeleteImportResult {
  transactions: number;
  checkpoints: number;
  links: number;
  openingChanges: PlugChange[];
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
  const links = await repo.deleteTransferLinksForTransactions(db, rows.map((r) => r.id));
  const checkpoints = await repo.deleteCheckpointsByBatch(db, batchId);
  const transactions = await repo.deleteTransactionsByBatch(db, batchId);
  await repo.deleteImportBatch(db, batchId);
  const openingChanges: PlugChange[] = [];
  if (earliest !== null) for (const accountId of accountIds) openingChanges.push(...(await rederiveOpeningPlugs(db, accountId, earliest)));
  return { transactions, checkpoints, links, openingChanges };
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const buf = new Uint8Array(bytes.byteLength);
  buf.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
