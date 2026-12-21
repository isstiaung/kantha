// Opening-balance plugs.
//
// A bank statement implies a balance before its first row. Every import of one records it with
// the import (`import_batches.params.opening`: the day before the first row, the balance, the
// first row's day), whatever the ledger already holds: that is the statement's start. Whenever
// the ledger the day before a start does not reach its balance, the difference is an
// OPENING_BALANCE cash row on that day, tagged with the balance it reproduces
// (`raw.impliedBalance`), the statement's first row date (`raw.firstRowDate`) and the start it
// plugs (`raw.statementStart`). The plugs are re-derived from the starts whenever rows dated
// on/before them come or go: written where a difference appears, sized again, removed where the
// ledger reaches the balance by itself. One rule, so the same statements give the same ledger in
// any order and any grouping: statements arrive newest-first in practice (a
// portal's 3-year window now, e-mailed monthly statements or a branch printout later).
//
// Plugs from before starts were recorded (one per account, written only when nothing preceded the statement,
// and kept at zero once the statements joined up) carry no start: they are re-derived as before.

import type { Db } from "@/core/db/drizzle";
import type { Account, Transaction } from "@/core/db/schema";
import { buildPositionBook } from "@/core/engine/positions";
import type { IsoDate } from "@/core/model/dates";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { LIABILITY_ACCOUNT_TYPES } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { ledgerBalance, plugToReach } from "@/core/reconcile/balance";
import type { CanonicalRow } from "./types";

export interface ImpliedOpening {
  /** Day before the first row: the plug's trade date. */
  date: IsoDate;
  /** Balance the statement shows before its first row, on its own basis (amount owed on a card). */
  balance: Dec;
  firstRowDate: IsoDate;
  /** The statement is a liability's: the plug is the negated figure on the cash ledger. */
  liability?: boolean;
}

export function openingNarration(o: { firstRowDate: IsoDate | null }): string {
  return o.firstRowDate ? `Opening balance before statement starting ${o.firstRowDate}` : "Opening balance";
}

/** The canonical row that plugs the gap before a statement's first row. */
export function openingRow(o: ImpliedOpening, currency: string): CanonicalRow {
  return {
    tradeDate: o.date,
    type: "OPENING_BALANCE",
    // the ledger carries a card as negative cash; the plug carries the statement's figure in raw.impliedBalance
    amount: o.liability ? o.balance.neg() : o.balance,
    fees: ZERO,
    taxes: ZERO,
    currency,
    narration: openingNarration(o),
    rowIndex: -1,
    raw: { impliedBalance: o.balance.toFixed(), firstRowDate: o.firstRowDate },
  };
}

/** Where an import records the balance its statement implies before its first row. */
export const OPENING_PARAM = "opening";

/** A statement's start as its import records it. */
export interface StatementStart {
  /** The day before the statement's first row: the plug's day. */
  date: IsoDate;
  /** The balance the statement implies before its first row, on its own basis (amount owed on a card). */
  balance: Dec;
  firstRowDate: IsoDate;
  currency: string;
}

/** The batch params that record a statement's start. */
export function openingParam(o: ImpliedOpening, currency: string): Record<string, unknown> {
  return { [OPENING_PARAM]: { date: o.date, balance: o.balance.toFixed(), firstRowDate: o.firstRowDate, currency, ...(o.liability ? { liability: true } : {}) } };
}

/** The start an import recorded, or null (an import of a file with no running balance, or one made before starts were recorded). */
export function statementStartOf(params: Record<string, unknown>): StatementStart | null {
  const o = params[OPENING_PARAM] as { date?: unknown; balance?: unknown; firstRowDate?: unknown; currency?: unknown } | undefined;
  if (!o || typeof o !== "object" || typeof o.date !== "string" || typeof o.balance !== "string" || typeof o.firstRowDate !== "string" || typeof o.currency !== "string") return null;
  return { date: o.date, balance: D(o.balance), firstRowDate: o.firstRowDate, currency: o.currency };
}

