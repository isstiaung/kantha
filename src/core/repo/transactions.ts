import { and, asc, count, desc, eq, gte, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { once } from "@/core/db/once";
import { checkpoints, transactions, transferLinks, type Transaction, type NewTransaction, type TransferLink } from "@/core/db/schema";
import type { TransactionType } from "@/core/model/enums";
import { nowIso, type IsoDate } from "@/core/model/dates";
import { newId } from "./ids";

export type TransactionInput = Omit<NewTransaction, "id" | "createdAt">;

export interface TransactionFilter {
  accountId?: string;
  instrumentId?: string;
  type?: TransactionType;
  from?: IsoDate;
  to?: IsoDate;
  /** Text of the narration or the notes, or an amount (`amountSearched`). */
  search?: string;
  importBatchId?: string;
  /** Only the rows these imports brought (the files of one pick); an empty list matches none. */
  importBatchIds?: readonly string[];
  /** Only these rows (a click-through from a total to the rows it adds up); an empty list matches none. */
  ids?: readonly string[];
}

/**
 * The amount a search names, as a plain decimal: "285000", "2,85,000", "₹2,85,000.50" and "-285000" are amounts, with or without
 * the sign and the grouping (in lakhs or in thousands). `whole` when no paise were typed. Null for any other text: digits with a
 * space inside or with leading zeros are a reference (a cheque number), not an amount.
 */
export function amountSearched(text: string): { amount: string; whole: boolean } | null {
  const typed = text.trim().replace(/^₹\s*/, "").replace(/^[+\-−]\s*/, "").replace(/^₹\s*/, "");
  const m = /^(0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{2,3})*,\d{3})(?:\.(\d{0,2}))?$/.exec(typed);
  if (!m) return null;
  const rupees = m[1]!.replace(/,/g, "");
  const paise = m[2] ?? "";
  return { amount: paise === "" ? rupees : `${rupees}.${paise}`, whole: paise === "" };
}

/** Above this many, a list of ids goes to SQLite as one text: each id as a variable of its own would pass its limit of 32,766 variables. */
const IDS_AS_ONE_TEXT_ABOVE = 30_000;

