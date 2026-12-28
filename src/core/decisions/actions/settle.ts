// To settle and Reconcile. An item is named by its id with the ids in it rewritten as the results snapshot does;
// a replay finds today's item with that key. Applying a suggestion re-derives it from the data as it stands (the action);
// an acceptance keeps its reason and the day the list was read for.
//
// The list is read for the day the decision was made when the user was looking at that day's list (the normal case), so a
// replay reads it for the decision's own day as well. A list shown for an earlier As-of is read for that day again, and when
// that past list no longer produces the item (a rule fixed since, a statement now in), the item is looked for in the
// decision's own day's list.

import type { Db } from "@/core/db/drizzle";
import { reconstructHoldings } from "@/core/holdings/reconstruct";
import { adjustToStatementCheckpoints } from "@/core/importers/opening";
import type { IsoDate } from "@/core/model/dates";
import { acceptItem, applySuggestion, openItems, reopenItem, type OpenItem } from "@/core/settle";
import { amountToKeep, loadAccepted, unitsToKeep, type AcceptedAmount } from "@/core/settle/state";
import { accountRefOf, describeAccount, need, NoLongerNeeded, resolveAccount, settleKeys, TargetNotFound, type AccountRef, type SettleItemRef } from "../refs";
import { accountsNamedIn, defineAction } from "../registry";
import { t, type StringKey } from "@/strings";

const itemRefOf = async (db: Db, item: Pick<OpenItem, "id" | "title">): Promise<SettleItemRef> => ({ key: (await settleKeys(db))(item.id), title: item.title });

/** The day whose list the decision reads: its own day when it was made looking at that day's list, else the As-of it was shown for. */
export function listDay(asOf: IsoDate, today: IsoDate): IsoDate {
  return asOf >= today ? today : asOf;
}

/** The item the list shows for `asOf` under that key; when an earlier As-of's list no longer has it, the one `today`'s list has. */
async function itemOf(db: Db, ref: SettleItemRef, asOf: IsoDate, today: IsoDate): Promise<OpenItem> {
  const key = await settleKeys(db);
  const matches = (i: OpenItem) => key(i.id) === ref.key || key.legacy(i.id) === ref.key;
  const day = listDay(asOf, today);
  const item = (await openItems(db, day)).find(matches) ?? (day !== today ? (await openItems(db, today)).find(matches) : undefined);
  // the data no longer raises it, on the decision's day or today: nothing is left to settle
  if (!item) throw new NoLongerNeeded(t("core.journal.noLongerNeeded", { title: ref.title }));
  return item;
}

export const settleApply = defineAction({
  kind: "settle.apply",
  retry: true,
  ledger: true,
  prepare: async (db, input: { item: OpenItem; asOf: IsoDate }): Promise<{ item: SettleItemRef; asOf: IsoDate }> => ({ item: await itemRefOf(db, input.item), asOf: input.asOf }),
  async apply(db, p: { item: SettleItemRef; asOf: IsoDate }, ctx) {
    const item = await itemOf(db, p.item, p.asOf, ctx.today);
    if (!item.suggestion) throw new TargetNotFound(t("core.refs.missing.suggestion", { title: p.item.title }));
    return applySuggestion(db, item.suggestion);
  },
  describe: (p) => t("core.decisions.settleApply", { title: p.item.title }),
});

/** `amount`: the money the item had when it was accepted, `units`: the units off (an older decision has neither, and accepts whatever the item has). */
type Accept = { item: SettleItemRef; reason: string; asOf: IsoDate; amount?: AcceptedAmount; units?: string };

export const settleAccept = defineAction({
  kind: "settle.accept",
  retry: true,
  prepare: async (db, input: { item: OpenItem; reason: string; asOf: IsoDate }): Promise<Accept> => {
    const amount = amountToKeep(input.item);
    const units = unitsToKeep(input.item);
    return { item: await itemRefOf(db, input.item), reason: input.reason, asOf: input.asOf, ...(amount ? { amount } : {}), ...(units ? { units } : {}) };
  },
  apply: async (db, p: Accept, ctx) => acceptItem(db, await itemOf(db, p.item, p.asOf, ctx.today), p.reason, listDay(p.asOf, ctx.today), p.amount, p.units),
  describe: (p) => t("core.decisions.settleAccept", { title: p.item.title, reason: p.reason }),
});

export const settleReopen = defineAction({
  kind: "settle.reopen",
  async prepare(db, input: { id: string }): Promise<{ item: SettleItemRef }> {
    const a = (await loadAccepted(db))[input.id];
    return { item: await itemRefOf(db, { id: input.id, title: a?.title ?? input.id }) };
  },
  async apply(db, p: { item: SettleItemRef }) {
    const key = await settleKeys(db);
    const id = Object.keys(await loadAccepted(db)).find((k) => key(k) === p.item.key || key.legacy(k) === p.item.key);
    // nothing is accepted under it: it is open already, or gone
    if (!id) throw new NoLongerNeeded(t("core.journal.noLongerNeeded", { title: p.item.title }));
    await reopenItem(db, id);
  },
  describe: (p) => t("core.decisions.settleReopen", { title: p.item.title }),
});

const accountAction = <K extends string, R>(kind: K, what: StringKey, run: (db: Db, accountId: string) => Promise<R>) =>
  defineAction({
    kind,
    ledger: true,
    accounts: accountsNamedIn,
    prepare: async (db, input: { accountId: string }): Promise<{ account: AccountRef }> => ({ account: await accountRefOf(db, input.accountId) }),
    apply: async (db, p: { account: AccountRef }) => run(db, need(await resolveAccount(db, p.account)).id),
    describe: (p) => t(what, { account: describeAccount(p.account) }),
  });

export const reconcileAdjust = accountAction("reconcile.adjustToStatement", "core.decisions.reconcileAdjust", adjustToStatementCheckpoints);
export const reconcileReconstruct = accountAction("reconcile.reconstruct", "core.decisions.reconcileReconstruct", (db, id) => reconstructHoldings(db, id));
