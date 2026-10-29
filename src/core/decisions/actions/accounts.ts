// Accounts: create, edit (closing included), delete with everything in it.

import type { Account } from "@/core/db/schema";
import { deleteAccountWithData } from "@/core/importers/commit";
import { writeOffOnClose } from "@/core/importers/opening";
import * as repo from "@/core/repo";
import { accountRefOf, describeAccount, need, resolveAccount, type AccountRef } from "../refs";
import { defineAction } from "../registry";
import { changedFields } from "./fields";

export const accountCreate = defineAction({
  kind: "account.create",
  apply: (db, p: repo.AccountInput): Promise<Account> => repo.createAccount(db, p),
  describe: (p) => `Create account ${describeAccount(p)}`,
});

type AccountUpdate = { account: AccountRef; patch: Partial<repo.AccountInput> };

export const accountUpdate = defineAction({
  kind: "account.update",
  async prepare(db, input: { id: string; patch: Partial<repo.AccountInput> }): Promise<AccountUpdate> {
    const current = await repo.getAccount(db, input.id);
    if (!current) throw new Error("Account not found");
    return { account: await accountRefOf(db, input.id), patch: changedFields(current, input.patch) };
  },
  async apply(db, p: AccountUpdate, ctx) {
    const id = need(await resolveAccount(db, p.account)).id;
    let account = await repo.updateAccount(db, id, p.patch);
    // an account closed on a date ends at zero: the balance still on the ledger that day is written off; a closing date
    // that has passed closes it whatever the status says
    let writtenOff: Awaited<ReturnType<typeof writeOffOnClose>> = null;
    const closedAt = account.closedAt;
    if (closedAt && (account.status === "closed" || closedAt <= ctx.today)) {
      if (account.status !== "closed") account = await repo.updateAccount(db, id, { status: "closed" });
      writtenOff = await writeOffOnClose(db, id, closedAt);
    }
    return { account, writtenOff };
  },
  describe: (p) => `Edit account ${describeAccount(p.account)}${Object.keys(p.patch).length ? `: ${Object.keys(p.patch).join(", ")}` : ""}`,
});

export const accountDelete = defineAction({
  kind: "account.delete",
  ledger: true,
  prepare: async (db, input: { id: string }): Promise<{ account: AccountRef }> => ({ account: await accountRefOf(db, input.id) }),
  apply: async (db, p: { account: AccountRef }) => deleteAccountWithData(db, need(await resolveAccount(db, p.account)).id),
  describe: (p) => `Delete account ${describeAccount(p.account)} and its data`,
});
