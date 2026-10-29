// reported_income: dividends / interest a broker's report says an instrument paid.
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { reportedIncome, type NewReportedIncomeRow, type ReportedIncomeRow } from "@/core/db/schema";
import type { TransactionType } from "@/core/model/enums";

export async function insertReportedIncome(db: Db, rows: NewReportedIncomeRow[]): Promise<void> {
  if (rows.length === 0) return;
  await db.insert(reportedIncome).values(rows);
}

export async function allReportedIncome(db: Db): Promise<ReportedIncomeRow[]> {
  return db.select().from(reportedIncome).orderBy(reportedIncome.date);
}

export async function listReportedIncome(db: Db, filter: { accountId?: string; importBatchId?: string; unmatched?: boolean } = {}): Promise<ReportedIncomeRow[]> {
  const conds = [];
  if (filter.accountId) conds.push(eq(reportedIncome.accountId, filter.accountId));
  if (filter.importBatchId) conds.push(eq(reportedIncome.importBatchId, filter.importBatchId));
  if (filter.unmatched) conds.push(isNull(reportedIncome.matchedTxnId));
  const q = db.select().from(reportedIncome);
  return (conds.length ? q.where(and(...conds)) : q).orderBy(reportedIncome.date);
}

export async function setReportedIncomeMatch(db: Db, id: string, match: { txnId: string; priorType: TransactionType } | null): Promise<void> {
  await db
    .update(reportedIncome)
    .set(match ? { matchedTxnId: match.txnId, matchedPriorType: match.priorType } : { matchedTxnId: null, matchedPriorType: null })
    .where(eq(reportedIncome.id, id));
}

export async function deleteReportedIncomeByBatch(db: Db, importBatchId: string): Promise<number> {
  const rows = await db.select({ id: reportedIncome.id }).from(reportedIncome).where(eq(reportedIncome.importBatchId, importBatchId));
  if (rows.length) await db.delete(reportedIncome).where(inArray(reportedIncome.id, rows.map((r) => r.id)));
  return rows.length;
}

export async function deleteReportedIncomeByAccount(db: Db, accountId: string): Promise<number> {
  const rows = await db.select({ id: reportedIncome.id }).from(reportedIncome).where(eq(reportedIncome.accountId, accountId));
  if (rows.length) await db.delete(reportedIncome).where(inArray(reportedIncome.id, rows.map((r) => r.id)));
  return rows.length;
}
