// CanonicalRow → DB insert shape, and the statement-balance checkpoint.

import type { NewTransaction } from "@/core/db/schema";
import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { CanonicalRow } from "./types";
import type { HashedRow } from "./hash";
import { t } from "@/strings";

export type InstrumentRef = NonNullable<CanonicalRow["instrumentRef"]>;

export interface ToTransactionsCtx {
  accountId: string;
  importBatchId: string;
  /** Resolve symbol/isin/name to an instruments.id; null leaves the row unlinked. */
  instrumentIdFor?: (ref: InstrumentRef) => string | null;
  /** ISO timestamp for createdAt. */
  now: string;
  makeId: () => string;
  /** The account's statements print the amount owed (a card): the basis of each row's printed balance. */
  liability?: boolean;
  /** A row as it is booked, and what is booked with it (accountSteps.ts); the row alone when left out. */
  booked?: (row: CanonicalRow, hash: string) => CanonicalRow[];
}

/** Where a row's printed balance is kept on the stored row (`raw`), with the balance before it. */
export const PRINTED_BALANCE = "printedBalance";

/**
 * A row's place in its day as its statement prints it: the balance before it (its printed balance less what it moves, on the
 * statement's basis: amount owed on a card) and the balance printed after it. Null for a row printing no balance. Two downloads
 * printing the same row print the same balance (it is part of the row's identity), so the place is the row's own.
 */
export function printedPlaceOf(row: CanonicalRow, liability: boolean): { before: string; after: string } | null {
  if (row.balance === undefined) return null;
  const moved = liability ? signedCash(row).neg() : signedCash(row);
  return { before: row.balance.minus(moved).toFixed(), after: row.balance.toFixed() };
}

export function toNewTransactions(rows: readonly HashedRow[], ctx: ToTransactionsCtx): NewTransaction[] {
  return rows.flatMap(({ row: rowIn, hash }) => {
    const booked = ctx.booked?.(rowIn, hash) ?? [rowIn];
    const row = booked[0]!;
    const place = printedPlaceOf(row, ctx.liability ?? false);
    const own = asStored(row, hash, ctx);
    // a statement column of that name keeps its cell: the place is then not recorded
    if (place && !(PRINTED_BALANCE in row.raw)) own.raw = { ...row.raw, [PRINTED_BALANCE]: place };
    const beside = booked.slice(1).map((r) => {
      const stored = { ...asStored(r, null, ctx), tradeAt: own.tradeAt ?? null };
      // never left out quietly: the import fails, and what it wrote is taken back
      if (r.instrumentRef && stored.instrumentId === null) throw new Error(t("imports.problem.besideUnknown", { holding: r.instrumentRef.symbol ?? r.instrumentRef.name ?? r.instrumentRef.isin ?? "?" }));
      return { ...stored, raw: { ...r.raw, bookedWith: own.id } };
    });
    return [own, ...beside];
  });
}

