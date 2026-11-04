// To settle and Reconcile. An item is named by its id with the ids in it rewritten as the results snapshot does;
// a replay finds today's item with that key. Applying a suggestion re-derives it from the data as it stands (the action);
// an acceptance keeps its reason and the day the list was read for.

import type { Db } from "@/core/db/drizzle";
import { reconstructHoldings } from "@/core/holdings/reconstruct";
import { adjustToStatementCheckpoints } from "@/core/importers/opening";
import type { IsoDate } from "@/core/model/dates";
import { acceptItem, applySuggestion, openItems, reopenItem, type OpenItem } from "@/core/settle";
import { loadAccepted } from "@/core/settle/state";
import { accountRefOf, describeAccount, need, resolveAccount, settleKeys, TargetNotFound, type AccountRef, type SettleItemRef } from "../refs";
import { accountsNamedIn, defineAction } from "../registry";

const itemRefOf = async (db: Db, item: Pick<OpenItem, "id" | "title">): Promise<SettleItemRef> => ({ key: (await settleKeys(db))(item.id), title: item.title });

/** The item the list shows for `asOf` under that key. */
async function itemOf(db: Db, ref: SettleItemRef, asOf: IsoDate): Promise<OpenItem> {
  const key = await settleKeys(db);
  const item = (await openItems(db, asOf)).find((i) => key(i.id) === ref.key);
  if (!item) throw new TargetNotFound(`No open item "${ref.title}" on ${asOf}`);
  return item;
}

export const settleApply = defineAction({
  kind: "settle.apply",
  ledger: true,
  prepare: async (db, input: { item: OpenItem; asOf: IsoDate }): Promise<{ item: SettleItemRef; asOf: IsoDate }> => ({ item: await itemRefOf(db, input.item), asOf: input.asOf }),
  async apply(db, p: { item: SettleItemRef; asOf: IsoDate }) {
    const item = await itemOf(db, p.item, p.asOf);
    if (!item.suggestion) throw new TargetNotFound(`"${p.item.title}" has no suggestion to apply any more`);
    return applySuggestion(db, item.suggestion);
  },
  describe: (p) => `To settle: apply the suggestion on "${p.item.title}"`,
});

type Accept = { item: SettleItemRef; reason: string; asOf: IsoDate };

export const settleAccept = defineAction({
  kind: "settle.accept",
  prepare: async (db, input: { item: OpenItem; reason: string; asOf: IsoDate }): Promise<Accept> => ({ item: await itemRefOf(db, input.item), reason: input.reason, asOf: input.asOf }),
  apply: async (db, p: Accept) => acceptItem(db, await itemOf(db, p.item, p.asOf), p.reason, p.asOf),
  describe: (p) => `To settle: accept "${p.item.title}" (${p.reason})`,
});

export const settleReopen = defineAction({
  kind: "settle.reopen",
  async prepare(db, input: { id: string }): Promise<{ item: SettleItemRef }> {
    const a = (await loadAccepted(db))[input.id];
    return { item: await itemRefOf(db, { id: input.id, title: a?.title ?? input.id }) };
  },
  async apply(db, p: { item: SettleItemRef }) {
    const key = await settleKeys(db);
    const id = Object.keys(await loadAccepted(db)).find((k) => key(k) === p.item.key);
    if (!id) throw new TargetNotFound(`"${p.item.title}" is not accepted`);
    await reopenItem(db, id);
  },
  describe: (p) => `To settle: reopen "${p.item.title}"`,
});

const accountAction = <K extends string, R>(kind: K, what: string, run: (db: Db, accountId: string) => Promise<R>) =>
  defineAction({
    kind,
    ledger: true,
    accounts: accountsNamedIn,
    prepare: async (db, input: { accountId: string }): Promise<{ account: AccountRef }> => ({ account: await accountRefOf(db, input.accountId) }),
    apply: async (db, p: { account: AccountRef }) => run(db, need(await resolveAccount(db, p.account)).id),
    describe: (p) => `Reconcile: ${what} ${describeAccount(p.account)}`,
  });

export const reconcileAdjust = accountAction("reconcile.adjustToStatement", "book the statement's balances in", adjustToStatementCheckpoints);
export const reconcileReconstruct = accountAction("reconcile.reconstruct", "reconstruct the holdings of", (db, id) => reconstructHoldings(db, id));
