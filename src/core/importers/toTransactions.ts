// CanonicalRow → DB insert shape, and the statement-balance checkpoint.

import type { NewTransaction } from "@/core/db/schema";
import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { CanonicalRow } from "./types";
import type { HashedRow } from "./hash";

export type InstrumentRef = NonNullable<CanonicalRow["instrumentRef"]>;

export interface ToTransactionsCtx {
  accountId: string;
  importBatchId: string;
  /** Resolve symbol/isin/name to an instruments.id; null leaves the row unlinked. */
  instrumentIdFor?: (ref: InstrumentRef) => string | null;
  /** ISO timestamp for createdAt. */
  now: string;
  makeId: () => string;
}

export function toNewTransactions(rows: readonly HashedRow[], ctx: ToTransactionsCtx): NewTransaction[] {
  return rows.map(({ row, hash }) => ({
    id: ctx.makeId(),
    accountId: ctx.accountId,
    instrumentId: row.instrumentRef && ctx.instrumentIdFor ? ctx.instrumentIdFor(row.instrumentRef) : null,
    type: row.type,
    tradeDate: row.tradeDate,
    // Parsers written before `tradeAt` existed carry the timestamp in raw.
    tradeAt: row.tradeAt ?? (typeof row.raw.tradeAt === "string" && row.raw.tradeAt !== "" ? row.raw.tradeAt : null),
    groupId: row.groupId ?? (typeof row.raw.groupId === "string" && row.raw.groupId !== "" ? row.raw.groupId : null),
    quantity: row.quantity ?? null,
    price: row.price ?? null,
    amount: row.amount,
    fees: row.fees,
    taxes: row.taxes,
    currency: row.currency,
    narration: row.narration ?? null,
    importBatchId: ctx.importBatchId,
    sourceRowHash: hash,
    raw: row.raw,
    createdAt: ctx.now,
  }));
}

/**
 * The statement's running balance on its latest-dated row — the last occurrence of
 * that day in statement order. Statements listed newest-first are detected (first
 * dated row later than the last) and the first occurrence is taken instead.
 */
export function checkpointFromRows(rows: readonly CanonicalRow[]): { date: IsoDate; balance: Dec } | null {
  const withBalance = rows.filter((r): r is CanonicalRow & { balance: Dec } => r.balance !== undefined);
  if (withBalance.length === 0) return null;
  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  const descending = first.tradeDate > last.tradeDate;
  let maxDate = withBalance[0]!.tradeDate;
  for (const r of withBalance) if (r.tradeDate > maxDate) maxDate = r.tradeDate;
  const sameDay = withBalance.filter((r) => r.tradeDate === maxDate);
  const chosen = descending ? sameDay[0]! : sameDay[sameDay.length - 1]!;
  return { date: maxDate, balance: chosen.balance };
}

/** Types whose amount flows into the account's cash (statement credits). */
const CREDIT_TYPES: ReadonlySet<string> = new Set(["DEPOSIT", "DIVIDEND", "INTEREST", "COUPON", "CARD_PAYMENT", "SELL", "MATURITY", "REWARD"]);

/**
 * The balance the account held before the statement's first row, implied by that row's
 * running balance and its own amount (credit: balance − amount; debit: balance + amount).
 * Dated the day before the first row so an OPENING_BALANCE entry sorts ahead of it.
 * Null when no row carries a balance.
 */
export function openingBalanceFromRows(rows: readonly CanonicalRow[]): { date: IsoDate; balance: Dec; firstRowDate: IsoDate } | null {
  const withBalance = rows.filter((r): r is CanonicalRow & { balance: Dec } => r.balance !== undefined);
  if (withBalance.length === 0) return null;
  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  const descending = first.tradeDate > last.tradeDate;
  let minDate = withBalance[0]!.tradeDate;
  for (const r of withBalance) if (r.tradeDate < minDate) minDate = r.tradeDate;
  const sameDay = withBalance.filter((r) => r.tradeDate === minDate);
  // the statement's first line in reading order
  const earliest = descending ? sameDay[sameDay.length - 1]! : sameDay[0]!;
  const signed = CREDIT_TYPES.has(earliest.type) ? earliest.amount.minus(earliest.fees).minus(earliest.taxes) : earliest.amount.plus(earliest.fees).neg();
  const balance = earliest.balance.minus(signed);
  const d = new Date(`${minDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return { date: d.toISOString().slice(0, 10), balance, firstRowDate: minDate };
}
