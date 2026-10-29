// reported_lots: sold lots a broker's report describes.
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { reportedLots, type NewReportedLotRow, type ReportedLotRow } from "@/core/db/schema";

export async function insertReportedLots(db: Db, rows: NewReportedLotRow[]): Promise<void> {
  if (rows.length === 0) return;
  const CHUNK = 200;
  for (let i = 0; i < rows.length; i += CHUNK) await db.insert(reportedLots).values(rows.slice(i, i + CHUNK));
}

export async function listReportedLots(db: Db, filter: { accountId?: string; importBatchId?: string } = {}): Promise<ReportedLotRow[]> {
  const conds = [];
  if (filter.accountId) conds.push(eq(reportedLots.accountId, filter.accountId));
  if (filter.importBatchId) conds.push(eq(reportedLots.importBatchId, filter.importBatchId));
  const q = db.select().from(reportedLots);
  return (conds.length ? q.where(and(...conds)) : q).orderBy(reportedLots.entryDate);
}

export async function deleteReportedLotsByBatch(db: Db, importBatchId: string): Promise<number> {
  const rows = await db.select({ id: reportedLots.id }).from(reportedLots).where(eq(reportedLots.importBatchId, importBatchId));
  if (rows.length) await db.delete(reportedLots).where(inArray(reportedLots.id, rows.map((r) => r.id)));
  return rows.length;
}

export async function deleteReportedLotsByAccount(db: Db, accountId: string): Promise<number> {
  const rows = await db.select({ id: reportedLots.id }).from(reportedLots).where(eq(reportedLots.accountId, accountId));
  if (rows.length) await db.delete(reportedLots).where(inArray(reportedLots.id, rows.map((r) => r.id)));
  return rows.length;
}
