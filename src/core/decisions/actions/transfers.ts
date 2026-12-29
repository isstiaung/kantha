// Transfers: Create all and Confirm all replay as the action (today's rules); a pair confirmed, kept, rejected or unlinked
// names both legs. Created counterparts are followed by the broker reconstructions that stand on their cash.

import { eq, and, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Transaction, type TransferLink } from "@/core/db/schema";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { resizeAdjustments, trackedFrom } from "@/core/importers/opening";
import * as repo from "@/core/repo";
import { autoConfirm, classifyReversals, confirmTransfer, declineMirror, linkInKindPurchases, declinePair, isCreatedSide as isMirror, isKeptLink, keepTransferLink, linkMadeBy, mirrorAll, mirrorTransfer, rejectSuggestion, undeclineMirror, undeclinePair, unlinkTransfer } from "@/core/transfers";
import { remittanceOf } from "@/core/transfers/remittanceText";
import type { Account } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { wordList } from "@/core/model/labels";
import { t } from "@/strings";
import { accountRefOf, describeAccount, describeRow, ledgerRowRefOf, need, resolveAccount, resolveLedgerRow, TargetNotFound, type AccountRef, type LedgerRowRef } from "../refs";
import { defineAction } from "../registry";

/** The Transfers page's matching options. */
type Options = { maxDays?: number; fxTolerancePct?: number };
/** A transfer's two legs: the money leaving, and arriving. */
type Pair = { from: LedgerRowRef; to: LedgerRowRef };

/** A broker's holdings are reconstructed against its cash: the other sides created change it. */
async function rebuildBrokers(db: Db): Promise<void> {
  for (const a of await repo.listAccounts(db)) if (a.type === "broker") await reconstructAfterLedgerChange(db, a.id);
}

const pairOf = async (db: Db, fromTxnId: string, toTxnId: string): Promise<Pair> => ({ from: await ledgerRowRefOf(db, fromTxnId), to: await ledgerRowRefOf(db, toTxnId) });

async function legs(db: Db, p: Pair): Promise<{ fromTxnId: string; toTxnId: string }> {
  return { fromTxnId: need(await resolveLedgerRow(db, p.from)).id, toTxnId: need(await resolveLedgerRow(db, p.to)).id };
}

async function pairOfLink(db: Db, linkId: string): Promise<Pair> {
  const link = await db.query.transferLinks.findFirst({ where: eq(transferLinks.id, linkId) });
  if (!link) throw new Error(t("core.errors.notFound.link"));
  return pairOf(db, link.outTxnId, link.inTxnId);
}

async function linkOf(db: Db, p: Pair): Promise<TransferLink> {
  const { fromTxnId, toTxnId } = await legs(db, p);
  const link = await db.query.transferLinks.findFirst({ where: and(eq(transferLinks.outTxnId, fromTxnId), eq(transferLinks.inTxnId, toTxnId)) });
  if (!link) throw new TargetNotFound(t("core.refs.missing.link", { ...pairValues(p) }));
  return link;
}

/** What a transfer's texts name it by: the transaction the money leaves by, and the one it arrives by. */
const pairValues = (p: Pair) => ({ from: describeRow(p.from), to: describeRow(p.to) });

export const transfersMirrorAll = defineAction({
  kind: "transfers.mirrorAll",
  retry: true,
  ledger: true,
  async apply(db, p: Options) {
    // as after an import: reversals and platform purchases are settled before any other side is created
    await classifyReversals(db);
    await linkInKindPurchases(db);
    const n = await mirrorAll(db, p);
    if (n > 0) await rebuildBrokers(db);
    return n;
  },
  describe: () => t("core.decisions.transfersOtherSideAll"),
});

export const transfersAutoConfirm = defineAction({
  kind: "transfers.autoConfirm",
  retry: true,
  ledger: true,
  async apply(db, p: Options & { minScore: number }) {
    await classifyReversals(db);
    return autoConfirm(db, p);
  },
  describe: (p) => t("core.decisions.transfersLinkAll", { score: p.minScore }),
});

/** A created other side goes; its account's statement-gap adjustments and closing write-off are sized again without it. */
async function deleteMirror(db: Db, mirror: Transaction): Promise<void> {
  await repo.deleteTransaction(db, mirror.id);
  await resizeAdjustments(db, mirror.accountId, mirror.tradeDate);
}

/**
 * Before a pair chosen by hand is linked: what the app linked by itself after an import (Confirm all, Create all) gives way to
 * it. A leg's link that the app made (Confirm all, or a statement's row taking over a created side) and nobody kept is undone; a created counterpart it is linked to goes with its link.
 * A link made or kept by hand stays, and confirming then fails as it always did. Returns the link when it is this very pair.
 */