/** Two imports of statements starting on one day at one balance are one start: one plug. */
const startKey = (s: Pick<StatementStart, "date" | "balance" | "currency">): string => `${s.date}|${s.currency}|${s.balance.toFixed()}`;

export interface OpeningPlug {
  id: string;
  date: IsoDate;
  currency: string;
  /** What the row currently adds to cash. */
  amount: Dec;
  /** Balance the statement showed before its first row; equals `amount` for plugs recorded before anything preceded them. */
  impliedBalance: Dec;
  firstRowDate: IsoDate | null;
}

function asPlug(t: Transaction): OpeningPlug {
  const raw = (t.raw ?? {}) as Record<string, unknown>;
  const implied = typeof raw.impliedBalance === "string" && raw.impliedBalance !== "" ? D(raw.impliedBalance) : t.amount;
  const first = typeof raw.firstRowDate === "string" && raw.firstRowDate !== "" ? raw.firstRowDate : null;
  return { id: t.id, date: t.tradeDate, currency: t.currency, amount: t.amount, impliedBalance: implied, firstRowDate: first };
}

function isCashPlug(t: Transaction): boolean {
  return t.type === "OPENING_BALANCE" && t.instrumentId === null;
}

/** Cash plugs on the account dated on/after `from`: the ones rows from `from` onwards would precede. Oldest first. */
export async function openingPlugsFrom(db: Db, accountId: string, from: IsoDate): Promise<OpeningPlug[]> {
  const { rows } = await repo.listTransactions(db, { accountId, type: "OPENING_BALANCE", from }, { limit: 10_000, offset: 0, sort: { by: "tradeDate", dir: "asc" } });
  return rows.filter(isCashPlug).map(asPlug);
}

export interface PlugChange {
  date: IsoDate;
  currency: string;
  impliedBalance: Dec;
  /** Ledger cash just before the plug, from everything else on the account. */
  ledger: Dec;
  before: Dec;
  /** Zero when the statements join up: a statement's plug is then removed (a plug that carries no start stays at zero). */
  after: Dec;
}

/** What the account reads on `date` without the row `excludeId`, by the one rule balance checkpoints use (cash, owed on cards). */
function ledgerOn(txns: readonly Transaction[], account: Pick<Account, "id" | "type">, currency: string, date: IsoDate, excludeId: string): Dec {
  return ledgerBalance(buildPositionBook(txns.filter((t) => t.id !== excludeId), date), account, currency);
}

/** A row the rule below wrote for a statement's start, as written (not changed by hand since: a changed one is the user's). */
function startOfRow(t: Transaction): string | null {
  const key = (t.raw as Record<string, unknown> | null)?.statementStart;
  return typeof key === "string" ? key : null;
}

type PlugItem = { kind: "plug"; row: Transaction } | { kind: "start"; key: string; start: StatementStart; owner: string; row: Transaction | null };

/**
 * Re-derive every cash plug on the account dated on/after `from`, oldest first, so that the ledger just before each plug plus
 * the plug equals the balance its statement showed. The statements' starts recorded with the imports are plugged where
 * the ledger does not reach them and nowhere else: a plug is written where a difference appears and removed where it is gone.
 * Plugs written otherwise (an adjustment to a printed balance; a closing write-off; a plug of an earlier version; one the
 * user set) are sized again and kept. Of plugs on one day, those are sized first and the statements' starts after them, by
 * their balance: each over what precedes it, so the result does not depend on the order the rows were written in.
 * Returns what changed; untouched plugs are not listed.
 */
