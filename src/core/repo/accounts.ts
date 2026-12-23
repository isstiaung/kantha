import { eq, asc, count } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { accounts, transactions, type Account, type NewAccount } from "@/core/db/schema";
import { nowIso } from "@/core/model/dates";
import { t } from "@/strings";
import { newId } from "./ids";

export type AccountInput = Omit<NewAccount, "id" | "createdAt" | "updatedAt">;

export async function listAccounts(db: Db): Promise<Account[]> {
  return db.select().from(accounts).orderBy(asc(accounts.institution), asc(accounts.name));
}

export async function getAccount(db: Db, id: string): Promise<Account | undefined> {
  return db.query.accounts.findFirst({ where: eq(accounts.id, id) });
}

export async function createAccount(db: Db, input: AccountInput): Promise<Account> {
  const now = nowIso();
  const row: NewAccount = { ...input, id: newId(), createdAt: now, updatedAt: now };
  await db.insert(accounts).values(row);
  return (await getAccount(db, row.id))!;
}

export async function updateAccount(db: Db, id: string, patch: Partial<AccountInput>): Promise<Account> {
  await db
    .update(accounts)
    .set({ ...patch, updatedAt: nowIso() })
    .where(eq(accounts.id, id));
  return (await getAccount(db, id))!;
}

/** Deletes only when no transactions reference the account. */
export async function deleteAccount(db: Db, id: string): Promise<void> {
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(transactions).where(eq(transactions.accountId, id));
  if (n > 0) throw new Error(t("core.errors.accountHasTransactions", { count: n }));
  await db.delete(accounts).where(eq(accounts.id, id));
}
