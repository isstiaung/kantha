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
// A balance a statement prints, its start or its closing, stands at a place in its day: a download taken part-way through a
// day starts or ends among that day's rows. Each stored row keeps the balances its statement printed around it
// (`raw.printedBalance`), so the rows of a day that follow on from a printed balance are known whichever file brought them; a
// balance is reached when the ledger holds it at that place (`followOn`).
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
import { balanceReader, ledgerBalance, plugToReach, type BalanceReader } from "@/core/reconcile/balance";
import { runAccountSteps, stepOf } from "./accountSteps";
import { PRINTED_BALANCE } from "./toTransactions";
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

/** A row as the rule below wrote it for the start `key`: on the start's day, reaching its balance (not changed by hand since). */
function writtenFor(t: Transaction, key: string): boolean {
  const [date, , balance] = key.split("|");
  return t.tradeDate === date && balance !== undefined && asPlug(t).impliedBalance.eq(D(balance));
}

/**
 * The starts of statements imported when every row of theirs was on the ledger already (nothing new: no import of their own,
 * so no start in one), by file fingerprint: each with the imports holding the statement's rows and its closing balance. A start is the
 * account's while every one of those imports is (one deleted, the rows it stood on are gone).
 */
const HELD_STARTS = "importers.heldStarts";
type HeldStartEntry = { accountId: string; opening: unknown; holders: string[] };

/** Record a statement's start held by the imports holding its rows (see `HELD_STARTS`). Returns whether anything changed. */
export async function recordHeldStart(db: Db, fileKey: string, accountId: string, o: ImpliedOpening, currency: string, holders: Iterable<string>): Promise<boolean> {
  const all = (await repo.getSetting<Record<string, HeldStartEntry>>(db, HELD_STARTS)) ?? {};
  const entry: HeldStartEntry = { accountId, opening: openingParam(o, currency)[OPENING_PARAM], holders: [...new Set(holders)].sort() };
  if (entry.holders.length === 0 || JSON.stringify(all[fileKey]) === JSON.stringify(entry)) return false;
  await repo.setSetting(db, HELD_STARTS, { ...all, [fileKey]: entry });
  return true;
}

/** The account's held starts still held (`valid`, each with the import its plug is written under), and the keys of all of them. */
async function heldStartsOf(db: Db, accountId: string): Promise<{ valid: { start: StatementStart; owner: string }[]; all: Set<string> }> {
  const entries = Object.values((await repo.getSetting<Record<string, HeldStartEntry>>(db, HELD_STARTS)) ?? {}).filter((e) => e?.accountId === accountId);
  const out = { valid: [] as { start: StatementStart; owner: string }[], all: new Set<string>() };
  if (entries.length === 0) return out;
  // the imports holding a statement's rows may be any account's (a row created as the other side of another statement's)
  const ids = new Set((await repo.listImportBatches(db)).map((b) => b.id));
  for (const e of entries) {
    const start = statementStartOf({ [OPENING_PARAM]: e.opening });
    if (!start || !Array.isArray(e.holders) || e.holders.length === 0) continue;
    const key = startKey(start);
    out.all.add(key);
    if (e.holders.every((h) => ids.has(h)) && !out.valid.some((v) => startKey(v.start) === key)) out.valid.push({ start, owner: e.holders[0]! });
  }
  return out;
}

/** The held starts an import holds (see `HELD_STARTS`): deleting it, their plugs are taken again from their days. */
export async function heldStartsHeldBy(db: Db, batchId: string): Promise<{ accountId: string; date: IsoDate }[]> {
  const out: { accountId: string; date: IsoDate }[] = [];
  for (const e of Object.values((await repo.getSetting<Record<string, HeldStartEntry>>(db, HELD_STARTS)) ?? {})) {
    const start = Array.isArray(e?.holders) && e.holders.includes(batchId) ? statementStartOf({ [OPENING_PARAM]: e.opening }) : null;
    if (start) out.push({ accountId: e.accountId, date: start.date });
  }
  return out;
}

/** Whether a start is recorded for the account already: with an import of its own, or held. */
export async function startRecorded(db: Db, accountId: string, o: ImpliedOpening, currency: string): Promise<boolean> {
  const key = startKey({ date: o.date, balance: o.balance, currency });
  const batches = (await repo.listImportBatches(db)).filter((b) => b.accountId === accountId);
  if (batches.some((b) => {
    const s = statementStartOf(b.params);
    return s !== null && startKey(s) === key;
  }))
    return true;
  return (await heldStartsOf(db, accountId)).valid.some((h) => startKey(h.start) === key);
}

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
  // an add-on's own row is not a statement's plug: it is sized by its own rule
  return t.type === "OPENING_BALANCE" && t.instrumentId === null && !stepOf(t);
}

