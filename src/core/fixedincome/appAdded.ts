// Deposits the app added by itself after an import (Add all with the app's values, afterImport.ts): remembered with what the
// adoption changed, so that a decision of the user's about the same deposit wins over it. A replayed "Add" with the values the
// user typed, or "Ignore", finds the deposit already added with the app's assumed values and no decision behind it: the app's
// adoption is undone (its holdings and the rows it wrote go, the bank's rows are as imported again) and the decision applies.
// A hand edit of the holding makes it the user's: it is forgotten here and never undone.

import { eq, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Transaction } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import type { TransactionType } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { releaseDepositPayouts } from "./payouts";
import type { AdoptResult, DepositCandidate } from "./scan";
import { t } from "@/strings";

/** Settings key holding the deposits the app added by itself. */
export const APP_ADDED_DEPOSITS_KEY = "deposits.appAdded";

export interface AppAddedDeposit {
  accountId: string;
  /** The deposit numbers booked (a renewal into another number: both). */
  references: string[];
  /** The holdings the adoption created. */
  instruments: string[];
  /** The bank's rows it retyped, as they were before. */
  rows: { id: string; type: TransactionType; quantity: string | null; price: string | null }[];
  /** Rows it wrote (a renewal's handover, the later terms' bookings). */
  created: string[];
}

export async function listAppAddedDeposits(db: Db): Promise<AppAddedDeposit[]> {
  const raw = await repo.getSetting<unknown>(db, APP_ADDED_DEPOSITS_KEY);
  return Array.isArray(raw) ? (raw as AppAddedDeposit[]).filter((e) => e && typeof e.accountId === "string" && Array.isArray(e.instruments)) : [];
}

const save = (db: Db, list: AppAddedDeposit[]) => repo.setSetting(db, APP_ADDED_DEPOSITS_KEY, list);

function chain(r: AdoptResult | undefined): string[] {
  return r ? [r.instrument.id, ...chain(r.partner)] : [];
}

/**
 * Remember an adoption the app made by itself: `before` is the ledger and `instrumentsBefore` the instruments as they were
 * just before it. One that took a holding already there (a deposit summary's printed terms) is not remembered: the
 * bank's own terms are not the app's assumption.
 */
export async function recordAppAddedDeposit(db: Db, c: Pick<DepositCandidate, "accountId" | "reference">, partner: Pick<DepositCandidate, "reference"> | undefined, before: readonly Transaction[], instrumentsBefore: ReadonlySet<string>, result: AdoptResult): Promise<void> {
  const instruments = chain(result);
  if (instruments.some((id) => instrumentsBefore.has(id))) return;
  const beforeById = new Map(before.map((t) => [t.id, t]));
  const entry: AppAddedDeposit = { accountId: c.accountId, references: [c.reference, ...(partner ? [partner.reference] : [])], instruments, rows: [], created: [] };
  for (const id of instruments) {
    for (const t of (await repo.listTransactions(db, { instrumentId: id }, { limit: 1_000_000, offset: 0 })).rows) {
      const was = beforeById.get(t.id);
      if (!was) entry.created.push(t.id);
      else if (was.instrumentId === null) entry.rows.push({ id: t.id, type: was.type, quantity: was.quantity?.toFixed() ?? null, price: was.price?.toFixed() ?? null });
    }
  }
  await save(db, [...(await listAppAddedDeposits(db)), entry]);
}

/** The app's own adoption of this deposit, when it still holds the deposit's rows; undefined when a person added it. */
export async function appAddedDepositOf(db: Db, c: Pick<DepositCandidate, "accountId" | "reference" | "bookings">): Promise<AppAddedDeposit | undefined> {
  const holding = new Set(c.bookings.map((t) => t.instrumentId).filter((id): id is string => id !== null));
  return (await listAppAddedDeposits(db)).find((e) => e.accountId === c.accountId && e.references.includes(c.reference) && e.instruments.some((id) => holding.has(id)));
}

/** A person took the holding over (edited its terms, closed it by hand): never undone as the app's. */
export async function forgetAppAddedDeposit(db: Db, instrumentId: string): Promise<void> {
  const list = await listAppAddedDeposits(db);
  const next = list.filter((e) => !e.instruments.includes(instrumentId));
  if (next.length !== list.length) await save(db, next);
}

/** What an imported row was before a deposit took it, when that was not remembered (a late instalment linked since). */
function asImported(t: Transaction): TransactionType {
  if (t.type === "BUY") return "WITHDRAWAL";
  if (t.type === "INTEREST") return "INTEREST";
  return "DEPOSIT";
}

/**
 * Undo the app's adoption: the rows it wrote and its holdings go, the bank's rows are as imported again. Returns why it cannot
 * be undone (a row entered by hand, a checkpoint or valuation on the holding: a decision stands behind it), null when done.
 */
export async function undoAppAddedDeposit(db: Db, entry: AppAddedDeposit): Promise<string | null> {
  const created = new Set(entry.created);
  const was = new Map(entry.rows.map((r) => [r.id, r]));
  const held: Transaction[] = [];
  for (const id of entry.instruments) {
    // the bank credits typed as its interest are the bank's own rows: plain deposits again
    await releaseDepositPayouts(db, id);
    const blockers = await repo.instrumentDeleteBlockers(db, id, { exceptTransactions: true });
    if (blockers.length > 0) return t("fixedincome.adoptProblem.holdingHas", { blockers: blockers.join(", ") });
    held.push(...(await repo.listTransactions(db, { instrumentId: id }, { limit: 1_000_000, offset: 0 })).rows);
  }
  if (held.some((row) => !created.has(row.id) && row.importBatchId === null)) return t("fixedincome.adoptProblem.handTransaction");
  for (const t of held) {
    if (created.has(t.id)) {
      await db.delete(transferLinks).where(or(eq(transferLinks.outTxnId, t.id), eq(transferLinks.inTxnId, t.id)));
      await repo.deleteTransaction(db, t.id);
      continue;
    }
    const w = was.get(t.id);
    await repo.updateTransaction(db, t.id, { type: w?.type ?? asImported(t), instrumentId: null, quantity: w?.quantity ? D(w.quantity) : null, price: w?.price ? D(w.price) : null });
  }
  for (const id of entry.instruments) await repo.deleteInstrument(db, id);
  await save(db, (await listAppAddedDeposits(db)).filter((e) => !e.instruments.some((id) => entry.instruments.includes(id))));
  return null;
}
