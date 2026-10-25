import type { Db } from "@/core/db/drizzle";
import type { Dec } from "@/core/model/decimal";
import { nowIso, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import type { HashedRow } from "./hash";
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
  /** Statement holdings (CAS closing units, demat snapshot); written as "holding" checkpoints on the same batch. */
  holdingCheckpoints?: readonly { date: IsoDate; instrumentId: string | null; quantity: Dec | null; value: Dec | null; currency: string }[];
  instrumentIdFor?: (ref: { symbol?: string; isin?: string; name?: string }) => string | null;
}

export interface CommitImportResult {
  batchId: string;
  inserted: number;
  checkpointed: boolean;
  holdingCheckpoints: number;
}

/**
 * Writes an import batch + its transactions (+ balance checkpoint). Not atomic across the
 * IPC bridge, so a failure mid-way compensates by deleting whatever the batch wrote.
 */
export async function commitImport(db: Db, p: CommitImportParams): Promise<CommitImportResult> {
  const batch = await repo.createImportBatch(db, {
    source: p.source,
    accountId: p.accountId,
    filename: p.filename,
    sha256: p.sha256,
    storedPath: p.storedPath,
    rowCount: p.fresh.length,
    params: p.params,
  });
  try {
    const rows = toNewTransactions(p.fresh, {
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
    for (const h of p.holdingCheckpoints ?? []) {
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
    return { batchId: batch.id, inserted: rows.length, checkpointed: p.checkpoint !== null, holdingCheckpoints: p.holdingCheckpoints?.length ?? 0 };
  } catch (e) {
    await repo.deleteCheckpointsByBatch(db, batch.id).catch(() => 0);
    await repo.deleteTransactionsByBatch(db, batch.id).catch(() => 0);
    await repo.deleteImportBatch(db, batch.id).catch(() => undefined);
    throw e;
  }
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const buf = new Uint8Array(bytes.byteLength);
  buf.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
