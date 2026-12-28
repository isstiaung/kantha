// The mark an import leaves while it is not finished, so that one cut off (the app closed or force quit) is undone or finished
// on the next open (finishImports.ts). One setting, written before the import's first row and changed as it goes on:
//   writing:  an import whose rows are still going in, with what it found of the account, to put back
//   removing: imports being taken out, by hand or because a file replaces them. One a file replaces stays here once it is out,
//             until that file (or the one taken out) is in: until then the app says which file to import again
//   rebuilding: accounts whose holdings are being worked out again (holdings/reconstruct.ts): the earlier ones go first
//   due:      accounts whose files are in and whose follow-up steps have not all run
// Deleting all data takes the mark with it. The caller holds the ledger lock, so at most one import is being written.

import type { Db } from "@/core/db/drizzle";
import type { Transaction, TransferLink } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import type { TransactionType } from "@/core/model/enums";
import * as repo from "@/core/repo";

export const UNFINISHED_IMPORTS_KEY = "imports.unfinished";

/** What an import changes outside its own rows, as it found it: the account's identifiers, its plugs, its created other sides and their links. */
export interface AccountBefore {
  identifiers: Record<string, string> | null;
  plugs: Transaction[];
  mirrors: Transaction[];
  mirrorLinks: TransferLink[];
}

/** A statement file, by its bytes, and the name to call it by. */
export interface FileNamed {
  sha256: string;
  filename: string;
}

export interface RemovedImport extends FileNamed {
  batchId: string;
  accountId: string | null;
  source: string;
  /** Deposits and bonds whose rows go with it: valued again afterwards. */
  holdings: string[];
  /** Other accounts whose rows stand on its rows: worked out again without them. Not in a mark written by an older version. */
  others?: string[];
  /** The file it makes way for; null when it was deleted by hand. */
  replacedBy: FileNamed | null;
  /** Whether it is out, with everything that follows from that. */
  out: boolean;
}

/** What the user changed of a row worked out from the reports: kept for the row that takes its place. Amounts are text. */
export interface KeptEdit {
  hash: string;
  type: TransactionType;
  amount: string;
  quantity: string | null;
  price: string | null;
  notes: string | null;
}

export interface UnfinishedImports {
  writing: { batchId: string; accountId: string; before: AccountBefore } | null;
  removing: RemovedImport[];
  rebuilding: { accountId: string; previous: KeptEdit[] }[];
  due: string[];
}

const DECIMALS = ["quantity", "price", "amount", "fees", "taxes", "fxRateToInr"] as const;

/** A row kept in the setting has its amounts as text: decimals again. */
function revived(row: Transaction): Transaction {
  const out: Record<string, unknown> = { ...row };
  for (const k of DECIMALS) if (out[k] !== null && out[k] !== undefined) out[k] = D(out[k] as string);
  return out as unknown as Transaction;
}

export async function unfinishedImports(db: Db): Promise<UnfinishedImports> {
  const s = (await repo.getSetting<Partial<UnfinishedImports>>(db, UNFINISHED_IMPORTS_KEY)) ?? {};
  const w = s.writing ?? null;
  return {
    writing: w ? { ...w, before: { ...w.before, plugs: w.before.plugs.map(revived), mirrors: w.before.mirrors.map(revived) } } : null,
    removing: s.removing ?? [],
    rebuilding: s.rebuilding ?? [],
    due: s.due ?? [],
  };
}

async function change(db: Db, next: (u: UnfinishedImports) => UnfinishedImports): Promise<void> {
  await repo.setSetting(db, UNFINISHED_IMPORTS_KEY, next(await unfinishedImports(db)));
}

const withDue = (u: UnfinishedImports, accountId: string | null): string[] => (accountId === null || u.due.includes(accountId) ? u.due : [...u.due, accountId]);

/** Before the import's first row is written. */
export function markWriting(db: Db, writing: NonNullable<UnfinishedImports["writing"]>): Promise<void> {
  return change(db, (u) => ({ ...u, writing }));
}

/** Whether an import that was taken out is no longer missed, now that this file is in the account: it replaced it, or is the same file. */
const madeGood = (r: RemovedImport, accountId: string, sha256: string) => r.out && r.accountId === accountId && (r.sha256 === sha256 || r.replacedBy?.sha256 === sha256);

