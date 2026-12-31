// An import made before its reader recorded all a file says of the days it covers (a funds statement's printed period, the
// period above a bank statement's rows) is brought up to what the reader records today, in place: the import's
// record is changed, never its rows, so re-reading cannot change the ledger, and a second re-read finds nothing to change.
//
// Two ways in, for the same file: the folder plan meets it again (the same bytes, already imported into that account), and
// the every-open maintenance reads the copy the import kept (`storedPath`) once per import and recording version. A file the
// app cannot read alone (an encrypted PDF: no password is kept) waits for the folder, where the run asks for it.
//
// Only what an import records of its days and of its card (`RECORDED_PARAMS`: the card's name and its rewards as the statement
// prints them, which no row holds) is refreshed. What else it records that the ledger is built on
// (a broker's orders and overnight-fund parkings, reported dividends and sold lots, checkpoints) is not touched here: the
// reported lines come with a re-import (the folder plan offers it), the rest with a rebuild.

import { eq } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { importBatches, type ImportBatch } from "@/core/db/schema";
import { acquireLedgerLock } from "@/core/ledgerLock";
import * as repo from "@/core/repo";
import { parserById } from "./bespoke/registry";
import { sha256HexBytes } from "./commit";
import { fileDayOf } from "./fileCovers";
import type { ColumnMapping } from "./generic/mapping";
import { isPdf, loadGrid } from "./loadGrid";
import { headerSignatures } from "./presets";
import { RECORDED_PARAMS, readStatement, recordedOf, type ReadStatement, type Reader, type StatementFileInput } from "./statementImport";
import type { Grid } from "./types";

/** A file's table as the folder and the commit read it: a saved mapping's header row and sheet, a PDF's columns by the known headers. */
export async function gridOf(bytes: Uint8Array, filename: string, password: string | undefined, m?: ColumnMapping): Promise<Grid> {
  const pdf = isPdf(bytes, filename);
  const loaded = await loadGrid(bytes, filename, {
    pdf: { preferHeaders: headerSignatures() },
    ...(m && !pdf ? { headerRow: m.headerRow, ...(m.sheet !== undefined ? { sheet: m.sheet } : {}) } : {}),
    ...(password !== undefined ? { password } : {}),
  });
  return loaded.grid;
}

/** What today's reading of an import's own file records of its days and the import lacks or records otherwise; null when nothing. */
export function recordedPatch(batch: Pick<ImportBatch, "source" | "params">, read: ReadStatement): Record<string, unknown> | null {
  if (read.source !== batch.source) return null;
  const now = recordedOf(read) as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const k of RECORDED_PARAMS) {
    if (now[k] === undefined) continue;
    // the days its rows span are the rows it holds: kept as recorded, only filled in where none were
    if (k === "span" && batch.params.span !== undefined) continue;
    if (JSON.stringify(now[k]) !== JSON.stringify(batch.params[k])) patch[k] = now[k];
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Write the patch onto the import, as it stands now (another key may have been written since it was read). */
export async function applyRecordedPatch(db: Db, batchId: string, patch: Record<string, unknown>): Promise<void> {
  const unlock = await acquireLedgerLock(db);
  try {
    const now = (await repo.listImportBatches(db)).find((b) => b.id === batchId);
    if (!now) return;
    await db.update(importBatches).set({ params: { ...now.params, ...patch } }).where(eq(importBatches.id, batchId));
  } finally {
    unlock();
  }
}

/** The reader an import was made with: its parser, or the column mapping it recorded. Null for what no reader made (a reconstruction). */
function readerOf(batch: ImportBatch): Reader | null {
  if (batch.source === "generic") {
    const mapping = batch.params.mapping as ColumnMapping | undefined;
    return mapping && typeof mapping === "object" ? { kind: "mapping", id: "recorded", label: "the import's own mapping", mapping } : null;
  }
  const parser = parserById(batch.source);
  return parser ? { kind: "parser", id: parser.id, label: parser.label, parser } : null;
}

/** Read an import's own file (its bytes, which must be the ones imported) as it went into its account; null when it cannot be. */
export async function readImportedFile(db: Db, batch: ImportBatch, bytes: Uint8Array): Promise<ReadStatement | null> {
  const reader = readerOf(batch);
  if (!reader || !batch.accountId) return null;
  if ((await sha256HexBytes(bytes)) !== batch.sha256) return null;
  const account = await repo.getAccount(db, batch.accountId);
  if (!account) return null;
  const day = fileDayOf(batch);
  const input: StatementFileInput = { filename: batch.filename, bytes, sha256: batch.sha256, ...(day ? { day } : {}) };
  if (reader.kind !== "parser" || !isPdf(bytes, batch.filename)) {
    const grid = await gridOf(bytes, batch.filename, undefined, reader.kind === "mapping" ? reader.mapping : undefined).catch(() => undefined);
    if (grid) input.grid = grid;
    else if (reader.kind !== "parser") return null;
  }
  return readStatement(input, reader, account);
}

/** Bump when a reader learns to record more of a file (its days, a card's rewards): every import's kept copy is read once more. */
export const RECORDING_VERSION = 2;
export const STORED_COPIES_READ_KEY = "importers.storedCopiesRead";

/** How the app reads a kept copy (the desktop's file system); none in tests or the browser preview. */
let storedFileReader: ((path: string) => Promise<Uint8Array>) | null = null;
export function setStoredFileReader(read: ((path: string) => Promise<Uint8Array>) | null): void {
  storedFileReader = read;
}

/**
 * Every import with a kept copy not yet read under this recording version is read from it and brought up to what its reader
 * records today (see the head of this file). An import is marked read once its copy's bytes were in hand: read and recorded,
 * or for a cause reading again would not change (the bytes are not the file imported, an encrypted PDF whose password is not
 * kept, no reader for it, a reader that refuses the file); those are not tried again until the version changes. A copy whose
 * bytes could not be had (the file system refused, the copy is not there at the moment) is tried again on the next open
 * of the app. Returns how many imports changed.
 */
export async function refreshFromStoredCopies(db: Db, read: ((path: string) => Promise<Uint8Array>) | null = storedFileReader): Promise<number> {
  if (!read) return 0;
  const batches = await repo.listImportBatches(db);
  const memo = await repo.getSetting<{ version: number; ids: string[] }>(db, STORED_COPIES_READ_KEY);
  const done = new Set(memo?.version === RECORDING_VERSION ? memo.ids : []);
  let changed = 0;
  let readNow = 0;
  for (const b of batches) {
    if (done.has(b.id) || !b.storedPath || !b.accountId) continue;
    let bytes: Uint8Array;
    try {
      bytes = await read(b.storedPath);
    } catch {
      // an I/O error: not marked, so the next open reads it again
      continue;
    }
    done.add(b.id);
    readNow += 1;
    try {
      const r = await readImportedFile(db, b, bytes);
      const patch = r ? recordedPatch(b, r) : null;
      if (patch) {
        await db.update(importBatches).set({ params: { ...b.params, ...patch } }).where(eq(importBatches.id, b.id));
        changed += 1;
      }
    } catch {
      // the bytes are there but cannot be read (encrypted, a reader that throws on them): reading them again would not
      // change that; the folder, which can ask for a password, reads it
    }
  }
  if (readNow > 0 || memo?.version !== RECORDING_VERSION) {
    const live = new Set(batches.map((b) => b.id));
    await repo.setSetting(db, STORED_COPIES_READ_KEY, { version: RECORDING_VERSION, ids: [...done].filter((id) => live.has(id)) });
  }
  return changed;
}
