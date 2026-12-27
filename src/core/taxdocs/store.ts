// Tax documents as they are kept: one `tax_documents` row per document read, hanging off the import of its file
// (`import_batches`: source the reader's id, no account). A document books nothing on the ledger and belongs to no account, so
// keeping one is no decision and nothing follows it: it is written by the import (the folder run, importers/folder.ts) and goes
// with its import (`deleteImport`, the journalled `import.delete`), and Delete all data clears it with everything else.
//
// Several documents of one kind and year may be on record at once (the department makes the AIS again; a return is revised):
// all are kept, and `taxDocsInForce` says which one stands.
//
// Pure TS over the drizzle `Db`: no Tauri, no DOM.

import { eq, inArray } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { importBatches, taxDocuments, type ImportBatch, type StoredTaxDocEntry, type TaxDocumentRow } from "@/core/db/schema";
import { nowIso, today, type IsoDate, type IsoTimestamp } from "@/core/model/dates";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { TAX_DOC_KINDS, type TaxBasis, type TaxDoc, type TaxDocEntry, type TaxDocKind, type TaxTopic } from "./types";

/** The file a document was read from, as an import knows it. */
export interface TaxDocFile {
  filename: string;
  bytes: Uint8Array;
  sha256: string;
  /** The file's own day (its date on disk), recorded with its import as `params.fileDay`, never after the day of the import. */
  day?: IsoDate;
}

export interface CommitTaxDocOptions {
  /** Keeps a copy of the file with its import (the app's imports folder); returns where, or null. */
  archive?: (file: TaxDocFile) => Promise<string | null>;
}

export interface CommitTaxDocResult {
  /** The import written; null when the file is imported already. */
  batch: ImportBatch | null;
  /** The import that already holds this file, when one does: nothing was written. */
  already: ImportBatch | null;
  /** The entries kept. */
  entries: number;
}

/** A document on record: as it was read, with the import that holds it. */
export interface StoredTaxDoc extends TaxDoc {
  id: string;
  batchId: string;
  /** The reader that read it (`import_batches.source`). */
  source: string;
  filename: string;
  sha256: string;
  importedAt: IsoTimestamp;
}

/** Whether an import is a tax document's (and so no account's statement): it has no account and records a document's kind. */
export function isTaxDocBatch(b: Pick<ImportBatch, "accountId" | "params">): boolean {
  return b.accountId === null && (TAX_DOC_KINDS as readonly unknown[]).includes(b.params.kind) && typeof b.params.fy === "number";
}

const stored = (e: TaxDocEntry): StoredTaxDocEntry => ({
  topic: e.topic,
  code: e.code,
  label: e.label,
  ...(e.party !== undefined ? { party: e.party } : {}),
  ...(e.date !== undefined ? { date: e.date } : {}),
  amount: e.amount.toFixed(),
  ...(e.tax !== undefined ? { tax: e.tax.toFixed() } : {}),
  basis: e.basis,
  level: e.level,
  ...(e.inactive ? { inactive: true } : {}),
  ...(e.detail !== undefined ? { detail: e.detail } : {}),
});

const entryOf = (e: StoredTaxDocEntry): TaxDocEntry => ({
  topic: e.topic as TaxTopic,
  code: e.code,
  label: e.label,
  ...(e.party !== undefined ? { party: e.party } : {}),
  ...(e.date !== undefined ? { date: e.date } : {}),
  amount: D(e.amount),
  ...(e.tax !== undefined ? { tax: D(e.tax) } : {}),
  basis: e.basis as TaxBasis,
  level: e.level,
  ...(e.inactive ? { inactive: true } : {}),
  ...(e.detail !== undefined ? { detail: e.detail } : {}),
});

/**
 * Keep a document read from a file: its import (source the reader's id, no account, one row counted per entry; `params` hold
 * the document's kind, year and day and the file's own day) and the document itself, written together or not at all. The same
 * file (by SHA-256) already imported by the same reader is not imported twice: nothing is written and `already` names its
 * import. The caller has checked that the reader read all of it: a document held by an unread note is never given to this.
 */
