// Which imports are statement files: a decision requires the files imported when it was made, and waits for them on a
// replay. Batches the app writes itself have no file behind them.
//
// A required file counts as back when its own SHA-256 is imported again, or when an imported file of the same source and
// account covers its period (a full-year report imported in place of the part-year one; a re-download, whose bytes differ,
// covering the dates the first one held), or when the import page saw it
// again but had nothing to commit from it (covered, or every row already on the ledger), or when the user stopped waiting for
// it (`decision.skipFile`).

import type { Db } from "@/core/db/drizzle";
import { eq, sql } from "drizzle-orm";
import { transactions, type ImportBatch } from "@/core/db/schema";
import { DERIVED_BATCH_SOURCES } from "@/core/importers/derived";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { accountRefOf, resolveAccount, type AccountRef } from "./refs";

export { DERIVED_BATCH_SOURCES };

export const isStatementBatch = (b: Pick<ImportBatch, "source">): boolean => !DERIVED_BATCH_SOURCES.has(b.source);

/** A statement file as a decision remembers it: its name, and what it was imported as (source, account, period). */
export interface StatementFile {
  filename: string;
  source?: string;
  account?: AccountRef;
  period?: { from: IsoDate; to: IsoDate };
}

/** The period a batch's file covers, when its parser read one. */
export function periodOfImport(params: Record<string, unknown>): { from: IsoDate; to: IsoDate } | null {
  return rangeIn(params.period);
}

function rangeIn(v: unknown): { from: IsoDate; to: IsoDate } | null {
  const p = v as { from?: unknown; to?: unknown } | undefined;
  return p && typeof p.from === "string" && typeof p.to === "string" ? { from: p.from, to: p.to } : null;
}

/**
 * What a batch's file covers: its printed period, else the first and last dates of its rows (kept at import; for an import
 * made before that, read from the rows it wrote). A tradebook prints no period: a re-download of it, a day or a year later,
 * covers at least the dates the first download held.
 */
export async function coverageOfImport(db: Db, b: Pick<ImportBatch, "id" | "params">): Promise<{ from: IsoDate; to: IsoDate } | null> {
  const printed = periodOfImport(b.params) ?? rangeIn(b.params.span);
  if (printed) return printed;
  const [r] = await db.select({ from: sql<string | null>`min(${transactions.tradeDate})`, to: sql<string | null>`max(${transactions.tradeDate})` }).from(transactions).where(eq(transactions.importBatchId, b.id));
  return r?.from && r.to ? { from: r.from, to: r.to } : null;
}

/** Every statement file imported now, with its batch, in SHA order. */
export async function importedStatementBatches(db: Db): Promise<Map<string, ImportBatch>> {
  const out = new Map<string, ImportBatch>();
  for (const b of await repo.listImportBatches(db)) if (isStatementBatch(b) && !out.has(b.sha256)) out.set(b.sha256, b);
  return new Map([...out].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
}

/** Every statement file imported now: its SHA-256 and name, in SHA order. */
export async function importedStatementFiles(db: Db): Promise<Map<string, string>> {
  return new Map([...(await importedStatementBatches(db))].map(([sha, b]) => [sha, b.filename]));
}

/** The statement files of these batches as a decision remembers them. */
export async function statementFilesOf(db: Db, batches: Iterable<ImportBatch>): Promise<Record<string, StatementFile>> {
  const out: Record<string, StatementFile> = {};
  for (const b of batches) {
    const f: StatementFile = { filename: b.filename, source: b.source };
    if (b.accountId && (await repo.getAccount(db, b.accountId))) f.account = await accountRefOf(db, b.accountId);
    const period = await coverageOfImport(db, b);
    if (period) f.period = period;
    out[b.sha256] = f;
  }
  return out;
}

const FILE_INFO = "decisions.fileInfo";
const RETURNED = "decisions.returned";

/** What is remembered of each required file beyond its name (source, account, period), by SHA-256. */
export async function rememberedFileInfo(db: Db): Promise<Record<string, Omit<StatementFile, "filename">>> {
  return (await repo.getSetting<Record<string, Omit<StatementFile, "filename">>>(db, FILE_INFO)) ?? {};
}

export async function rememberFileInfo(db: Db, files: Readonly<Record<string, StatementFile>>): Promise<void> {
  const known = await rememberedFileInfo(db);
  let changed = false;
  for (const [sha, f] of Object.entries(files)) {
    const { filename: _name, ...info } = f;
    if (Object.keys(info).length === 0 || JSON.stringify(known[sha]) === JSON.stringify(info)) continue;
    known[sha] = info;
    changed = true;
  }
  if (changed) await repo.setSetting(db, FILE_INFO, known);
  await repo.rememberDecisionFiles(db, Object.fromEntries(Object.entries(files).map(([sha, f]) => [sha, f.filename])));
}

/**
 * The import page read this file again but committed nothing from it (a larger report already covers it, or every row is on
 * the ledger): for the decisions waiting for it, it is back, while the imports holding what it would have written (`heldBy`)
 * are all still there. An entry an older version saved (a bare list) has no holders and stays back.
 */
export async function noteFileReturned(db: Db, sha256: string, heldBy: Iterable<string> = []): Promise<void> {
  const seen = await returnedFiles(db);
  const holders = [...new Set(heldBy)].sort();
  if (JSON.stringify(seen[sha256]) === JSON.stringify(holders)) return;
  await repo.setSetting(db, RETURNED, { ...seen, [sha256]: holders });
}

/** The files noted as back, each with the import batches holding its rows. */
async function returnedFiles(db: Db): Promise<Record<string, string[]>> {
  const v = await repo.getSetting<string[] | Record<string, string[]>>(db, RETURNED);
  if (Array.isArray(v)) return Object.fromEntries(v.map((sha) => [sha, []]));
  return v ?? {};
}

/** Which required files count as back now (see the head of this file). `waived` are the files the user stopped waiting for. */
export async function presentFiles(db: Db, waived: ReadonlySet<string>): Promise<(sha: string) => Promise<boolean>> {
  const all = await repo.listImportBatches(db);
  const batches = all.filter(isStatementBatch);
  const imported = new Set(batches.map((b) => b.sha256));
  // a file back because another import holds its rows is back only while that import is (deleted, its rows are gone too)
  const batchIds = new Set(all.map((b) => b.id));
  const returned = new Set(Object.entries(await returnedFiles(db)).filter(([, holders]) => holders.every((id) => batchIds.has(id))).map(([sha]) => sha));
  const info = await rememberedFileInfo(db);
  return async (sha) => {
    if (imported.has(sha) || returned.has(sha) || waived.has(sha)) return true;
    const f = info[sha];
    if (!f?.source || !f.account || !f.period) return false;
    const account = await resolveAccount(db, f.account);
    if ("missing" in account) return false;
    for (const b of batches) {
      if (b.source !== f.source || b.accountId !== account.found.id) continue;
      const p = await coverageOfImport(db, b);
      if (p !== null && p.from <= f.period.from && p.to >= f.period.to) return true;
    }
    return false;
  };
}
