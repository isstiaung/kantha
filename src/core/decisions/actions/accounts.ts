// Accounts: create, edit (closing included), delete with everything in it.

import type { Account } from "@/core/db/schema";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { deleteAccountByHand } from "@/core/importers/deleteAccount";
import { recordStatementBalance, writeOffOnClose, removeCloseWriteOff } from "@/core/importers/opening";
import { dropMirrorsAfterClosing, dropMirrorsDisprovedByStatements } from "@/core/transfers";
import { closeState } from "@/core/model/closeState";
import { D } from "@/core/model/decimal";
import { today, type IsoDate } from "@/core/model/dates";
import { fieldList } from "@/core/model/labels";
import * as repo from "@/core/repo";
import { t, type StringKey } from "@/strings";
import { money } from "@/strings/format";
import { accountRefOf, accountsInCreationOrder, describeAccount, need, resolveAccount, type AccountRef } from "../refs";
import { ACCOUNT_WITH_HOLDING_KINDS, accountsNamedIn, noAccounts, defineAction } from "../registry";
import { changedFields } from "./fields";

/** An account's fields as an edit's line names them. */
const ACCOUNT_FIELD: Record<string, StringKey> = {
  name: "core.fields.account.name",
  institution: "core.fields.account.institution",
  type: "core.fields.account.type",
  currency: "core.fields.account.currency",
  country: "core.fields.account.country",
  status: "core.fields.account.status",
  openedAt: "core.fields.account.openedAt",
  closedAt: "core.fields.account.closedAt",
  identifiers: "core.fields.account.identifiers",
  notes: "core.fields.account.notes",
};

export const accountCreate = defineAction({
  kind: "account.create",
  retry: true,
  accounts: noAccounts,
  // made with a closing date that has passed: closed from the start, not from the next time the app opens. Written into the
  // decision, so an older one replays as it was made
  prepare: async (_db, p: repo.AccountInput): Promise<repo.AccountInput> => (closeState(p.status, p.closedAt, today()).k === "closed" ? { ...p, status: "closed" } : p),
  async apply(db, p: repo.AccountInput, ctx): Promise<Account> {
    // on a replay the account may be here already (made again by hand, or by an import's own step): the nth replayed creation
    // of an account takes the nth exactly alike (institution, name, type, currency) in creation order, so two alike made on
    // purpose stay two
    if (ctx.replay) {
      const key = sameAccount(p);
      const alike = (await accountsInCreationOrder(db)).filter((a) => sameAccount(a) === key);
      const before = accountsMade(await repo.listDecisions(db), key);
      const existing = alike[before];
      // an import may have made it first under its guide's spelling ("Wint Wealth" for "WintWealth"): it takes the user's
      if (existing) return existing.institution === p.institution && existing.name === p.name ? existing : repo.updateAccount(db, existing.id, { institution: p.institution, name: p.name });
    }
    return repo.createAccount(db, p);
  },
  describe: (p) => t("core.decisions.accountCreate", { account: describeAccount(p) }),
});

// spacing, case and punctuation aside: "Wint Wealth" and "WintWealth" are one institution
const spelling = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
export const sameAccount = (a: Pick<repo.AccountInput, "institution" | "name" | "type" | "currency">): string => JSON.stringify([spelling(a.institution), spelling(a.name), a.type, a.currency]);
/**
 * How many accounts alike (`key` of `sameAccount`) the applied decisions, in their order, have made and left there: on their own or
 * with their holding in them, less those deleted since, each under the name it has by now.
 */
export function accountsMade(decisions: readonly { kind: string; status: string; payload: unknown }[], key: string): number {
  const there: string[] = [];
  for (const d of decisions) {
    if (d.status !== "applied") continue;
    if (d.kind === "account.create") there.push(sameAccount(d.payload as repo.AccountInput));
    else if (ACCOUNT_WITH_HOLDING_KINDS.has(d.kind)) there.push(sameAccount((d.payload as { account: repo.AccountInput }).account));
    else if (d.kind === "account.delete" || d.kind === "account.update") {
      const { account, patch } = d.payload as { account: AccountRef; patch?: Partial<repo.AccountInput> };
      // one the import made is not among them
      const at = there.indexOf(sameAccount(account));
      if (at >= 0) there.splice(at, 1, ...(d.kind === "account.update" ? [sameAccount({ ...account, ...patch })] : []));
    }
  }
  return there.filter((k) => k === key).length;
}

type AccountUpdate = { account: AccountRef; patch: Partial<repo.AccountInput> };