export async function rederiveOpeningPlugs(db: Db, accountId: string, from: IsoDate): Promise<PlugChange[]> {
  const account = (await repo.listAccounts(db)).find((a) => a.id === accountId);
  if (!account) throw new Error("Account not found");
  // the starts on/after `from`, one per day and balance: the earliest import holding it writes its plug
  const starts = new Map<string, { start: StatementStart; owner: string }>();
  const batches = (await repo.listImportBatches(db)).filter((b) => b.accountId === accountId).sort((a, b) => (a.importedAt < b.importedAt ? -1 : a.importedAt > b.importedAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const b of batches) {
    const s = statementStartOf(b.params);
    if (!s || s.date < from) continue;
    const key = startKey({ ...s, currency: s.currency || account.currency });
    if (!starts.has(key)) starts.set(key, { start: { ...s, currency: s.currency || account.currency }, owner: b.id });
  }
  let txns = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0, sort: { by: "tradeDate", dir: "asc" } })).rows;
  const plugRows = txns.filter((t) => isCashPlug(t) && t.tradeDate >= from);
  if (plugRows.length === 0 && starts.size === 0) return [];
  const changes: PlugChange[] = [];

  // a start's row as written goes with its start; one the user changed (its day or the balance it reaches) is theirs:
  // sized again like any other plug, and its start is not plugged a second time
  const items: PlugItem[] = [];
  const held = new Map<string, Transaction>();
  for (const t of plugRows) {
    const key = startOfRow(t);
    const s = key !== null ? starts.get(key) : undefined;
    if (key !== null && s && !held.has(key) && t.tradeDate === s.start.date && asPlug(t).impliedBalance.eq(s.start.balance)) held.set(key, t);
    else if (key !== null && s && held.has(key)) {
      // the same start plugged twice (never written so; a guard): the second row goes
      await repo.deleteTransaction(db, t.id);
      txns = txns.filter((x) => x.id !== t.id);
      changes.push({ date: t.tradeDate, currency: t.currency, impliedBalance: s.start.balance, ledger: ZERO, before: t.amount, after: ZERO });
    } else {
      items.push({ kind: "plug", row: t });
      if (key !== null && s) starts.delete(key);
    }
  }
  for (const [key, s] of starts) items.push({ kind: "start", key, start: s.start, owner: s.owner, row: held.get(key) ?? null });
  const dayOf = (x: PlugItem) => (x.kind === "plug" ? x.row.tradeDate : x.start.date);
  // by day; on one day the other plugs (in the order the ledger lists them) before the starts, the starts by balance
  const order = new Map(items.map((x, i) => [x, i]));
  items.sort((x, y) => {
    const d = dayOf(x).localeCompare(dayOf(y));
    if (d !== 0) return d;
    if (x.kind !== y.kind) return x.kind === "plug" ? -1 : 1;
    if (x.kind === "start" && y.kind === "start") return x.start.balance.cmp(y.start.balance) || x.key.localeCompare(y.key);
    return order.get(x)! - order.get(y)!;
  });

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const date = dayOf(item);
    // the plugs of the starts sized after this one on its day are not counted under it
    const later = new Set(items.slice(i + 1).filter((x): x is PlugItem & { kind: "start" } => x.kind === "start" && x.row !== null && x.start.date === date).map((x) => x.row!.id));
    const view = later.size > 0 ? txns.filter((t) => !later.has(t.id)) : txns;
    if (item.kind === "plug") {
      const plug = asPlug(item.row);
      const ledger = ledgerOn(view, account, plug.currency, plug.date, plug.id);
      const after = plugToReach(account, plug.impliedBalance, ledger);
      if (after.eq(plug.amount)) continue;
      const kind = (item.row.raw as Record<string, unknown> | null)?.adjustment;
      // an adjustment keeps saying what it is; an opening plug says what it covers now
      const narration =
        kind === "statement_gap" || kind === "closed"
          ? item.row.narration
          : after.isZero()
            ? `${openingNarration(plug)} (the earlier statements reach exactly this balance: nothing to add)`
            : `${openingNarration(plug)} (statement shows ${plug.impliedBalance.toFixed(2)}, earlier rows reach ${ledger.toFixed(2)})`;
      const updated = await repo.updateTransaction(db, plug.id, { amount: after, ...(narration !== null ? { narration } : {}) });
      txns = txns.map((t) => (t.id === plug.id ? updated : t));
      changes.push({ date: plug.date, currency: plug.currency, impliedBalance: plug.impliedBalance, ledger, before: plug.amount, after });
      continue;
    }
    const { start } = item;
    const ledger = ledgerOn(view, account, start.currency, start.date, item.row?.id ?? "");
    const after = plugToReach(account, start.balance, ledger);
    const before = item.row?.amount ?? ZERO;
    if (after.eq(before) && (item.row !== null || after.isZero())) continue;
    const base = { date: start.date, currency: start.currency, impliedBalance: start.balance, ledger, before };
    if (after.isZero()) {
      // the ledger reaches the statement's balance by itself: nothing to plug
      await repo.deleteTransaction(db, item.row!.id);
      txns = txns.filter((t) => t.id !== item.row!.id);
      changes.push({ ...base, after });
      continue;
    }
    const narration = ledger.isZero() ? openingNarration(start) : `${openingNarration(start)} (statement shows ${start.balance.toFixed(2)}, earlier rows reach ${ledger.toFixed(2)})`;
    if (item.row) {
      const updated = await repo.updateTransaction(db, item.row.id, { amount: after, narration });
      txns = txns.map((t) => (t.id === updated.id ? updated : t));
    } else {
      const created = await repo.createTransaction(db, {
        accountId,
        instrumentId: null,
        type: "OPENING_BALANCE",
        tradeDate: start.date,
        quantity: null,
        price: null,
        amount: after,
        fees: ZERO,
        taxes: ZERO,
        currency: start.currency,
        narration,
        notes: null,
        importBatchId: item.owner,
        raw: { impliedBalance: start.balance.toFixed(), firstRowDate: start.firstRowDate, statementStart: item.key },
      });
      txns = [...txns, created].sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : 0));
    }
    changes.push({ ...base, after });
  }
  return changes;
}

