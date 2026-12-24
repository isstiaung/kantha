// Stable references: a decision names its targets by what they are, never by an id, which is new on every import and
// every creation. Accounts and instruments are keyed as the results snapshot keys them (`accountBaseKey`,
// `instrumentBaseKey`); a ledger row by its account, date, type, amount, narration and instrument and its place among the rows
// that share them in ledger order (`compareTransactions`, which content decides); an import by its file's SHA-256; a goal
// by its name; a fund event by its account, instrument, date and kind; a To settle item by its id with the ids in it rewritten
// as the results snapshot rewrites them.
//
// Things still alike after every field (two accounts with one name, type, currency and tail; one security entered twice) are
// told apart by creation order, which a replay reproduces: the decisions that create them run in their original order. Two
// created in the same millisecond keep the order they were inserted in (SQLite's rowid), never their ids.

import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import {
  accounts,
  fundEvents,
  goalLinks,
  goals,
  importPresets,
  instruments,
  transactions,
  type Account,
  type FundEventRow,
  type Goal,
  type GoalLink,
  type ImportBatch,
  type ImportPreset,
  type Instrument,
  type Transaction,
} from "@/core/db/schema";
import { compareTransactions } from "@/core/engine/positions";
import { D } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { AccountType, FundEventKind, InstrumentKind, TransactionType } from "@/core/model/enums";
import { fundEventWords, transactionTypeLabel } from "@/core/model/labels";
import * as repo from "@/core/repo";
import { accountBaseKey, accountTail, dec, instrumentBaseKey, stableKeys, UUID_RE } from "@/core/snapshot/build";
import { asWritten, t } from "@/strings";
import { money } from "@/strings/format";

/** An account: institution and name; type, currency and number tail tell apart accounts that share them. */
export type AccountRef = {
  institution: string;
  name: string;
  type: AccountType;
  currency: string;
  last4?: string;
  /** Among accounts still alike, the nth created (0 first). Only when there were several. */
  n?: number;
};

/** An instrument: ISIN, else kind and symbol, else kind and name. */
export type InstrumentRef = {
  isin: string | null;
  kind: InstrumentKind;
  symbol: string | null;
  name: string;
  n?: number;
};

/**
 * A ledger row: its account, date, type, amount, narration and instrument, and its place among the account's rows that share
 * them all. The instrument tells apart rows the ledger order cannot (it does not read the instrument).
 */
export type LedgerRowRef = {
  account: AccountRef;
  tradeDate: IsoDate;
  type: TransactionType;
  amount: string;
  narration: string | null;
  instrument: InstrumentRef | null;
  /** 0 for the first such row in ledger order. */
  n: number;
};

/** A goal: its name (as the results snapshot keys goals). */
export type GoalRef = { name: string; n?: number };

/** A goal's link: the goal and what it links (an account, an instrument, or both). */
export type GoalLinkRef = { goal: GoalRef; account: AccountRef | null; instrument: InstrumentRef | null; n?: number };

/** A fund event: the holding's account and instrument, the date and the kind. */
export type FundEventRef = { account: AccountRef; instrument: InstrumentRef; date: IsoDate; kind: FundEventKind; n?: number };

/** A saved column mapping: its name. */
export type PresetRef = { name: string; n?: number };

/** A To settle item: its id, the ids in it written as the results snapshot keys them. */
export type SettleItemRef = { key: string; title: string };

/**
 * An import: the statement file's SHA-256, with the account and parser it went through for the same file imported into two
 * accounts (a depository statement). A batch the app derives itself has no file: it is its source and account.
 */
export type ImportRef = {
  sha256: string | null;
  source: string;
  account: AccountRef | null;
  filename: string;
};

export type Resolved<T> = { found: T } | { missing: string };

/** A target a decision names is not in the database: the replay marks it could not apply, with this message. */
export class TargetNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetNotFound";
  }
}

/**
 * What a decision was made about is no longer there to act on, and that is the decision's end, not a failure: a To settle item
 * the data no longer raises (a rule now settles it, a statement now covers it). The replay marks the decision applied with
 * this message, so Setup does not list it as one that could not apply.
 */
