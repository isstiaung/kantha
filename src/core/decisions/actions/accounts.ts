// Accounts: create, edit (closing included), delete with everything in it.

import type { Account } from "@/core/db/schema";
import { attributeInterestPaidToBank, holdingsOfRows, revalueAfterDeletion } from "@/core/fixedincome/payouts";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { linkOvernightFoliosWithBroker, linkPensionContributionsWithBank } from "@/core/holdings/settlement";
import { deleteAccountWithData } from "@/core/importers/commit";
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
import { accountsNamedIn, noAccounts, defineAction } from "../registry";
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
      const before = (await repo.listDecisions(db)).filter((d) => d.kind === "account.create" && d.status === "applied" && sameAccount(d.payload as unknown as repo.AccountInput) === key).length;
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
  async apply(db, p: { account: AccountRef; standing?: "goes" }) {
    const accountId = need(await resolveAccount(db, p.account)).id;
    // deposits and bonds whose rows (their bank credits included) go with the account: valued again afterwards
    const all = await repo.allTransactions(db);
    const going = new Set(all.filter((t) => t.accountId === accountId).map((t) => t.id));
    const standing = p.standing === "goes" ? all.filter((t) => t.accountId !== accountId && ["standsOn", "mirrorOf", "paidOutBy"].some((k) => going.has(String((t.raw as Record<string, unknown> | null)?.[k])))) : [];
    const holdings = await holdingsOfRows(db, [...all.filter((t) => t.accountId === accountId), ...standing]);
    const result = await deleteAccountWithData(db, accountId, { keepStanding: p.standing !== "goes" });
    // a broker's holdings stand on its cash
    for (const id of new Set(standing.map((t) => t.accountId))) if ((await repo.getAccount(db, id))?.type === "broker") await reconstructAfterLedgerChange(db, id);
    // a pairing one side of which went with the account is undone now, not on the next open
    for (const brokerId of (await linkOvernightFoliosWithBroker(db)).accounts) await reconstructAfterLedgerChange(db, brokerId);
    await linkPensionContributionsWithBank(db);
    // a deposit or bond held there is gone with its rows: the bank credits typed as its interest are what the bank printed again
    await attributeInterestPaidToBank(db);
    await revalueAfterDeletion(db, holdings);
    return result;
  },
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