/**
 * A row added or removed on the account outside an import (a created other side, its removal, a row by hand): every statement
 * adjustment and opening plug from its date is sized again, and a closed account's write-off is taken again for its day, which
 * may now fall after the row.
 */
export async function resizeAdjustments(db: Db, accountId: string, from: IsoDate): Promise<void> {
  await rederiveOpeningPlugs(db, accountId, from);
  const account = await repo.getAccount(db, accountId);
  if (account?.status === "closed" && account.closedAt) {
    await removeCloseWriteOff(db, accountId);
    await writeOffOnClose(db, accountId, account.closedAt);
  }
}

/**
 * A cash plug whose amount the user set by hand (entered, or edited): what it implies is rewritten from that amount and the
 * ledger before it, so a later re-derivation keeps the user's figure instead of sizing it back.
 */
export async function pinPlug(db: Db, id: string): Promise<void> {
  const t = await repo.getTransaction(db, id);
  if (!t || !isCashPlug(t)) return;
  const account = await repo.getAccount(db, t.accountId);
  if (!account) return;
  const txns = (await repo.listTransactions(db, { accountId: t.accountId }, { limit: 1_000_000, offset: 0 })).rows;
  const ledger = ledgerOn(txns, account, t.currency, t.tradeDate, t.id);
  // the inverse of plugToReach: a card's plug is counted as amount owed
  const implied = LIABILITY_ACCOUNT_TYPES.has(account.type) ? ledger.minus(t.amount) : ledger.plus(t.amount);
  await repo.updateTransaction(db, t.id, { raw: { ...((t.raw as Record<string, unknown> | null) ?? {}), impliedBalance: implied.toFixed() } });
}

export interface StatementAdjustment {
  date: IsoDate;
  currency: string;
  statement: Dec;
  ledger: Dec;
  amount: Dec;
}

/**
 * Accept the bank's figure wherever the ledger cannot reach it: at every balance checkpoint of the account, in date order,
 * where the ledger through that day differs from the statement, a cash plug for the difference is written on that day, tagged
 * like an opening plug (`raw.impliedBalance`) so a row that fills the difference later re-derives it to zero. Checkpoints the
 * ledger already matches get nothing. With every statement's start plugged what is left is a difference inside a
 * statement; it runs after every import of a statement with running balances, and adjustments the ledger no longer needs are
 * removed, so the account's adjustments do not depend on the order or grouping of its imports. Idempotent: a day that has
 * another plug keeps it and is re-derived instead.
 */