export class NoLongerNeeded extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoLongerNeeded";
  }
}

export function need<T>(r: Resolved<T>): T {
  if ("missing" in r) throw new TargetNotFound(r.missing);
  return r.found;
}

/** Accounts in creation order: created time, then insertion (rowid). */
async function accountsInOrder(db: Db): Promise<Account[]> {
  return db.select().from(accounts).orderBy(asc(accounts.createdAt), sql`rowid`);
}
export const accountsInCreationOrder = accountsInOrder;

async function instrumentsInOrder(db: Db): Promise<Instrument[]> {
  return db.select().from(instruments).orderBy(asc(instruments.createdAt), sql`rowid`);
}
export const instrumentsInCreationOrder = instrumentsInOrder;

// -- Accounts -----------------------------------------------------------------------------------------------------------------

export function describeAccount(ref: Pick<AccountRef, "institution" | "name">): string {
  return accountBaseKey(ref);
}

/** Accounts the ref could name, in creation order (`all` is): by institution and name, narrowed by type and currency, then tail, while several. */
function accountsAlike(all: readonly Account[], ref: AccountRef): Account[] {
  let same = all.filter((a) => accountBaseKey(a) === accountBaseKey(ref));
  if (same.length > 1) same = same.filter((a) => a.type === ref.type && a.currency === ref.currency);
  if (same.length > 1 && ref.last4 !== undefined) same = same.filter((a) => accountTail(a) === ref.last4);
  return same;
}

function accountRefFor(a: Account, all: readonly Account[]): AccountRef {
  const ref: AccountRef = { institution: a.institution.trim(), name: a.name.trim(), type: a.type, currency: a.currency };
  const tail = accountTail(a);
  if (tail !== null) ref.last4 = tail;
  const alike = accountsAlike(all, ref);
  if (alike.length > 1) ref.n = alike.findIndex((x) => x.id === a.id);
  return ref;
}

export async function accountRefOf(db: Db, id: string): Promise<AccountRef> {
  const all = await accountsInOrder(db);
  const a = all.find((x) => x.id === id);
  if (!a) throw new Error(t("core.errors.notFound.account"));
  return accountRefFor(a, all);
}

function resolveAccountIn(all: readonly Account[], ref: AccountRef): Resolved<Account> {
  const alike = accountsAlike(all, ref);
  if (alike.length === 0) return { missing: t("core.refs.missing.account", { account: describeAccount(ref) }) };
  const n = ref.n ?? 0;
  const a = alike[n];
  return a ? { found: a } : { missing: t("core.refs.missing.accountFewer", { count: alike.length, account: describeAccount(ref), number: n + 1 }) };
}

export async function resolveAccount(db: Db, ref: AccountRef): Promise<Resolved<Account>> {
  return resolveAccountIn(await accountsInOrder(db), ref);
}

// -- Instruments --------------------------------------------------------------------------------------------------------------

/** An instrument as a decision's line names it: its name, with its ISIN or else its symbol. Never the key it is told apart by. */
export function describeInstrument(ref: Pick<InstrumentRef, "isin" | "kind" | "symbol" | "name">): string {
  const name = ref.name.trim();
  const code = ref.isin?.trim() || ref.symbol?.trim() || "";
  return code && code !== name ? `${name} (${code})` : name;
}

function instrumentsAlike(all: readonly Instrument[], ref: InstrumentRef): Instrument[] {
  let same = all.filter((i) => instrumentBaseKey(i) === instrumentBaseKey(ref));
  if (same.length > 1) same = same.filter((i) => i.kind === ref.kind && (i.symbol?.trim() || null) === ref.symbol && i.name.trim() === ref.name);
  return same;
}

function instrumentRefFor(i: Instrument, all: readonly Instrument[]): InstrumentRef {
  const ref: InstrumentRef = { isin: i.isin?.trim() || null, kind: i.kind, symbol: i.symbol?.trim() || null, name: i.name.trim() };
  const alike = instrumentsAlike(all, ref);
  if (alike.length > 1) ref.n = alike.findIndex((x) => x.id === i.id);
  return ref;
}