/** What was left on an account when it closed, written off. */
const isCloseWriteOff = (t: Transaction): boolean => isCashPlug(t) && (t.raw as Record<string, unknown> | null)?.adjustment === "closed";

/** The write-off of an account that is closed: worked out last, from every other row (`settleCloseWriteOff`), so no other plug is sized over it. */
const takenLast = (account: Pick<Account, "status" | "closedAt">, t: Transaction): boolean => account.status === "closed" && account.closedAt !== null && isCloseWriteOff(t);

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

/** What the account reads on `date` without the row `excludeId`, by the one rule balance checkpoints use (cash; owed on cards). */
function ledgerOn(txns: readonly Transaction[], account: Pick<Account, "id" | "type">, currency: string, date: IsoDate, excludeId: string, symbolOf: (id: string) => string | null | undefined): Dec {
  return ledgerBalance(buildPositionBook(txns.filter((t) => t.id !== excludeId), date), account, currency, symbolOf);
}

/**
 * `ledgerOn` for many days while the plugs are being sized: the account's rows other than cash plugs walked once
 * (`balanceReader`), the cash plugs as they stand added on top. A cash plug moves nothing but cash in its own currency, and
 * the re-derivations below write nothing but cash plugs, so `on` is `ledgerOn` over the same rows with the plugs `skip` names
 * left out, without building the account's whole book again for every plug and every printed balance.
 */
class PlugLedger {
  private readonly reader: BalanceReader;
  private readonly plugs = new Map<string, Transaction>();
  /** The rows of each day other than cash plugs, in the order the ledger was read in. */
  private readonly days = new Map<IsoDate, Transaction[]>();

  constructor(txns: readonly Transaction[], account: Pick<Account, "id" | "type">, symbolOf: (id: string) => string | null | undefined) {
    const rest: Transaction[] = [];
    for (const t of txns) {
      if (isCashPlug(t)) {
        this.plugs.set(t.id, t);
        continue;
      }
      rest.push(t);
      const day = this.days.get(t.tradeDate);
      if (day) day.push(t);
      else this.days.set(t.tradeDate, [t]);
    }
    this.reader = balanceReader(rest, account, symbolOf);
  }

  /** A cash plug written, sized again or removed. */
  put(t: Transaction): void {
    this.plugs.set(t.id, t);
  }
  remove(id: string): void {
    this.plugs.delete(id);
  }

  /** The rows of a day that are not cash plugs. */
  rowsOn(date: IsoDate): readonly Transaction[] {
    return this.days.get(date) ?? [];
  }

  /** What the account reads on `date` in `currency` without the cash plugs `skip` names. */
  on(currency: string, date: IsoDate, skip: (t: Transaction) => boolean): Dec {
    let plugs = ZERO;
    for (const p of this.plugs.values()) if (p.tradeDate <= date && p.currency === currency && !skip(p)) plugs = plugs.plus(p.amount);
    return this.reader.at(currency, date, plugs);
  }
}