export async function adjustToStatementCheckpoints(db: Db, accountId: string): Promise<StatementAdjustment[]> {
  const account = (await repo.listAccounts(db)).find((a) => a.id === accountId);
  if (!account) throw new Error("Account not found");
  const checkpoints = (await repo.allCheckpoints(db))
    .filter((c) => c.accountId === accountId && c.kind === "balance" && c.value !== null && c.instrumentId === null)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (checkpoints.length === 0) return [];
  const out: StatementAdjustment[] = [];
  let txns = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0, sort: { by: "tradeDate", dir: "asc" } })).rows;
  // a statement's opening plug on the same day is sized after the day's other plugs (rederiveOpeningPlugs): it neither stands in
  // for an adjustment nor counts under one, so the result does not depend on which statement came first
  const plugOn = new Set(txns.filter((t) => isCashPlug(t) && startOfRow(t) === null).map((t) => t.tradeDate));
  for (const cp of checkpoints) {
    if (plugOn.has(cp.date)) continue;
    // the same rule Reconcile reads the account by: a card reads as amount owed
    const ledger = ledgerOn(txns.filter((t) => !(t.tradeDate === cp.date && startOfRow(t) !== null)), account, cp.currency, cp.date, "");
    const amount = plugToReach(account, cp.value!, ledger);
    if (amount.abs().lte("0.005")) continue;
    const created = await repo.createTransaction(db, {
      accountId,
      instrumentId: null,
      type: "OPENING_BALANCE",
      tradeDate: cp.date,
      quantity: null,
      price: null,
      amount,
      fees: ZERO,
      taxes: ZERO,
      currency: cp.currency,
      narration: `Balance adjustment to the statement of ${cp.date} (statement shows ${cp.value!.toFixed(2)}, the ledger reaches ${ledger.toFixed(2)}: the statement's rows do not add up to it)`,
      notes: null,
      importBatchId: cp.importBatchId ?? null,
      raw: { impliedBalance: cp.value!.toFixed(), firstRowDate: cp.date, adjustment: "statement_gap" },
    });
    txns = [...txns, created].sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : 0));
    plugOn.add(cp.date);
    out.push({ date: cp.date, currency: cp.currency, statement: cp.value!, ledger, amount });
  }
  // earlier plugs may shift what later ones have to cover
  await rederiveOpeningPlugs(db, accountId, checkpoints[0]!.date);
  // an adjustment the ledger now reaches without (the row it stood for is in, or another adjustment written above covers it) goes:
  // the account's adjustments are those its balances need now, whatever the order the files came in
  const zero = (await repo.listTransactions(db, { accountId, type: "OPENING_BALANCE" }, { limit: 1_000_000, offset: 0 })).rows.filter((t) => isCashPlug(t) && (t.raw as Record<string, unknown> | null)?.adjustment === "statement_gap" && t.amount.isZero());
  for (const t of zero) await repo.deleteTransaction(db, t.id);
  const gone = new Set(zero.map((t) => t.tradeDate));
  return out.filter((a) => !gone.has(a.date));
}

/** Whether the account holds an import of a statement with running balances: one whose start is recorded. */
export async function hasStatementStarts(db: Db, accountId: string): Promise<boolean> {
  return (await repo.listImportBatches(db)).some((b) => b.accountId === accountId && statementStartOf(b.params) !== null);
}

/**
 * The closing write-off taken back: the account was reopened, or closed on another day (the write-off is then taken again
 * for that day). Returns how many rows went.
 */
export async function removeCloseWriteOff(db: Db, accountId: string): Promise<number> {
  const txns = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0 })).rows;
  const plugs = txns.filter((t) => isCashPlug(t) && (t.raw as Record<string, unknown> | null)?.adjustment === "closed");
  for (const t of plugs) await repo.deleteTransaction(db, t.id);
  return plugs.length;
}

/**
 * An account closed on `date` (an expired prepaid card, a shut savings account) ends at zero:
 * whatever cash the ledger still shows on that day is written off with a dated cash plug.
 * Returns the amount written off, or null when the balance was already zero.
 */