export async function clearAppLinks(db: Db, fromTxnId: string, toTxnId: string): Promise<TransferLink | null> {
  for (const id of [fromTxnId, toTxnId]) {
    const link = await db.query.transferLinks.findFirst({ where: or(eq(transferLinks.outTxnId, id), eq(transferLinks.inTxnId, id)) });
    if (!link) continue;
    if (link.outTxnId === fromTxnId && link.inTxnId === toTxnId) return link;
    const otherId = link.outTxnId === id ? link.inTxnId : link.outTxnId;
    const other = await repo.getTransaction(db, otherId);
    if (isMirror(other)) {
      await unlinkTransfer(db, link.id);
      await deleteMirror(db, other!);
      // a broker's holdings stand on its cash
      if ((await repo.getAccount(db, other!.accountId))?.type === "broker") await reconstructAfterLedgerChange(db, other!.accountId);
    } else if (linkMadeBy(link, false) === "app" && !(await isKeptLink(db, link))) await unlinkTransfer(db, link.id);
  }
  return null;
}

export const transferMirror = defineAction({
  kind: "transfer.mirror",
  retry: true,
  ledger: true,
  prepare: async (db, input: { legId: string; toAccountId: string }): Promise<{ leg: LedgerRowRef; to: AccountRef }> => ({ leg: await ledgerRowRefOf(db, input.legId), to: await accountRefOf(db, input.toAccountId) }),
  async apply(db, p: { leg: LedgerRowRef; to: AccountRef }) {
    const leg = need(await resolveLedgerRow(db, p.leg));
    const to = need(await resolveAccount(db, p.to));
    // the row is made, then its link: one without the other would be money counted twice
    return repo.allOrNothing(db, () => createOtherSide(db, leg, to));
  },
  describe: (p) => t("core.decisions.transferOtherSide", { transaction: describeRow(p.leg), account: describeAccount(p.to) }),
});

/**
 * A pair from an older version's journal, whose arriving leg was the deposit the app then made from a bank's outward
 * remittance by itself. That deposit is now made only on the owner's word, so it is not there to be found: the pair is the
 * remittance and the account it was confirmed (or rejected) for, when the bank row is still a remittance of that money.
 */
async function remittancePair(db: Db, p: Pair): Promise<{ leg: Transaction; to: Account } | null> {
  if (p.to.type !== "DEPOSIT" || !("missing" in (await resolveLedgerRow(db, p.to)))) return null;
  const from = await resolveLedgerRow(db, p.from);
  const to = await resolveAccount(db, p.to.account);
  if ("missing" in from || "missing" in to) return null;
  const r = remittanceOf(from.found);
  if (!r || r.currency !== to.found.currency || !r.amount.eq(D(p.to.amount)) || from.found.tradeDate !== p.to.tradeDate) return null;
  return { leg: from.found, to: to.found };
}

/** The other side of a leg in an account, created on the owner's word (`transfer.mirror`): the link it stands on. */
async function createOtherSide(db: Db, leg: Transaction, to: Account): Promise<TransferLink> {
  const legId = leg.id;
  const toId = to.id;
  // an account started from a statement balance shows nothing of the money that moved before that day: said, not undone later
  const from = trackedFrom(to);
  if (from !== null && leg.tradeDate < from) throw new Error(t("core.errors.accountStartsLater", { account: `${to.institution} · ${to.name}`, date: from }));
  // created already (Create all runs after each import): the same other side, not a second one; created in another account
  // (the app's guess from the narration), it gives way to the account chosen here, and Create all does not put it back there
  const existing = await db.query.transferLinks.findFirst({ where: or(eq(transferLinks.outTxnId, legId), eq(transferLinks.inTxnId, legId)) });
  if (existing) {
    const other = await repo.getTransaction(db, existing.outTxnId === legId ? existing.inTxnId : existing.outTxnId);
    if (isMirror(other) && other!.accountId === toId) return existing;
    if (isMirror(other)) {
      await unlinkTransfer(db, existing.id);
      await deleteMirror(db, other!);
      await declineMirror(db, legId, other!.accountId);
    }
  }
  await undeclineMirror(db, legId, toId);
  const link = await mirrorTransfer(db, legId, toId, { madeBy: "you" });
  await rebuildBrokers(db);
  return link;
}

/**
 * "None of these": the money of this leg did not reach any of these accounts (a remittance sent to someone else). Each
 * is declined for it, so it is never offered there again, and an other side already created in one of them goes.
 */