export async function instrumentRefOf(db: Db, id: string): Promise<InstrumentRef> {
  const all = await instrumentsInOrder(db);
  const i = all.find((x) => x.id === id);
  if (!i) throw new Error(t("core.errors.notFound.instrument"));
  return instrumentRefFor(i, all);
}

function resolveInstrumentIn(all: readonly Instrument[], ref: InstrumentRef): Resolved<Instrument> {
  const alike = instrumentsAlike(all, ref);
  if (alike.length === 0) return { missing: t("core.refs.missing.instrument", { instrument: describeInstrument(ref) }) };
  const n = ref.n ?? 0;
  const i = alike[n];
  return i ? { found: i } : { missing: t("core.refs.missing.instrumentFewer", { count: alike.length, instrument: describeInstrument(ref), number: n + 1 }) };
}

export async function resolveInstrument(db: Db, ref: InstrumentRef): Promise<Resolved<Instrument>> {
  return resolveInstrumentIn(await instrumentsInOrder(db), ref);
}

// -- Ledger rows --------------------------------------------------------------------------------------------------------------

/**
 * A transaction as a decision's line names it: its account, day, type in words and amount, then its instrument and narration
 * when it has them. The amount is in the row's own currency when the line knows it, else its account's.
 */
export function describeRow(ref: Pick<LedgerRowRef, "account" | "tradeDate" | "type" | "amount" | "narration"> & { instrument?: LedgerRowRef["instrument"]; currency?: string }): string {
  const values = { account: describeAccount(ref.account), date: ref.tradeDate, type: transactionTypeLabel(ref.type), amount: money(D(ref.amount), ref.currency ?? ref.account.currency) };
  if (ref.instrument && ref.narration) return t("core.refs.transaction.ofInstrumentWithNarration", { ...values, instrument: describeInstrument(ref.instrument), narration: asWritten(ref.narration) });
  if (ref.instrument) return t("core.refs.transaction.ofInstrument", { ...values, instrument: describeInstrument(ref.instrument) });
  if (ref.narration) return t("core.refs.transaction.withNarration", { ...values, narration: asWritten(ref.narration) });
  return t("core.refs.transaction.plain", { ...values });
}

/**
 * The account's rows that share date, type, amount and narration with the ref, in ledger order: `compareTransactions`, which
 * the rows' content decides. Only rows that say exactly the same thing fall to their ids.
 */
function rowsAlike(rows: readonly Transaction[], ref: Omit<LedgerRowRef, "account" | "instrument" | "n">, instrumentId: string | null): Transaction[] {
  const amount = D(ref.amount);
  return rows
    .filter((x) => x.tradeDate === ref.tradeDate && x.type === ref.type && x.amount.eq(amount) && (x.narration ?? null) === ref.narration && x.instrumentId === instrumentId)
    .sort(compareTransactions);
}

async function accountRows(db: Db, accountId: string): Promise<Transaction[]> {
  return db.select().from(transactions).where(eq(transactions.accountId, accountId));
}

export async function ledgerRowRefOf(db: Db, id: string): Promise<LedgerRowRef> {
  const row = await repo.getTransaction(db, id);
  if (!row) throw new Error(t("core.errors.notFound.transaction"));
  // a reconstructed row is rebuilt from the broker's reports and the feed's prices and splits on every rebuild: a
  // decision about it could not be replayed, since its date and amounts follow prices fetched later
  if ((row.raw as Record<string, unknown> | null)?.reconstructed) throw new Error(t("core.errors.rebuiltTransaction"));
  const account = await accountRefOf(db, row.accountId);
  const instrument = row.instrumentId ? await instrumentRefOf(db, row.instrumentId) : null;
  const ref = { tradeDate: row.tradeDate, type: row.type, amount: dec(row.amount), narration: row.narration ?? null };
  const n = rowsAlike(await accountRows(db, row.accountId), ref, row.instrumentId).findIndex((x) => x.id === row.id);
  return { account, ...ref, instrument, n };
}