export async function writeOffOnClose(db: Db, accountId: string, date: IsoDate): Promise<{ currency: string; amount: Dec } | null> {
  const account = (await repo.listAccounts(db)).find((a) => a.id === accountId);
  if (!account) throw new Error("Account not found");
  const txns = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0 })).rows;
  if (txns.some((t) => isCashPlug(t) && (t.raw as Record<string, unknown> | null)?.adjustment === "closed")) return null;
  // the ledger may go on past the closing date (the leftover encashed after the card expired): the account ends after its
  // last row, and only what is left then is written off
  const lastRow = txns.filter((t) => !isCashPlug(t)).reduce<IsoDate | null>((m, t) => (m === null || t.tradeDate > m ? t.tradeDate : m), null);
  if (lastRow !== null && lastRow > date) date = lastRow;
  // the closing day still shows the balance (its statement does too); from the next day there is nothing
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const nextDay = next.toISOString().slice(0, 10);
  const balance = ledgerOn(txns, account, account.currency, nextDay, "");
  if (balance.isZero()) return null;
  // a plug that reads "the account is at zero from here": tagged with impliedBalance 0, so any later re-derivation keeps it at zero
  const amount = plugToReach(account, ZERO, balance);
  await repo.createTransaction(db, {
    accountId,
    instrumentId: null,
    type: "OPENING_BALANCE",
    tradeDate: nextDay,
    quantity: null,
    price: null,
    amount,
    fees: ZERO,
    taxes: ZERO,
    currency: account.currency,
    narration: `Account closed on ${date}: remaining balance of ${balance.toFixed(2)} ${account.currency} written off the next day`,
    notes: null,
    importBatchId: null,
    raw: { impliedBalance: "0", firstRowDate: nextDay, adjustment: "closed" },
  });
  return { currency: account.currency, amount };
}

/** The source of a statement balance the user entered by hand. */
export const HAND_STATEMENT_SOURCE = "statement_by_hand";

/** The day an account is tracked from: its first statement balance entered by hand, or null. */
export function trackedFrom(account: Pick<Account, "identifiers">): IsoDate | null {
  const v = (account.identifiers as Record<string, unknown> | null)?.trackedFrom;
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

/**
 * A statement balance the user enters by hand (a card's amount owed on its latest statement). It is a balance checkpoint of
 * the account, and the account is brought to it on that day by a statement adjustment, sized again whenever rows change.
 * Entered as where the account starts (`trackFrom`), the earliest such day is the day it is tracked from: money that
 * moved before it is not the account's to show (a card paid off for years before its first balance here: those payments stay
 * spending), so no other side is created there.
 * The same day entered again replaces the balance. For a card the balance is the amount owed, as its statement prints it.
 */
export async function recordStatementBalance(db: Db, accountId: string, date: IsoDate, balance: Dec, opts: { trackFrom?: boolean } = {}): Promise<StatementAdjustment[]> {
  const account = await repo.getAccount(db, accountId);
  if (!account) throw new Error("Account not found");
  // the account starts here only when the user says so: a card paid off for years before it (those payments paid spending the app
  // does not track), not an account whose earlier transfers into it were real money
  const from = trackedFrom(account);
  if (opts.trackFrom && (from === null || date < from)) await repo.updateAccount(db, accountId, { identifiers: { ...((account.identifiers as Record<string, string> | null) ?? {}), trackedFrom: date } });
  await repo.deleteBalanceCheckpoints(db, accountId, date, HAND_STATEMENT_SOURCE);
  // the adjustment an earlier entry for that day wrote goes with it, and is written again for the new balance
  const { rows } = await repo.listTransactions(db, { accountId, type: "OPENING_BALANCE", from: date, to: date }, { limit: 100, offset: 0 });
  for (const t of rows) if (t.importBatchId === null && (t.raw as Record<string, unknown> | null)?.adjustment === "statement_gap") await repo.deleteTransaction(db, t.id);
  await repo.addCheckpoint(db, { accountId, date, kind: "balance", value: balance, currency: account.currency, source: HAND_STATEMENT_SOURCE });
  return adjustToStatementCheckpoints(db, accountId);
}