export const transferDecline = defineAction({
  kind: "transfer.decline",
  ledger: true,
  prepare: async (db, input: { legId: string; accountIds: string[] }): Promise<{ leg: LedgerRowRef; accounts: AccountRef[] }> => ({
    leg: await ledgerRowRefOf(db, input.legId),
    accounts: await Promise.all(input.accountIds.map((id) => accountRefOf(db, id))),
  }),
  async apply(db, p: { leg: LedgerRowRef; accounts: AccountRef[] }) {
    const leg = need(await resolveLedgerRow(db, p.leg));
    for (const ref of p.accounts) {
      const r = await resolveAccount(db, ref);
      if ("missing" in r) continue;
      const link = await db.query.transferLinks.findFirst({ where: or(eq(transferLinks.outTxnId, leg.id), eq(transferLinks.inTxnId, leg.id)) });
      const other = link ? await repo.getTransaction(db, link.outTxnId === leg.id ? link.inTxnId : link.outTxnId) : undefined;
      if (link && isMirror(other) && other!.accountId === r.found.id) {
        await unlinkTransfer(db, link.id);
        await deleteMirror(db, other!);
        if (r.found.type === "broker") await reconstructAfterLedgerChange(db, r.found.id);
      }
      await declineMirror(db, leg.id, r.found.id);
    }
  },
  describe: (p) => t("core.decisions.transferNoneOf", { transaction: describeRow(p.leg), accounts: wordList(p.accounts.map(describeAccount)) }),
});

export const transferConfirm = defineAction({
  kind: "transfer.confirm",
  ledger: true,
  prepare: async (db, input: { fromTxnId: string; toTxnId: string; note?: string }): Promise<Pair & { note: string | null }> => ({ ...(await pairOf(db, input.fromTxnId, input.toTxnId)), note: input.note ?? null }),
  // a pair confirmed one by one was looked at: never listed as doubtful
  async apply(db, p: Pair & { note: string | null }) {
    // an older journal's confirmation of the deposit the app made from a remittance: the deposit made now, on that word
    const remitted = await remittancePair(db, p);
    if (remitted) return createOtherSide(db, remitted.leg, remitted.to);
    const { fromTxnId, toTxnId } = await legs(db, p);
    const same = await clearAppLinks(db, fromTxnId, toTxnId);
    // linked already by the app: now looked at, so kept as a confirm by hand keeps it
    if (same) {
      await keepTransferLink(db, same.id);
      return same;
    }
    // linked by hand: an earlier unlink of this pair is taken back
    await undeclinePair(db, fromTxnId, toTxnId);
    return confirmTransfer(db, { fromTxnId, toTxnId, madeBy: "you", ...(p.note ? { note: p.note } : {}), reviewed: true });
  },
  describe: (p) => t("core.decisions.transferLink", { ...pairValues(p) }),
});

export const transferKeep = defineAction({
  kind: "transfer.keep",
  ledger: true,
  prepare: (db, input: { linkId: string }): Promise<Pair> => pairOfLink(db, input.linkId),
  apply: async (db, p: Pair) => keepTransferLink(db, (await linkOf(db, p)).id),
  describe: (p) => t("core.decisions.transferKeep", { ...pairValues(p) }),
});

export const transferReject = defineAction({
  kind: "transfer.reject",
  retry: true,
  ledger: true,
  prepare: (db, input: { fromTxnId: string; toTxnId: string }): Promise<Pair> => pairOf(db, input.fromTxnId, input.toTxnId),
  async apply(db, p: Pair) {
    // an older journal's rejection of the deposit the app made from a remittance: the money did not go there
    const remitted = await remittancePair(db, p);
    if (remitted) return declineMirror(db, remitted.leg.id, remitted.to.id);
    const { fromTxnId, toTxnId } = await legs(db, p);
    // a pair the app linked after an import (Confirm all runs there now) that the user, on an older journal, rejected before
    // it was ever linked: not a transfer is not a transfer, so the link goes with it
    const linked = await db.query.transferLinks.findFirst({ where: and(eq(transferLinks.outTxnId, fromTxnId), eq(transferLinks.inTxnId, toTxnId)) });
    if (linked) await unlinkTransfer(db, linked.id);
    await rejectSuggestion(db, fromTxnId, toTxnId);
  },
  describe: (p) => t("core.decisions.transferNot", { ...pairValues(p) }),
});

export const transferUnlink = defineAction({
  kind: "transfer.unlink",
  ledger: true,
  prepare: (db, input: { linkId: string }): Promise<Pair> => pairOfLink(db, input.linkId),
  // undone by hand: the next Confirm all (after every import) does not link the pair again, nor is it suggested again
  async apply(db, p: Pair) {
    const link = await linkOf(db, p);
    // a created other side stands only on its link: unlinked, it goes, and Create all does not put it back there
    const [o, i] = await Promise.all([repo.getTransaction(db, link.outTxnId), repo.getTransaction(db, link.inTxnId)]);
    const mirror = isMirror(i) ? i : isMirror(o) ? o : undefined;
    await unlinkTransfer(db, link.id);
    if (mirror) {
      const leg = mirror.id === link.inTxnId ? link.outTxnId : link.inTxnId;
      await deleteMirror(db, mirror);
      await declineMirror(db, leg, mirror.accountId);
      if ((await repo.getAccount(db, mirror.accountId))?.type === "broker") await reconstructAfterLedgerChange(db, mirror.accountId);
    } else await declinePair(db, link.outTxnId, link.inTxnId);
  },
  describe: (p) => t("core.decisions.transferUnlink", { ...pairValues(p) }),
});