export async function resolveLedgerRow(db: Db, ref: LedgerRowRef): Promise<Resolved<Transaction>> {
  const account = await resolveAccount(db, ref.account);
  if ("missing" in account) return account;
  let instrumentId: string | null = null;
  if (ref.instrument) {
    const inst = await resolveInstrument(db, ref.instrument);
    // two sentences: the row that is not there, then the instrument it names that is not there either
    if ("missing" in inst) return { missing: `${t("core.refs.missing.transaction", { transaction: describeRow(ref) })} ${inst.missing}` };
    instrumentId = inst.found.id;
  }
  const alike = rowsAlike(await accountRows(db, account.found.id), ref, instrumentId);
  const found = alike[ref.n];
  if (found) return { found };
  return { missing: alike.length === 0 ? t("core.refs.missing.transaction", { transaction: describeRow(ref) }) : t("core.refs.missing.transactionFewer", { count: alike.length, transaction: describeRow(ref), number: ref.n + 1 }) };
}

// -- Imports ------------------------------------------------------------------------------------------------------------------

export function describeImport(ref: ImportRef): string {
  return ref.account ? t("core.refs.statementInAccount", { file: asWritten(ref.filename), account: describeAccount(ref.account) }) : ref.filename;
}

/** `derived`: the batch's sha256 names no file (DERIVED_BATCH_SOURCES). */
export async function importRefFor(db: Db, b: ImportBatch, derived: boolean): Promise<ImportRef> {
  return { sha256: derived ? null : b.sha256, source: b.source, account: b.accountId ? await accountRefOf(db, b.accountId) : null, filename: b.filename };
}

export async function resolveImport(db: Db, ref: ImportRef): Promise<Resolved<ImportBatch>> {
  let same = (await repo.listImportBatches(db)).filter((b) => (ref.sha256 !== null ? b.sha256 === ref.sha256 : b.source === ref.source));
  // a derived batch is its account's; a file is told apart by account only when it went into several
  if (ref.account && (ref.sha256 === null || same.length > 1)) {
    const account = await resolveAccount(db, ref.account);
    if ("found" in account) same = same.filter((b) => b.accountId === account.found.id);
    else if (ref.sha256 === null) return account;
  }
  if (same.length > 1) same = same.filter((b) => b.source === ref.source);
  if (same.length === 0) return { missing: t("core.refs.missing.import", { statement: asWritten(describeImport(ref)) }) };
  // the same file imported twice over: the first
  return { found: [...same].sort((x, y) => (x.importedAt < y.importedAt ? -1 : x.importedAt > y.importedAt ? 1 : 0))[0]! };
}

// -- Goals, fund events, presets: by what they are, then creation order --------------------------------------------------------

/** The nth (from `n`, 0 when absent) of the alike things, or what is missing: `missing` says it, given how many there are and which was asked for (1 the first). */
function nth<T>(alike: readonly T[], n: number | undefined, missing: (count: number, number: number) => string): Resolved<T> {
  const k = n ?? 0;
  const found = alike[k];
  if (found) return { found };
  return { missing: missing(alike.length, k + 1) };
}

/** `n` when the thing is one of several alike (`alike` in creation order). */
const nOf = <T extends { id: string }>(alike: readonly T[], id: string): { n?: number } => (alike.length > 1 ? { n: alike.findIndex((x) => x.id === id) } : {});

async function goalsInOrder(db: Db): Promise<Goal[]> {
  return db.select().from(goals).orderBy(asc(goals.createdAt), sql`rowid`);
}

export async function goalRefOf(db: Db, id: string): Promise<GoalRef> {
  const all = await goalsInOrder(db);
  const g = all.find((x) => x.id === id);
  if (!g) throw new Error(t("core.errors.notFound.goal"));
  const name = g.name.trim();
  return { name, ...nOf(all.filter((x) => x.name.trim() === name), id) };
}

