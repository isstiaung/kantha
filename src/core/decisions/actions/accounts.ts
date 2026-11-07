// Accounts: create, edit (closing included), delete with everything in it.

import type { Account } from "@/core/db/schema";
import { deleteAccountWithData } from "@/core/importers/commit";
import { writeOffOnClose, removeCloseWriteOff } from "@/core/importers/opening";
import * as repo from "@/core/repo";
import { accountRefOf, accountsInCreationOrder, describeAccount, need, resolveAccount, type AccountRef } from "../refs";
import { accountsNamedIn, noAccounts, defineAction } from "../registry";
import { changedFields } from "./fields";

export const accountCreate = defineAction({
  kind: "account.create",
  retry: true,
  accounts: noAccounts,
  async apply(db, p: repo.AccountInput, ctx): Promise<Account> {
    // on a replay the account may be here already (made again by hand, or by an import's own step): the nth replayed creation
    // of an account takes the nth exactly alike (institution, name, type, currency) in creation order, so two alike made on
    // purpose stay two
    if (ctx.replay) {
      const key = sameAccount(p);
      const alike = (await accountsInCreationOrder(db)).filter((a) => sameAccount(a) === key);
      const before = (await repo.listDecisions(db)).filter((d) => d.kind === "account.create" && d.status === "applied" && sameAccount(d.payload as unknown as repo.AccountInput) === key).length;
      const existing = alike[before];
      // an import may have made it first under its guide's spelling ("Wint Wealth" for "WintWealth"): it takes the user's
      if (existing) return existing.institution === p.institution && existing.name === p.name ? existing : repo.updateAccount(db, existing.id, { institution: p.institution, name: p.name });
    }
    return repo.createAccount(db, p);
  },
  describe: (p) => `Create account ${describeAccount(p)}`,
});

// spacing, case and punctuation aside: "Wint Wealth" and "WintWealth" are one institution
const spelling = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
const sameAccount = (a: Pick<repo.AccountInput, "institution" | "name" | "type" | "currency">): string => JSON.stringify([spelling(a.institution), spelling(a.name), a.type, a.currency]);

type AccountUpdate = { account: AccountRef; patch: Partial<repo.AccountInput> };

export const accountUpdate = defineAction({
  kind: "account.update",
  retry: true,
  accounts: accountsNamedIn,
  // closing writes the balance off: a ledger row
  ledger: true,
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
    // reopened, or closed on another day: the old write-off goes; a closed account takes it again below for its day
    if ("status" in p.patch || "closedAt" in p.patch) await removeCloseWriteOff(db, id);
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
  accounts: accountsNamedIn,
  ledger: true,
  prepare: async (db, input: { id: string }): Promise<{ account: AccountRef }> => ({ account: await accountRefOf(db, input.id) }),
  apply: async (db, p: { account: AccountRef }) => deleteAccountWithData(db, need(await resolveAccount(db, p.account)).id),
  describe: (p) => `Delete account ${describeAccount(p.account)} and its data`,
});