async function symbolLookup(db: Db): Promise<(id: string) => string | null | undefined> {
  const byId = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.symbol]));
  return (id) => byId.get(id);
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
 * Plugs written otherwise (an adjustment to a printed balance; an older plug that carries no start; one the user set) are sized again
 * and kept. A closed account's write-off is no part of this: it is what is left once every other row is in, taken again last. Of plugs on one day, those are sized first and the statements' starts after them, by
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
  // and the starts of statements whose rows were all on the ledger already, while the imports holding those rows are
  const heldStarts = await heldStartsOf(db, accountId);
  for (const h of heldStarts.valid) {
    const key = startKey(h.start);
    if (h.start.date >= from && !starts.has(key)) starts.set(key, h);
  }
  let txns = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0, sort: { by: "tradeDate", dir: "asc" } })).rows.filter((t) => !takenLast(account, t));
  const plugRows = txns.filter((t) => isCashPlug(t) && t.tradeDate >= from);
  if (plugRows.length === 0 && starts.size === 0) return [];
  const symbolOf = await symbolLookup(db);
  const changes: PlugChange[] = [];

  // a start's row as written goes with its start; one the user changed (its day or the balance it reaches) is theirs:
  // sized again like any other plug, and its start is not plugged a second time
  const items: PlugItem[] = [];
  const held = new Map<string, Transaction>();
  for (const t of plugRows) {
    const key = startOfRow(t);
    const s = key !== null ? starts.get(key) : undefined;
    if (key !== null && s && !held.has(key) && t.tradeDate === s.start.date && asPlug(t).impliedBalance.eq(s.start.balance)) held.set(key, t);
    else if (key !== null && !s && heldStarts.all.has(key) && writtenFor(t, key)) {
      // a held start no longer held (an import holding its statement's rows is gone): its row as written goes with it
      await repo.deleteTransaction(db, t.id);
      txns = txns.filter((x) => x.id !== t.id);
      changes.push({ date: t.tradeDate, currency: t.currency, impliedBalance: asPlug(t).impliedBalance, ledger: ZERO, before: t.amount, after: ZERO });
    } else if (key !== null && s && held.has(key)) {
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

  // the account read once; the plugs sized below are the only rows that change (`PlugLedger`)
  const book = new PlugLedger(txns, account, symbolOf);
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const date = dayOf(item);
    // the plugs of the starts sized after this one on its day are not counted under it
    const later = new Set(items.slice(i + 1).filter((x): x is PlugItem & { kind: "start" } => x.kind === "start" && x.row !== null && x.start.date === date).map((x) => x.row!.id));
    if (item.kind === "plug") {
      const plug = asPlug(item.row);
      const ledger = book.on(plug.currency, plug.date, (t) => t.id === plug.id || later.has(t.id));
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
      book.put(await repo.updateTransaction(db, plug.id, { amount: after, ...(narration !== null ? { narration } : {}) }));
      changes.push({ date: plug.date, currency: plug.currency, impliedBalance: plug.impliedBalance, ledger, before: plug.amount, after });
      continue;
    }
    const { start } = item;
    const own = item.row?.id;
    const ledger = book.on(start.currency, start.date, (t) => t.id === own || later.has(t.id));
    // a statement starting part-way through its first day (a download taken after that day's first rows): the rows of that
    // day another statement printed before its first row come before its balance, after the plug; none in the usual case
    const { rest } = followOn(
      book.rowsOn(start.firstRowDate).filter((t) => t.currency === start.currency),
      start.balance,
    );
    const reaches = ledger.plus(rest);
    const after = plugToReach(account, start.balance.minus(rest), ledger);
    const before = item.row?.amount ?? ZERO;
    if (after.eq(before) && (item.row !== null || after.isZero())) continue;
    const base = { date: start.date, currency: start.currency, impliedBalance: start.balance, ledger, before };
    if (after.isZero()) {
      // the ledger reaches the statement's balance by itself: nothing to plug
      await repo.deleteTransaction(db, item.row!.id);
      book.remove(item.row!.id);
      changes.push({ ...base, after });
      continue;
    }
    const narration = reaches.isZero() ? openingNarration(start) : `${openingNarration(start)} (statement shows ${start.balance.toFixed(2)}, earlier rows reach ${reaches.toFixed(2)})`;
    if (item.row) {
      book.put(await repo.updateTransaction(db, item.row.id, { amount: after, narration }));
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
      book.put(created);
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
  // an add-on's own rows follow the account's
  await runAccountSteps(db, accountId);
  await rederiveOpeningPlugs(db, accountId, from);
  await settleCloseWriteOff(db, accountId);
}

/** An account's opening balances, adjustments and write-off as its rows are now, whichever rows went before the app closed. */
export async function workedOutFromTheStart(db: Db, accountId: string): Promise<void> {
  await runAccountSteps(db, accountId);
  await rederiveOpeningPlugs(db, accountId, "0000-01-01");
  if (await hasStatementStarts(db, accountId)) await adjustToStatementCheckpoints(db, accountId);
  await settleCloseWriteOff(db, accountId);
}

/** A closed account's write-off worked out again after its rows changed, by whatever means; nothing for an account that is open. */
export async function settleCloseWriteOff(db: Db, accountId: string): Promise<void> {
  const account = await repo.getAccount(db, accountId);
  if (account?.status === "closed" && account.closedAt) await writeOffOnClose(db, accountId, account.closedAt);
}

/**
 * A cash plug whose amount the user set by hand (entered, or edited): what it implies is rewritten from that amount and the
 * ledger before it, so a later re-derivation keeps the user's figure instead of sizing it back.
 */
export async function pinPlug(db: Db, id: string): Promise<void> {
  const t = await repo.getTransaction(db, id);
  if (!t) return;
  const step = stepOf(t);
  if (step) return step.edited?.(db, t);
  if (!isCashPlug(t)) return;
  const account = await repo.getAccount(db, t.accountId);
  if (!account) return;
  const txns = (await repo.listTransactions(db, { accountId: t.accountId }, { limit: 1_000_000, offset: 0 })).rows.filter((x) => x.id === t.id || !takenLast(account, x));
  const ledger = ledgerOn(txns, account, t.currency, t.tradeDate, t.id, await symbolLookup(db));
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

/** A stored row's place in its day as its statement printed it (`raw.printedBalance`, toTransactions.ts), or null. */
function printedPlace(t: Transaction): { before: Dec; after: Dec } | null {
  const p = (t.raw as Record<string, unknown> | null)?.[PRINTED_BALANCE] as { before?: unknown; after?: unknown } | undefined;
  if (!p || typeof p !== "object" || typeof p.before !== "string" || typeof p.after !== "string") return null;
  return { before: D(p.before), after: D(p.after) };
}

/**
 * Where the statements say a day ends, given a balance printed at some point in it: the day's rows whose printed balances
 * lead on from that balance (the balance before one is the balance printed after the one before it) are followed to where they
 * stop. A balance printed after the day's last row leads nowhere and is the day's end itself. A balance a download printed
 * part-way through the day (it was taken before the day was over) leads on through the rows another download printed after it.
 * The rows are the ledger's, each printing its own balances, so the answer does not depend on which file brought them. When the
 * balance comes back to an earlier figure the rows of that loop add up to nothing, so where the walk ends does not depend on
 * which of two rows leading on from one figure it takes first (it takes the smaller balance after). Returns the day's end, how
 * many rows lead on, and what the day's other printed rows move (those printed before the balance: `rest`, on the statement's
 * basis).
 */
export function followOn(rowsOfDay: readonly Transaction[], printed: Dec): { end: Dec; rowsAfter: number; rest: Dec } {
  const places = rowsOfDay.map(printedPlace).filter((p): p is { before: Dec; after: Dec } => p !== null);
  const used = new Set<number>();
  let at = printed;
  for (;;) {
    let pick = -1;
    for (let i = 0; i < places.length; i++) if (!used.has(i) && places[i]!.before.eq(at) && (pick < 0 || places[i]!.after.lt(places[pick]!.after))) pick = i;
    if (pick < 0) break;
    used.add(pick);
    at = places[pick]!.after;
  }
  const rest = places.reduce((s, p, i) => (used.has(i) ? s : s.plus(p.after.minus(p.before))), ZERO);
  return { end: at, rowsAfter: used.size, rest };
}

/** What an adjustment was written to reach (`raw.dayEnd`): unchanged since, it follows its day's end; changed by the user, it is theirs. */
function followsDayEnd(t: Transaction, printedThatDay: readonly Dec[]): boolean {
  const raw = (t.raw as Record<string, unknown> | null) ?? {};
  const implied = asPlug(t).impliedBalance;
  // an older one, with no `dayEnd` noted, reached the balance printed that day
  return typeof raw.dayEnd === "string" ? D(raw.dayEnd).eq(implied) : printedThatDay.some((v) => v.eq(implied));
}

/**
 * Accept the bank's figure wherever the ledger cannot reach it: at every balance checkpoint of the account, in date order,
 * where the ledger does not reach the statement's balance, a cash plug for the difference is written on that day, tagged like an
 * opening plug (`raw.impliedBalance`) so a row that fills the difference later re-derives it to zero. Checkpoints the ledger
 * already matches get nothing. With every statement's start plugged what is left is a difference inside a statement; it
 * runs after every import of a statement with running balances and after an import is deleted, and adjustments the ledger no
 * longer needs are removed, so the account's adjustments do not depend on the order or grouping of its imports. Idempotent: a
 * day that has another plug keeps it and is re-derived instead.
 *
 * A balance is reached when the ledger passes through it at its place in the day: a download taken part-way through a
 * day prints a balance the rows another download printed later that day move on from. The ledger at the end of the day is
 * compared with where the printed balances say the day ends (`followOn`), and an adjustment reaches that end. Two balances
 * printed on one day give one adjustment: the one printed latest in the day (fewest rows leading on from it) is followed.
 */
export async function adjustToStatementCheckpoints(db: Db, accountId: string): Promise<StatementAdjustment[]> {
  const account = (await repo.listAccounts(db)).find((a) => a.id === accountId);
  if (!account) throw new Error("Account not found");
  const checkpoints = (await repo.allCheckpoints(db))
    .filter((c) => c.accountId === accountId && c.kind === "balance" && c.value !== null && c.instrumentId === null)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (checkpoints.length === 0) return [];
  const out: StatementAdjustment[] = [];
  const symbolOf = await symbolLookup(db);
  let txns = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0, sort: { by: "tradeDate", dir: "asc" } })).rows.filter((t) => !takenLast(account, t));

  // each day's printed balances, and where they say the day ends (the rows they follow are not plugs: this does not move them)
  type Day = { date: IsoDate; currency: string; printed: Dec; end: Dec; rowsAfter: number; batch: string | null; all: Dec[] };
  const days = new Map<string, Day>();
  const rowsOfDay = new Map<string, Transaction[]>();
  for (const t of txns) {
    if (isCashPlug(t)) continue;
    const key = `${t.tradeDate}|${t.currency}`;
    const list = rowsOfDay.get(key);
    if (list) list.push(t);
    else rowsOfDay.set(key, [t]);
  }
  for (const cp of checkpoints) {
    const key = `${cp.date}|${cp.currency}`;
    const { end, rowsAfter } = followOn(rowsOfDay.get(key) ?? [], cp.value!);
    const was = days.get(key);
    const all = [...(was?.all ?? []), cp.value!];
    const later = !was || rowsAfter < was.rowsAfter || (rowsAfter === was.rowsAfter && (end.lt(was.end) || (end.eq(was.end) && cp.value!.lt(was.printed))));
    days.set(key, later ? { date: cp.date, currency: cp.currency, printed: cp.value!, end, rowsAfter, batch: cp.importBatchId ?? null, all } : { ...was!, all });
  }
  const ordered = [...days.values()].sort((a, b) => a.date.localeCompare(b.date) || a.currency.localeCompare(b.currency));

  // an adjustment already written follows where its day ends now (a later download printed more of the day)
  for (const t of txns) {
    if (!isCashPlug(t) || (t.raw as Record<string, unknown> | null)?.adjustment !== "statement_gap") continue;
    const day = days.get(`${t.tradeDate}|${t.currency}`);
    if (!day || !followsDayEnd(t, day.all) || (asPlug(t).impliedBalance.eq(day.end) && typeof (t.raw as Record<string, unknown>).dayEnd === "string")) continue;
    await repo.updateTransaction(db, t.id, { raw: { ...((t.raw as Record<string, unknown> | null) ?? {}), impliedBalance: day.end.toFixed(), dayEnd: day.end.toFixed() } });
  }

  // earlier plugs shift what later ones have to cover: sized again before each pass, until no day needs a new one
  for (let pass = 0; ; pass++) {
    await rederiveOpeningPlugs(db, accountId, checkpoints[0]!.date);
    if (pass === 8) break;
    txns = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0, sort: { by: "tradeDate", dir: "asc" } })).rows.filter((t) => !takenLast(account, t));
    // a statement's opening plug on the same day is sized after the day's other plugs (rederiveOpeningPlugs): it neither stands in
    // for an adjustment nor counts under one, so the result does not depend on which statement came first
    const plugOn = new Set(txns.filter((t) => isCashPlug(t) && startOfRow(t) === null).map((t) => t.tradeDate));
    // the account read once a pass (`PlugLedger`), unless a row other than a cash plug claims a start (never written so: the
    // whole book is then built for each day, as the rule reads)
    const book = txns.some((t) => !isCashPlug(t) && startOfRow(t) !== null) ? null : new PlugLedger(txns, account, symbolOf);
    let wrote = false;
    for (const day of ordered) {
      if (plugOn.has(day.date)) continue;
      // the same rule Reconcile reads the account by: a card reads as amount owed
      const ledger = book
        ? book.on(day.currency, day.date, (t) => t.tradeDate === day.date && startOfRow(t) !== null)
        : ledgerOn(txns.filter((t) => !(t.tradeDate === day.date && startOfRow(t) !== null)), account, day.currency, day.date, "", symbolOf);
      const amount = plugToReach(account, day.end, ledger);
      if (amount.abs().lte("0.005")) continue;
      // what the ledger holds where the statement printed its balance: the day's end less the rows printed after it
      const reaches = ledger.minus(day.end.minus(day.printed));
      const created = await repo.createTransaction(db, {
        accountId,
        instrumentId: null,
        type: "OPENING_BALANCE",
        tradeDate: day.date,
        quantity: null,
        price: null,
        amount,
        fees: ZERO,
        taxes: ZERO,
        currency: day.currency,
        narration: `Balance adjustment to the statement of ${day.date} (statement shows ${day.printed.toFixed(2)}, the ledger reaches ${reaches.toFixed(2)}: the statement's rows do not add up to it)`,
        notes: null,
        importBatchId: day.batch,
        raw: { impliedBalance: day.end.toFixed(), firstRowDate: day.date, adjustment: "statement_gap", dayEnd: day.end.toFixed() },
      });
      if (book) book.put(created);
      else txns = [...txns, created].sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : 0));
      plugOn.add(day.date);
      out.push({ date: day.date, currency: day.currency, statement: day.printed, ledger: reaches, amount });
      wrote = true;
    }
    if (!wrote) break;
  }
  // an adjustment the ledger now reaches without (the row it stood for is in, or another adjustment written above covers it) goes:
  // the account's adjustments are those its balances need now, whatever the order the files came in
  const zero = (await repo.listTransactions(db, { accountId, type: "OPENING_BALANCE" }, { limit: 1_000_000, offset: 0 })).rows.filter((t) => isCashPlug(t) && (t.raw as Record<string, unknown> | null)?.adjustment === "statement_gap" && t.amount.isZero());
  for (const t of zero) await repo.deleteTransaction(db, t.id);
  const gone = new Set(zero.map((t) => t.tradeDate));
  await settleCloseWriteOff(db, accountId);
  return out.filter((a) => !gone.has(a.date));
}