export async function resolveGoal(db: Db, ref: GoalRef): Promise<Resolved<Goal>> {
  return nth((await goalsInOrder(db)).filter((x) => x.name.trim() === ref.name), ref.n, (count, number) =>
    count === 0 ? t("core.refs.missing.goal", { name: ref.name }) : t("core.refs.missing.goalFewer", { count, name: ref.name, number }),
  );
}

/** A goal's links in creation order (insertion: links carry no time). */
async function linksOf(db: Db, goalId: string): Promise<GoalLink[]> {
  return db.select().from(goalLinks).where(eq(goalLinks.goalId, goalId)).orderBy(sql`rowid`);
}

export async function goalLinkRefOf(db: Db, id: string): Promise<GoalLinkRef> {
  const link = await db.query.goalLinks.findFirst({ where: eq(goalLinks.id, id) });
  if (!link) throw new Error(t("core.errors.notFound.goalLink"));
  const ref: GoalLinkRef = {
    goal: await goalRefOf(db, link.goalId),
    account: link.accountId ? await accountRefOf(db, link.accountId) : null,
    instrument: link.instrumentId ? await instrumentRefOf(db, link.instrumentId) : null,
  };
  return { ...ref, ...nOf((await linksOf(db, link.goalId)).filter((l) => l.accountId === link.accountId && l.instrumentId === link.instrumentId), id) };
}

export async function resolveGoalLink(db: Db, ref: GoalLinkRef): Promise<Resolved<GoalLink>> {
  const goal = await resolveGoal(db, ref.goal);
  if ("missing" in goal) return goal;
  const account = ref.account ? await resolveAccount(db, ref.account) : null;
  if (account && "missing" in account) return account;
  const inst = ref.instrument ? await resolveInstrument(db, ref.instrument) : null;
  if (inst && "missing" in inst) return inst;
  const accountId = account?.found.id ?? null;
  const instrumentId = inst?.found.id ?? null;
  return nth((await linksOf(db, goal.found.id)).filter((l) => l.accountId === accountId && l.instrumentId === instrumentId), ref.n, (count, number) =>
    count === 0 ? t("core.refs.missing.goalLink", { name: ref.goal.name }) : t("core.refs.missing.goalLinkFewer", { count, name: ref.goal.name, number }),
  );
}

async function fundEventsInOrder(db: Db): Promise<FundEventRow[]> {
  return db.select().from(fundEvents).orderBy(asc(fundEvents.createdAt), sql`rowid`);
}

/** What a fund event's texts name it by: its kind in words, its instrument, its account and its day. */
export function fundEventValues(ref: FundEventRef): { event: string; instrument: string; account: string; date: string } {
  return { event: fundEventWords(ref.kind), instrument: describeInstrument(ref.instrument), account: describeAccount(ref.account), date: ref.date };
}

export async function fundEventRefOf(db: Db, id: string): Promise<FundEventRef> {
  const all = await fundEventsInOrder(db);
  const e = all.find((x) => x.id === id);
  if (!e) throw new Error(t("core.errors.notFound.fundEvent"));
  const ref: FundEventRef = { account: await accountRefOf(db, e.accountId), instrument: await instrumentRefOf(db, e.instrumentId), date: e.date, kind: e.kind };
  return { ...ref, ...nOf(all.filter((x) => x.accountId === e.accountId && x.instrumentId === e.instrumentId && x.date === e.date && x.kind === e.kind), id) };
}

export async function resolveFundEvent(db: Db, ref: FundEventRef): Promise<Resolved<FundEventRow>> {
  const account = await resolveAccount(db, ref.account);
  if ("missing" in account) return account;
  const inst = await resolveInstrument(db, ref.instrument);
  if ("missing" in inst) return inst;
  const alike = (await fundEventsInOrder(db)).filter((x) => x.accountId === account.found.id && x.instrumentId === inst.found.id && x.date === ref.date && x.kind === ref.kind);
  return nth(alike, ref.n, (count, number) => (count === 0 ? t("core.refs.missing.fundEvent", { ...fundEventValues(ref) }) : t("core.refs.missing.fundEventFewer", { count, ...fundEventValues(ref), number })));
}