export async function commitTaxDoc(db: Db, file: TaxDocFile, doc: TaxDoc, readerId: string, opts: CommitTaxDocOptions = {}): Promise<CommitTaxDocResult> {
  const already = (await repo.listImportBatches(db)).find((b) => b.sha256 === file.sha256 && b.source === readerId) ?? null;
  if (already) return { batch: null, already, entries: 0 };
  const storedPath = opts.archive ? await opts.archive(file) : null;
  const now = today();
  const batchId = repo.newId();
  const at = nowIso();
  await db.batch([
    db.insert(importBatches).values({
      id: batchId,
      source: readerId,
      accountId: null,
      filename: file.filename,
      sha256: file.sha256,
      storedPath,
      rowCount: doc.entries.length,
      params: { kind: doc.kind, fy: doc.fy, asOf: doc.asOf, ...(file.day ? { fileDay: file.day < now ? file.day : now } : {}) },
      importedAt: at,
    }),
    db.insert(taxDocuments).values({
      id: repo.newId(),
      kind: doc.kind,
      fy: doc.fy,
      asOf: doc.asOf,
      form: doc.form ?? null,
      filing: doc.filing ?? null,
      filedOn: doc.filedOn ?? null,
      regime: doc.regime ?? null,
      entries: doc.entries.map(stored),
      importBatchId: batchId,
      createdAt: at,
    }),
  ]);
  const batch = (await db.query.importBatches.findFirst({ where: eq(importBatches.id, batchId) }))!;
  return { batch, already: null, entries: doc.entries.length };
}

const docOf = (row: TaxDocumentRow, batch: ImportBatch): StoredTaxDoc => ({
  id: row.id,
  batchId: batch.id,
  source: batch.source,
  filename: batch.filename,
  sha256: batch.sha256,
  importedAt: batch.importedAt,
  kind: row.kind,
  fy: row.fy,
  asOf: row.asOf,
  ...(row.form !== null ? { form: row.form } : {}),
  ...(row.filing !== null ? { filing: row.filing } : {}),
  ...(row.filedOn !== null ? { filedOn: row.filedOn } : {}),
  ...(row.regime !== null ? { regime: row.regime } : {}),
  entries: row.entries.map(entryOf),
  // a document is kept only when its reader read all of it; its other notes were shown on the plan and are not kept
  warnings: [],
});

/** Every document on record, as it was read (amounts as `Decimal`), with its import: by year, kind, its own day, then import. */
export async function listTaxDocs(db: Db): Promise<StoredTaxDoc[]> {
  const rows = await db.select().from(taxDocuments);
  if (rows.length === 0) return [];
  const batches = new Map((await repo.listImportBatches(db)).map((b) => [b.id, b]));
  const out: StoredTaxDoc[] = [];
  for (const row of rows) {
    const batch = batches.get(row.importBatchId);
    if (batch) out.push(docOf(row, batch));
  }
  const kindAt = (k: TaxDocKind) => TAX_DOC_KINDS.indexOf(k);
  return out.sort((x, y) => x.fy - y.fy || kindAt(x.kind) - kindAt(y.kind) || later(x, y));
}

/** What is kept of a document, as one text: two readings of a file are the same when this is. */
const keptText = (d: Pick<TaxDoc, "kind" | "fy" | "asOf" | "form" | "filing" | "filedOn" | "regime">, entries: readonly StoredTaxDocEntry[]): string =>
  JSON.stringify([d.kind, d.fy, d.asOf ?? null, d.form ?? null, d.filing ?? null, d.filedOn ?? null, d.regime ?? null, entries]);

/**
 * A document already kept, brought up to what its reader makes of the same file today: a reader that has learned to read more
 * of a document (or to read a figure rightly) would otherwise never reach a file imported before, since the same file is never
 * imported twice. Written in place, as a statement's import is brought up to what its reader records today (recorded.ts):
 * the import stays, with its day. Whether anything changed; nothing is written when the reading is the same.
 */