/** Whether the account holds an import of a statement with running balances: one whose start is recorded. */
export async function hasStatementStarts(db: Db, accountId: string): Promise<boolean> {
  if ((await repo.listImportBatches(db)).some((b) => b.accountId === accountId && statementStartOf(b.params) !== null)) return true;
  return (await heldStartsOf(db, accountId)).valid.length > 0;
}

/**
 * The closing write-off taken back: the account was reopened, or closed on another day (the write-off is then taken again
 * for that day). Returns how many rows went.
 */
export async function removeCloseWriteOff(db: Db, accountId: string): Promise<number> {
  const txns = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0 })).rows;
  const plugs = txns.filter(isCloseWriteOff);
  for (const t of plugs) await repo.deleteTransaction(db, t.id);
  return plugs.length;
}

/**
 * An account closed on `date` (an expired prepaid card, a shut savings account) ends at zero:
 * whatever cash the ledger still shows on that day is written off with a dated cash plug.
 * The rows may come after the closing (a rebuild replays it first): run again, it takes the write-off again for the rows there
 * are now, so it ends the same as closing the account last. Returns the amount written off, or null when nothing was left or the
 * write-off there already says it.
 */
export async function writeOffOnClose(db: Db, accountId: string, date: IsoDate): Promise<{ currency: string; amount: Dec } | null> {
  const account = (await repo.listAccounts(db)).find((a) => a.id === accountId);
  if (!account) throw new Error("Account not found");
  const all = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0 })).rows;
  const written = all.filter(isCloseWriteOff);
  const txns = all.filter((t) => !isCloseWriteOff(t));
  // the ledger may go on past the closing date (the leftover encashed after the card expired): the account ends after its
  // last row, and only what is left then is written off
  const lastRow = txns.reduce<IsoDate | null>((m, t) => (m === null || t.tradeDate > m ? t.tradeDate : m), null);
  if (lastRow !== null && lastRow > date) date = lastRow;
  const symbolOf = await symbolLookup(db);
  // the closing day still shows the balance (its statement does too); from the next day there is nothing
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const nextDay = next.toISOString().slice(0, 10);
  const balance = ledgerOn(txns, account, account.currency, nextDay, "", symbolOf);
  // a plug that reads "the account is at zero from here": tagged with impliedBalance 0, so any later re-derivation keeps it at zero
  const amount = plugToReach(account, ZERO, balance);
  if (written.length === 1 && !balance.isZero() && written[0]!.tradeDate === nextDay && written[0]!.amount.eq(amount) && written[0]!.currency === account.currency) return null;
  for (const t of written) await repo.deleteTransaction(db, t.id);
  if (balance.isZero()) return null;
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