async function presetsInOrder(db: Db): Promise<ImportPreset[]> {
  return db.select().from(importPresets).orderBy(asc(importPresets.createdAt), sql`rowid`);
}

export async function presetRefOf(db: Db, id: string): Promise<PresetRef> {
  const all = await presetsInOrder(db);
  const p = all.find((x) => x.id === id);
  if (!p) throw new Error(t("core.errors.notFound.preset"));
  return { name: p.name, ...nOf(all.filter((x) => x.name === p.name), id) };
}

export async function resolvePreset(db: Db, ref: PresetRef): Promise<Resolved<ImportPreset>> {
  return nth((await presetsInOrder(db)).filter((x) => x.name === ref.name), ref.n, (count, number) =>
    count === 0 ? t("core.refs.missing.preset", { name: ref.name }) : t("core.refs.missing.presetFewer", { count, name: ref.name, number }),
  );
}

// -- To settle items ----------------------------------------------------------------------------------------------------------

export interface SettleKeys {
  /** The key a decision keeps: accounts, instruments and fund events as the results snapshot keys them, a ledger row as its LedgerRowRef. */
  (itemId: string): string;
  /** The key setup files saved before rows were keyed by their full ref (account, date, type and amount only), still read. */
  legacy(itemId: string): string;
}

/**
 * Rewrites the ids inside a To settle item's id so the same question gets the same key after a rebuild. A ledger row becomes its
 * whole `LedgerRowRef` (narration, instrument and its place among rows alike included), so two rows that share account, date,
 * type and amount keep apart; the rest is rewritten as the results snapshot does.
 */
export async function settleKeys(db: Db): Promise<SettleKeys> {
  const [as, is, txns, events, accountsOrdered, instrumentsOrdered] = await Promise.all([repo.listAccounts(db), repo.listInstruments(db), repo.allTransactions(db), repo.listFundEvents(db), accountsInOrder(db), instrumentsInOrder(db)]);
  const stable = stableKeys(as, is, txns, undefined, events).rewrite;
  const byId = new Map(txns.map((t) => [t.id, t]));
  const byAccount = new Map<string, Transaction[]>();
  for (const t of txns) byAccount.set(t.accountId, [...(byAccount.get(t.accountId) ?? []), t]);
  const refs = new Map<string, string>();
  const rowKey = (id: string): string | undefined => {
    const t = byId.get(id);
    if (!t) return undefined;
    let k = refs.get(id);
    if (k === undefined) {
      const account = accountsOrdered.find((a) => a.id === t.accountId);
      const inst = t.instrumentId ? instrumentsOrdered.find((i) => i.id === t.instrumentId) : undefined;
      const base = { tradeDate: t.tradeDate, type: t.type, amount: dec(t.amount), narration: t.narration ?? null };
      const ref: LedgerRowRef = {
        account: account ? accountRefFor(account, accountsOrdered) : { institution: "?", name: "?", type: "bank", currency: t.currency },
        ...base,
        instrument: inst ? instrumentRefFor(inst, instrumentsOrdered) : null,
        n: rowsAlike(byAccount.get(t.accountId) ?? [], base, t.instrumentId).findIndex((x) => x.id === t.id),
      };
      k = `row${JSON.stringify(ref)}`;
      refs.set(id, k);
    }
    return k;
  };
  const key = ((itemId: string): string => {
    // rows' ids out of the way first (a placeholder the snapshot rewrite leaves alone), then everything else, then the rows back
    const rows: string[] = [];
    const hold = (id: string): string | undefined => {
      const k = rowKey(id);
      if (k === undefined) return undefined;
      rows.push(k);
      return `\u0000${rows.length - 1}\u0000`;
    };
    const held = itemId
      .split(":")
      .map((seg) => hold(seg) ?? seg.replace(UUID_RE, (id) => hold(id) ?? id))
      .join(":");
    return stable(held).replace(/\u0000(\d+)\u0000/g, (_, n: string) => rows[Number(n)]!);
  }) as SettleKeys;
  key.legacy = stable;
  return key;
}