function whereFor(f: TransactionFilter): SQL | undefined {
  const conds: SQL[] = [];
  if (f.ids) {
    if (f.ids.length === 0) conds.push(sql`0`);
    else if (f.ids.length > IDS_AS_ONE_TEXT_ABOVE) conds.push(sql`${transactions.id} IN (SELECT value FROM json_each(${JSON.stringify(f.ids)}))`);
    else conds.push(inArray(transactions.id, [...f.ids]));
  }
  if (f.accountId) conds.push(eq(transactions.accountId, f.accountId));
  if (f.instrumentId) conds.push(eq(transactions.instrumentId, f.instrumentId));
  if (f.type) conds.push(eq(transactions.type, f.type));
  if (f.from) conds.push(gte(transactions.tradeDate, f.from));
  if (f.to) conds.push(lte(transactions.tradeDate, f.to));
  if (f.importBatchId) conds.push(eq(transactions.importBatchId, f.importBatchId));
  if (f.importBatchIds) conds.push(f.importBatchIds.length ? inArray(transactions.importBatchId, [...f.importBatchIds]) : sql`0`);
  if (f.search) {
    // The user's text is literal: escape LIKE's own wildcards.
    const q = `%${f.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const found: SQL[] = [sql`${transactions.narration} LIKE ${q} ESCAPE '\\'`, sql`${transactions.notes} LIKE ${q} ESCAPE '\\'`];
    // An amount is found by its size as the page shows it (to the paisa), whichever way the money moved. The column is exact
    // decimal text: it is read as a number only to compare, as the sort does, and both sides are read by SQLite itself. Without
    // paise typed, any paise are found.
    const amount = amountSearched(f.search);
    const size = sql`ROUND(ABS(CAST(${transactions.amount} AS REAL)), 2)`;
    if (amount) found.push(amount.whole ? sql`(${size} >= CAST(${amount.amount} AS REAL) AND ${size} < CAST(${amount.amount} AS REAL) + 1)` : sql`${size} = CAST(${amount.amount} AS REAL)`);
    conds.push(or(...found)!);
  }
  return conds.length ? and(...conds) : undefined;
}

/** Of these imports, those that have rows of their own: a file can be recorded without bringing any (all of it was in already). */
export async function importsWithRows(db: Db, batchIds: readonly string[]): Promise<string[]> {
  if (batchIds.length === 0) return [];
  const rows = await db.selectDistinct({ id: transactions.importBatchId }).from(transactions).where(inArray(transactions.importBatchId, [...batchIds]));
  const have = new Set(rows.map((r) => r.id));
  return batchIds.filter((id) => have.has(id));
}

export type TransactionSortKey = "tradeDate" | "amount" | "type" | "accountId" | "createdAt";
export interface TransactionSort {
  by: TransactionSortKey;
  dir: "asc" | "desc";
}

export async function listTransactions(
  db: Db,
  filter: TransactionFilter = {},
  page: { limit: number; offset: number; sort?: TransactionSort } = { limit: 200, offset: 0 },
): Promise<{ rows: Transaction[]; total: number }> {
  const where = whereFor(filter);
  const sort = page.sort ?? { by: "tradeDate", dir: "desc" };
  const col = transactions[sort.by];
  // Amount is stored as TEXT (Decimal); CAST keeps the ordering numeric. Ties fall back to date, then insertion.
  const primary = sort.by === "amount" ? sql`CAST(${col} AS REAL)` : col;
  const order = sort.dir === "asc" ? asc : desc;
  const rows = await db
    .select()
    .from(transactions)
    .where(where)
    .orderBy(order(primary), order(transactions.tradeDate), order(transactions.createdAt))
    .limit(page.limit)
    .offset(page.offset);
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(transactions).where(where);
  return { rows, total: n };
}

/** Everything, oldest first — what the engine wants. */
export async function allTransactions(db: Db): Promise<Transaction[]> {
  return once(db, "allTransactions", async () => db.select().from(transactions).orderBy(asc(transactions.tradeDate), asc(transactions.createdAt)));
}

/**
 * The last day the imported files reach: the latest imported row or statement checkpoint, across accounts; null before any
 * import. What the app does by itself after an import reads this day, not the clock, so a rebuild on another day does the same.
 */
export async function importedDataDay(db: Db): Promise<IsoDate | null> {
  const [r] = await db.select({ d: sql<string | null>`max(${transactions.tradeDate})` }).from(transactions).where(sql`${transactions.importBatchId} is not null`);
  const [c] = await db.select({ d: sql<string | null>`max(${checkpoints.date})` }).from(checkpoints).where(sql`${checkpoints.importBatchId} is not null`);
  const days = [r?.d, c?.d].filter((d): d is string => typeof d === "string" && d !== "");
  return days.length > 0 ? days.sort().at(-1)! : null;
}

export async function getTransaction(db: Db, id: string): Promise<Transaction | undefined> {
  return db.query.transactions.findFirst({ where: eq(transactions.id, id) });
}

export async function createTransaction(db: Db, input: TransactionInput): Promise<Transaction> {
  const row: NewTransaction = { ...input, id: newId(), createdAt: nowIso() };
  await db.insert(transactions).values(row);
  return (await getTransaction(db, row.id))!;
}

export async function insertTransactions(db: Db, rows: NewTransaction[]): Promise<void> {
  // SQLite's variable limit is generous (32k) but keep chunks modest for the IPC bridge.
  const CHUNK = 200;
  for (let i = 0; i < rows.length; i += CHUNK) {
    await db.insert(transactions).values(rows.slice(i, i + CHUNK));
  }
}

export async function updateTransaction(db: Db, id: string, patch: Partial<TransactionInput>): Promise<Transaction> {
  // nothing changed (an edit saved as it was): nothing to write
  if (Object.values(patch).some((v) => v !== undefined)) await db.update(transactions).set(patch).where(eq(transactions.id, id));
  return (await getTransaction(db, id))!;
}

export async function deleteTransaction(db: Db, id: string): Promise<void> {
  await db.delete(transactions).where(eq(transactions.id, id));
}

/**
 * Transfer links touching any of these transactions (they reference them, so they go first).
 * Both legs of each link lose `flowClass = "internal"`, as unlinkTransfer leaves them: the leg in
 * the other account survives and must count as ordinary money flow again.
 */
export async function deleteTransferLinksForTransactions(db: Db, txnIds: readonly string[]): Promise<number> {
  if (txnIds.length === 0) return 0;
  const touching = or(inArray(transferLinks.outTxnId, [...txnIds]), inArray(transferLinks.inTxnId, [...txnIds]));
  const links = await db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks).where(touching);
  if (links.length === 0) return 0;
  const legs = [...new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]))];
  await db
    .update(transactions)
    .set({ flowClass: null })
    .where(and(inArray(transactions.id, legs), eq(transactions.flowClass, "internal")));
  await db.delete(transferLinks).where(touching);
  return links.length;
}

/** Transfer links touching any of these transactions, as stored (a failed commit puts back what it took). */
export async function listTransferLinksForTransactions(db: Db, txnIds: readonly string[]): Promise<TransferLink[]> {
  if (txnIds.length === 0) return [];
  return db.select().from(transferLinks).where(or(inArray(transferLinks.outTxnId, [...txnIds]), inArray(transferLinks.inTxnId, [...txnIds])));
}

/** A transaction that is one side of a transfer, and the transaction on the other side of it. */
export interface OtherSide {
  txnId: string;
  otherTxnId: string;
  /** The account the other side is in. */
  otherAccountId: string;
  /** Whether the money went to the other side or came from it. */
  way: "to" | "from";
}

/** The other side of each of these transactions that is one side of a transfer; one linked more than once is given once a link. */
export async function otherSidesOf(db: Db, txnIds: readonly string[]): Promise<OtherSide[]> {
  const CHUNK = 400;
  const links: TransferLink[] = [];
  for (let i = 0; i < txnIds.length; i += CHUNK) links.push(...(await listTransferLinksForTransactions(db, txnIds.slice(i, i + CHUNK))));
  const mine = new Set(txnIds);
  const sides = [...new Map(links.map((l) => [l.id, l])).values()].flatMap((l) => [
    ...(mine.has(l.outTxnId) ? [{ txnId: l.outTxnId, otherTxnId: l.inTxnId, way: "to" as const }] : []),
    ...(mine.has(l.inTxnId) ? [{ txnId: l.inTxnId, otherTxnId: l.outTxnId, way: "from" as const }] : []),
  ]);
  const others = [...new Set(sides.map((s) => s.otherTxnId))];
  const accountOf = new Map<string, string>();
  for (let i = 0; i < others.length; i += CHUNK) {
    const rows = await db.select({ id: transactions.id, accountId: transactions.accountId }).from(transactions).where(inArray(transactions.id, others.slice(i, i + CHUNK)));
    for (const r of rows) accountOf.set(r.id, r.accountId);
  }
  return sides.flatMap((s) => (accountOf.has(s.otherTxnId) ? [{ ...s, otherAccountId: accountOf.get(s.otherTxnId)! }] : []));
}

/** Put stored links back as they were; both legs count as internal again. */
export async function restoreTransferLinks(db: Db, links: readonly TransferLink[]): Promise<void> {
  if (links.length === 0) return;
  await db.insert(transferLinks).values([...links]);
  await db.update(transactions).set({ flowClass: "internal" }).where(inArray(transactions.id, links.flatMap((l) => [l.outTxnId, l.inTxnId])));
}

/** Every row of an account (after its transfer links are gone). */
export async function deleteTransactionsByAccount(db: Db, accountId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(transactions).where(eq(transactions.accountId, accountId));
  await db.delete(transactions).where(eq(transactions.accountId, accountId));
  return row?.n ?? 0;
}

export async function deleteTransactionsByBatch(db: Db, importBatchId: string): Promise<number> {
  // The proxy driver does not surface `changes`; count first.
  const [row] = await db.select({ n: count() }).from(transactions).where(eq(transactions.importBatchId, importBatchId));
  await db.delete(transactions).where(eq(transactions.importBatchId, importBatchId));
  return row?.n ?? 0;
}

/** Which of these source hashes already exist (for import dedupe). */
export async function existingHashes(db: Db, hashes: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const CHUNK = 500;
  for (let i = 0; i < hashes.length; i += CHUNK) {
    const rows = await db
      .select({ h: transactions.sourceRowHash })
      .from(transactions)
      .where(inArray(transactions.sourceRowHash, hashes.slice(i, i + CHUNK)));
    for (const r of rows) if (r.h) found.add(r.h);
  }
  return found;
}

/** The import batches holding rows with these source hashes (rows the app wrote outside a batch are left out). */
export async function batchesHoldingHashes(db: Db, hashes: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const CHUNK = 500;
  for (let i = 0; i < hashes.length; i += CHUNK) {
    const rows = await db.select({ b: transactions.importBatchId }).from(transactions).where(inArray(transactions.sourceRowHash, hashes.slice(i, i + CHUNK)));
    for (const r of rows) if (r.b) found.add(r.b);
  }
  return found;
}
