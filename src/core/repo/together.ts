// An instrument and what is entered with it in one form, written in one step: all of it or none, so that a save that fails
// leaves nothing behind for the next one to double.

import { eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "@/core/db/drizzle";
import { accounts, instruments, transactions, type Account, type Instrument, type NewTransaction, type Price, type Transaction } from "@/core/db/schema";
import { nowIso } from "@/core/model/dates";
import { getAccount, type AccountInput } from "./accounts";
import { newId } from "./ids";
import { getInstrument, type InstrumentInput } from "./instruments";
import { pricesUpsert } from "./market";
import { getTransaction, type TransactionInput } from "./transactions";

/** A price as entered with its instrument. */
export type OwnPrice = Omit<Price, "instrumentId">;

async function writeAll(db: Db, steps: BatchItem<"sqlite">[]): Promise<void> {
  const [first, ...rest] = steps;
  if (first) await db.batch([first, ...rest]);
}

const priceSteps = (db: Db, instrumentId: string, own: readonly OwnPrice[]) => (own.length > 0 ? [pricesUpsert(db, own.map((p) => ({ ...p, instrumentId })))] : []);

export async function createInstrumentWith(db: Db, instrument: InstrumentInput, own: { rows?: readonly Omit<TransactionInput, "instrumentId">[]; prices?: readonly OwnPrice[] }): Promise<{ instrument: Instrument; rows: Transaction[] }> {
  const now = nowIso();
  const id = newId();
  const rows: NewTransaction[] = (own.rows ?? []).map((r) => ({ ...r, instrumentId: id, id: newId(), createdAt: now }));
  await writeAll(db, [
    db.insert(instruments).values({ ...instrument, id, createdAt: now, updatedAt: now }),
    ...rows.map((r) => db.insert(transactions).values(r)),
    ...priceSteps(db, id, own.prices ?? []),
  ]);
  return { instrument: (await getInstrument(db, id))!, rows: await Promise.all(rows.map(async (r) => (await getTransaction(db, r.id))!)) };
}

/** An account made for one holding (a property): the account, the instrument, the row that brings it in and its prices. */
export async function createAccountWithHolding(
  db: Db,
  p: { account: AccountInput; instrument: InstrumentInput; row: Omit<TransactionInput, "accountId" | "instrumentId">; prices: readonly OwnPrice[] },
): Promise<{ account: Account; instrument: Instrument }> {
  const now = nowIso();
  const [accountId, instrumentId] = [newId(), newId()];
  await writeAll(db, [
    db.insert(accounts).values({ ...p.account, id: accountId, createdAt: now, updatedAt: now }),
    db.insert(instruments).values({ ...p.instrument, id: instrumentId, createdAt: now, updatedAt: now }),
    db.insert(transactions).values({ ...p.row, accountId, instrumentId, id: newId(), createdAt: now }),
    ...priceSteps(db, instrumentId, p.prices),
  ]);
  return { account: (await getAccount(db, accountId))!, instrument: (await getInstrument(db, instrumentId))! };
}

export async function updateInstrumentWith(db: Db, id: string, patch: Partial<InstrumentInput>, prices: readonly OwnPrice[]): Promise<Instrument> {
  await writeAll(db, [db.update(instruments).set({ ...patch, updatedAt: nowIso() }).where(eq(instruments.id, id)), ...priceSteps(db, id, prices)]);
  return (await getInstrument(db, id))!;
}

/** A row entered with a price of its instrument. */
export async function createTransactionWith(db: Db, input: TransactionInput & { instrumentId: string }, prices: readonly OwnPrice[]): Promise<Transaction> {
  const id = newId();
  await writeAll(db, [db.insert(transactions).values({ ...input, id, createdAt: nowIso() }), ...priceSteps(db, input.instrumentId, prices)]);
  return (await getTransaction(db, id))!;
}

/** A row changed with a price of its instrument. */
export async function updateTransactionWith(db: Db, row: { id: string; instrumentId: string }, patch: Partial<TransactionInput>, prices: readonly OwnPrice[]): Promise<Transaction> {
  const changed = Object.values(patch).some((v) => v !== undefined);
  await writeAll(db, [...(changed ? [db.update(transactions).set(patch).where(eq(transactions.id, row.id))] : []), ...priceSteps(db, row.instrumentId, prices)]);
  return (await getTransaction(db, row.id))!;
}