export const accountUpdate = defineAction({
  kind: "account.update",
  retry: true,
  accounts: accountsNamedIn,
  // closing writes the balance off: a ledger row
  ledger: true,
  async prepare(db, input: { id: string; patch: Partial<repo.AccountInput> }): Promise<AccountUpdate> {
    const current = await repo.getAccount(db, input.id);
    if (!current) throw new Error(t("core.errors.notFound.account"));
    const patch = changedFields(current, input.patch);
    // reopened: a closing date that has passed goes with it, or it would close the account again. Written into the
    // decision, so an older one replays as it was made
    if (patch.status !== undefined && patch.status !== "closed" && patch.closedAt === undefined && closeState(patch.status, current.closedAt, today()).k === "closed") patch.closedAt = null;
    return { account: await accountRefOf(db, input.id), patch };
  },
  async apply(db, p: AccountUpdate, ctx) {
    const id = need(await resolveAccount(db, p.account)).id;
    let account = await repo.updateAccount(db, id, p.patch);
    // an account closed on a date ends at zero: the balance still on the ledger that day is written off; a closing date
    // that has passed closes it whatever the status says
    let writtenOff: Awaited<ReturnType<typeof writeOffOnClose>> = null;
    // reopened, or closed on another day: the old write-off goes; a closed account takes it again below for its day
    if ("status" in p.patch || "closedAt" in p.patch) await removeCloseWriteOff(db, id);
    const state = closeState(account.status, account.closedAt, ctx.today);
    if (state.k === "closed") {
      if (account.status !== "closed") account = await repo.updateAccount(db, id, { status: "closed" });
      // only when this edit is about the closing: a new name changes no money
      const dropped = "status" in p.patch || "closedAt" in p.patch ? await dropMirrorsAfterClosing(db, id) : 0;
      writtenOff = await writeOffOnClose(db, id, state.on);
      // a broker's holdings stand on its cash
      if (dropped > 0 && account.type === "broker") await reconstructAfterLedgerChange(db, id);
    }
    return { account, writtenOff };
  },
  describe: (p) => {
    const account = describeAccount(p.account);
    const changed = Object.keys(p.patch);
    return changed.length ? t("core.decisions.accountUpdate", { account, fields: fieldList(changed, ACCOUNT_FIELD) }) : t("core.decisions.accountUpdateNothing", { account });
  },
});

export const accountDelete = defineAction({
  kind: "account.delete",
  accounts: accountsNamedIn,
  ledger: true,
  /** `standing: "goes"`: what the app wrote elsewhere from the account's rows goes too. A decision from before it did says nothing, and replays as it was made. */
  prepare: async (db, input: { id: string }): Promise<{ account: AccountRef; standing?: "goes" }> => ({ account: await accountRefOf(db, input.id), standing: "goes" }),
  apply: async (db, p: { account: AccountRef; standing?: "goes" }, ctx) => deleteAccountByHand(db, need(await resolveAccount(db, p.account)).id, { keepStanding: p.standing !== "goes", recordedAt: ctx.recordedAt }),
  describe: (p) => t("core.decisions.accountDelete", { account: describeAccount(p.account) }),
});

type StatementBalance = { account: AccountRef; date: IsoDate; balance: string; trackFrom?: boolean };

/**
 * A statement balance entered by hand: a card started from its latest statement's amount owed, or any account brought
 * up to a balance its statement printed. Replays as entered; the other sides created before the account's first such day go.
 */
export const accountStatementBalance = defineAction({
  kind: "account.statementBalance",
  retry: true,
  accounts: accountsNamedIn,
  ledger: true,
  async prepare(db, input: { id: string; date: IsoDate; balance: string; trackFrom?: boolean }): Promise<StatementBalance> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new Error(t("core.errors.statementDate"));
    const balance = D(input.balance);
    if (!balance.isFinite()) throw new Error(t("core.errors.statementBalance"));
    return { account: await accountRefOf(db, input.id), date: input.date, balance: balance.toFixed(), ...(input.trackFrom ? { trackFrom: true } : {}) };
  },
  async apply(db, p: StatementBalance) {
    const id = need(await resolveAccount(db, p.account)).id;
    const adjusted = await recordStatementBalance(db, id, p.date, D(p.balance), { trackFrom: p.trackFrom === true });
    // money that moved before the account is tracked from is not its to show: the other sides the app created there go
    await dropMirrorsDisprovedByStatements(db, id);
    return adjusted;
  },
  describe: (p) => {
    const values = { account: describeAccount(p.account), date: p.date, balance: money(D(p.balance), p.account.currency) };
    return p.trackFrom ? t("core.decisions.statementBalanceStart", { ...values }) : t("core.decisions.statementBalance", { ...values });
  },
});