function asStored(row: CanonicalRow, hash: string | null, ctx: ToTransactionsCtx): NewTransaction {
  return {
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
    ...(row.fxRateToInr ? { fxRateToInr: row.fxRateToInr } : {}),
    narration: row.narration ?? null,
    importBatchId: ctx.importBatchId,
    sourceRowHash: hash,
    raw: row.raw,
    createdAt: ctx.now,
  };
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
  // rows the statement lists after its last printed balance (an account's closing debit is printed with none) move the
  // balance all the same: the closing balance is that balance and those rows, on the last of their days
  const at = rows.indexOf(chosen);
  const after = descending ? rows.slice(0, at) : rows.slice(at + 1);
  if (after.length > 0 && after.every((r) => r.balance === undefined && r.tradeDate >= maxDate)) {
    const liability = statementIsLiability(rows);
    const balance = after.reduce((sum, r) => sum.plus(liability ? signedCash(r).neg() : signedCash(r)), chosen.balance as Dec);
    return { date: after.reduce((d, r) => (r.tradeDate > d ? r.tradeDate : d), maxDate), balance };
  }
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
/** A card statement's running balance is the amount owed: it rises with spends and falls with payments. Rows typed CARD_* say so by themselves. */
export function statementIsLiability(rows: readonly CanonicalRow[], opts: { liability?: boolean } = {}): boolean {
  return opts.liability ?? rows.some((r) => r.type === "CARD_SPEND" || r.type === "CARD_PAYMENT");
}

/**
 * Balance the statement implies before its first row, on the statement's own basis: cash for an
 * asset account, amount owed for a liability. `liability` flips the direction every row
 * moves the balance; it is inferred from CARD_* rows when the caller does not say.
 */
export function openingBalanceFromRows(rows: readonly CanonicalRow[], opts: { liability?: boolean } = {}): { date: IsoDate; balance: Dec; firstRowDate: IsoDate; liability: boolean } | null {
  const withBalance = rows.filter((r): r is CanonicalRow & { balance: Dec } => r.balance !== undefined);
  if (withBalance.length === 0) return null;
  const liability = statementIsLiability(rows, opts);
  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  const descending = first.tradeDate > last.tradeDate;
  let minDate = withBalance[0]!.tradeDate;
  for (const r of withBalance) if (r.tradeDate < minDate) minDate = r.tradeDate;
  const sameDay = withBalance.filter((r) => r.tradeDate === minDate);
  // the statement's first line in reading order
  const earliest = descending ? sameDay[sameDay.length - 1]! : sameDay[0]!;
  const moved = liability ? signedCash(earliest).neg() : signedCash(earliest);
  const balance = earliest.balance.minus(moved);
  const d = new Date(`${minDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return { date: d.toISOString().slice(0, 10), balance, firstRowDate: minDate, liability };
}

/** Signed cash effect of a bank-style row, as the engine will book it. */
function signedCash(r: CanonicalRow): Dec {
  return CREDIT_TYPES.has(r.type) ? r.amount.minus(r.fees).minus(r.taxes) : r.amount.plus(r.fees).neg();
}

export interface BalanceBreak {
  rowIndex: number;
  tradeDate: IsoDate;
  narration: string;
  /** Running balance printed on the statement for this row. */
  statement: Dec;
  /** Balance the parsed rows add up to at this row. */
  computed: Dec;
  /** statement − computed: positive means the ledger is missing credits (or over-counting debits). */
  delta: Dec;
}

export interface BalanceContinuity {
  /** Rows that carried a statement balance and were checked. */
  checked: number;
  breaks: BalanceBreak[];
}

/**
 * Re-adds every row from the statement's implied opening balance and compares with the running
 * balance the statement prints on each row. A break means the parser missed a row, put an amount
 * in the wrong column, or mis-typed a credit as a debit; the delta says by how much. After a break
 * the running total re-syncs to the statement so each break is reported once.
 */
export function balanceContinuity(rows: readonly CanonicalRow[], opts: { liability?: boolean } = {}): BalanceContinuity {
  if (rows.length === 0) return { checked: 0, breaks: [] };
  const liability = statementIsLiability(rows, opts);
  const move = (r: CanonicalRow) => (liability ? signedCash(r).neg() : signedCash(r));
  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  const ordered = first.tradeDate > last.tradeDate ? [...rows].reverse() : [...rows];
  const firstPrinted = ordered.findIndex((r) => r.balance !== undefined);
  if (firstPrinted < 0) return { checked: 0, breaks: [] };
  // Every row moves the balance (cash, or amount owed on a card); only rows that print a balance are
  // compared (a statement may print one balance per day, or a cell may be blank). Start from the balance before the first row.
  let computed = ordered[firstPrinted]!.balance!;
  for (let i = 0; i <= firstPrinted; i++) computed = computed.minus(move(ordered[i]!));
  const breaks: BalanceBreak[] = [];
  let checked = 0;
  for (const r of ordered) {
    computed = computed.plus(move(r));
    if (r.balance === undefined) continue;
    checked++;
    const delta = r.balance.minus(computed);
    if (delta.abs().gt("0.005")) {
      breaks.push({ rowIndex: r.rowIndex, tradeDate: r.tradeDate, narration: r.narration ?? "", statement: r.balance, computed, delta });
      computed = r.balance;
    }
  }
  return { checked, breaks };
}