export async function refreshTaxDoc(db: Db, importBatchId: string, doc: TaxDoc): Promise<boolean> {
  const rows = await db.select().from(taxDocuments).where(eq(taxDocuments.importBatchId, importBatchId));
  const row = rows[0];
  if (!row || rows.length !== 1) return false;
  const entries = doc.entries.map(stored);
  const was = keptText({ kind: row.kind, fy: row.fy, asOf: row.asOf, form: row.form ?? undefined, filing: row.filing ?? undefined, filedOn: row.filedOn ?? undefined, regime: row.regime ?? undefined }, row.entries);
  if (was === keptText(doc, entries)) return false;
  const batch = await db.query.importBatches.findFirst({ where: eq(importBatches.id, importBatchId) });
  if (!batch) return false;
  await db.batch([
    db.update(taxDocuments).set({ kind: doc.kind, fy: doc.fy, asOf: doc.asOf, form: doc.form ?? null, filing: doc.filing ?? null, filedOn: doc.filedOn ?? null, regime: doc.regime ?? null, entries }).where(eq(taxDocuments.id, row.id)),
    db.update(importBatches).set({ rowCount: entries.length, params: { ...batch.params, kind: doc.kind, fy: doc.fy, asOf: doc.asOf } }).where(eq(importBatches.id, importBatchId)),
  ]);
  return true;
}

/** The documents an import holds removed (the import itself is the caller's to remove); how many went. */
export async function deleteTaxDocsOfBatch(db: Db, importBatchId: string): Promise<number> {
  const rows = await db.select({ id: taxDocuments.id }).from(taxDocuments).where(eq(taxDocuments.importBatchId, importBatchId));
  if (rows.length > 0) await db.delete(taxDocuments).where(inArray(taxDocuments.id, rows.map((r) => r.id)));
  return rows.length;
}

// -- Which document stands ----------------------------------------------------------------------------------------------------

/** What `taxDocsInForce` reads of a document. */
export type DatedTaxDoc = Pick<TaxDoc, "kind" | "fy" | "asOf"> & { importedAt?: IsoTimestamp; id?: string };

/**
 * The order of two documents of one kind and year, the later last: by the day each gives for itself (one that prints none is
 * the earliest), then by when each was imported, then by id, so the order is total and never rests on the order they are given in.
 */
function later(x: DatedTaxDoc, y: DatedTaxDoc): number {
  const day = (x.asOf ?? "").localeCompare(y.asOf ?? "");
  if (day !== 0) return day;
  const imported = (x.importedAt ?? "").localeCompare(y.importedAt ?? "");
  if (imported !== 0) return imported;
  return (x.id ?? "").localeCompare(y.id ?? "");
}

/** The documents of one kind and one financial year: the one that stands, and the others still on record. */
export interface TaxDocsOfYear<T extends DatedTaxDoc> {
  kind: TaxDocKind;
  fy: number;
  /** The document that counts. */
  inForce: T;
  /** The others, kept for the record and never counted: the latest first. */
  earlier: T[];
}

/**
 * For each kind and financial year, the document that stands: the one with the latest day of its own (`asOf`). The department
 * makes the AIS and the TIS again as information arrives, so the latest generated counts and an older download stays on record;
 * a revised return replaces the original, which is still listed; the latest intimation is the one that holds. Two with the
 * same day (or none): the later import stands. Which document was imported first never matters otherwise. By year, then kind.
 */
export function taxDocsInForce<T extends DatedTaxDoc>(docs: readonly T[]): TaxDocsOfYear<T>[] {
  const groups = new Map<string, T[]>();
  for (const d of docs) {
    const key = `${d.fy}|${d.kind}`;
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  const out: TaxDocsOfYear<T>[] = [];
  for (const group of groups.values()) {
    const latestFirst = [...group].sort((x, y) => later(y, x));
    out.push({ kind: latestFirst[0]!.kind, fy: latestFirst[0]!.fy, inForce: latestFirst[0]!, earlier: latestFirst.slice(1) });
  }
  const kindAt = (k: TaxDocKind) => TAX_DOC_KINDS.indexOf(k);
  return out.sort((x, y) => x.fy - y.fy || kindAt(x.kind) - kindAt(y.kind));
}
