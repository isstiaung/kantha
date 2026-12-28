// The mark an import leaves while it is not finished, so that one cut off (the app closed or force quit) is undone or finished
// on the next open (finishImports.ts). One setting, written before the import's first row and changed as it goes on:
//   writing:  an import whose rows are still going in, with what it found of the account, to put back
//   removing: earlier imports being taken out because a file replaces them
//   due:      accounts whose files are in and whose follow-up steps have not all run
// Deleting all data takes the mark with it. The caller holds the ledger lock, so at most one import is being written.

import type { Db } from "@/core/db/drizzle";
import type { Transaction, TransferLink } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";

export const UNFINISHED_IMPORTS_KEY = "imports.unfinished";

/** What an import changes outside its own rows, as it found it: the account's identifiers, its plugs, its created other sides and their links. */
export interface AccountBefore {
  identifiers: Record<string, string> | null;
  plugs: Transaction[];
  mirrors: Transaction[];
  mirrorLinks: TransferLink[];
}

export interface UnfinishedImports {
  writing: { batchId: string; accountId: string; source: string; before: AccountBefore } | null;
  removing: { batchId: string; accountId: string | null }[];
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

/** The import is whole, or undone; in one write with the account its follow-up steps are due for, if they are. */
export function markWritten(db: Db, batchId: string, due: string | null): Promise<void> {
  return change(db, (u) => ({
    ...u,
    writing: u.writing?.batchId === batchId ? null : u.writing,
    due: withDue(u, due),
  }));
}

export function markRemoving(db: Db, batchId: string, accountId: string | null): Promise<void> {
  return change(db, (u) => ({ ...u, removing: [...u.removing.filter((r) => r.batchId !== batchId), { batchId, accountId }] }));
}

/** The earlier import is out; `due` as for `markWritten`. */
export function markRemoved(db: Db, batchId: string, due: string | null = null): Promise<void> {
  return change(db, (u) => ({ ...u, removing: u.removing.filter((r) => r.batchId !== batchId), due: withDue(u, due) }));
}

/** Every step after these accounts' imports has run. */
export async function markFollowed(db: Db, accountIds: Iterable<string>): Promise<void> {
  const done = new Set(accountIds);
  if (!(await unfinishedImports(db)).due.some((id) => done.has(id))) return;
  await change(db, (u) => ({ ...u, due: u.due.filter((id) => !done.has(id)) }));
}