/** The import could not be written and is undone. */
export function markUndone(db: Db, batchId: string): Promise<void> {
  return change(db, (u) => ({ ...u, writing: u.writing?.batchId === batchId ? null : u.writing }));
}

/** The import is whole; in one write with the account its follow-up steps are due for, if they are the caller's to run. */
export function markWritten(db: Db, w: { batchId: string; accountId: string; sha256: string; followUpsDue: boolean }): Promise<void> {
  return change(db, (u) => ({
    ...u,
    writing: u.writing?.batchId === w.batchId ? null : u.writing,
    removing: u.removing.filter((r) => !madeGood(r, w.accountId, w.sha256)),
    due: withDue(u, w.followUpsDue ? w.accountId : null),
  }));
}

/** Before anything of the import is taken out. */
export function markRemoving(db: Db, going: Omit<RemovedImport, "out">): Promise<void> {
  return change(db, (u) => ({
    ...u,
    // one deleted by hand that is out has been written in the journal since: nothing is left to finish
    removing: [...u.removing.filter((r) => r.batchId !== going.batchId && !(r.out && r.replacedBy === null)), { ...going, out: false }],
  }));
}

/** It is out; `due`: the account whose follow-up steps run after it, if any. */
export function markRemoved(db: Db, batchId: string, due: string | null = null): Promise<void> {
  return change(db, (u) => ({ ...u, removing: u.removing.map((r) => (r.batchId === batchId ? { ...r, out: true } : r)), due: withDue(u, due) }));
}

/** Everything in the file is in the account through other imports: what it replaced is not missed. */
export async function markCovered(db: Db, accountId: string, sha256: string): Promise<void> {
  if (!(await unfinishedImports(db)).removing.some((r) => madeGood(r, accountId, sha256))) return;
  await change(db, (u) => ({ ...u, removing: u.removing.filter((r) => !madeGood(r, accountId, sha256)) }));
}

/** Forget these: finished, or the user leaves them as they are. */
export function forgetRemoved(db: Db, batchIds: readonly string[]): Promise<void> {
  return change(db, (u) => ({ ...u, removing: u.removing.filter((r) => !batchIds.includes(r.batchId)) }));
}

/** The account is deleted: none of its files is missed, and nothing is due for it. */
export async function forgetAccount(db: Db, accountId: string): Promise<void> {
  const u = await unfinishedImports(db);
  if (!u.due.includes(accountId) && !u.removing.some((r) => r.accountId === accountId) && !u.rebuilding.some((r) => r.accountId === accountId)) return;
  await change(db, (n) => ({ ...n, due: n.due.filter((id) => id !== accountId), removing: n.removing.filter((r) => r.accountId !== accountId), rebuilding: n.rebuilding.filter((r) => r.accountId !== accountId) }));
}

/** Imports taken out for a file that never went in: what they held is missing until one of the two is imported. */
export async function leftOut(db: Db): Promise<(RemovedImport & { replacedBy: FileNamed })[]> {
  return (await unfinishedImports(db)).removing.filter((r): r is RemovedImport & { replacedBy: FileNamed } => r.out && r.replacedBy !== null);
}

/** Before the holdings worked out for the account are taken out to be worked out again. */
export function markRebuilding(db: Db, accountId: string, previous: KeptEdit[]): Promise<void> {
  return change(db, (u) => ({ ...u, rebuilding: [...u.rebuilding.filter((r) => r.accountId !== accountId), { accountId, previous }] }));
}

export function markRebuilt(db: Db, accountId: string): Promise<void> {
  return change(db, (u) => ({ ...u, rebuilding: u.rebuilding.filter((r) => r.accountId !== accountId) }));
}

/** Every step after these accounts' imports has run. */
export async function markFollowed(db: Db, accountIds: Iterable<string>): Promise<void> {
  const done = new Set(accountIds);
  if (!(await unfinishedImports(db)).due.some((id) => done.has(id))) return;
  await change(db, (u) => ({ ...u, due: u.due.filter((id) => !done.has(id)) }));
}
