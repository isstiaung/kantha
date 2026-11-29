// Transfers: Create all and Confirm all replay as the action (today's rules); a pair confirmed, kept, rejected or unlinked
// names both legs. Created counterparts are followed by the broker reconstructions that stand on their cash.

import { eq, and, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Transaction, type TransferLink } from "@/core/db/schema";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { resizeAdjustments, trackedFrom } from "@/core/importers/opening";
import * as repo from "@/core/repo";
import { autoConfirm, classifyReversals, confirmTransfer, declineMirror, linkInKindPurchases, declinePair, isKeptLink, keepTransferLink, mirrorAll, mirrorTransfer, rejectSuggestion, undeclineMirror, undeclinePair, unlinkTransfer } from "@/core/transfers";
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
  if (!link) throw new Error("That transfer link is gone");
  return pairOf(db, link.outTxnId, link.inTxnId);
}

async function linkOf(db: Db, p: Pair): Promise<TransferLink> {
  const { fromTxnId, toTxnId } = await legs(db, p);
  const link = await db.query.transferLinks.findFirst({ where: and(eq(transferLinks.outTxnId, fromTxnId), eq(transferLinks.inTxnId, toTxnId)) });
  if (!link) throw new TargetNotFound(`No transfer link from ${describeRow(p.from)} to ${describeRow(p.to)}`);
  return link;
}

const describePair = (p: Pair) => `${describeRow(p.from)} → ${describeRow(p.to)}`;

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
  describe: () => "Transfers: create the other side of every one-sided transfer",
});

export const transfersAutoConfirm = defineAction({
  kind: "transfers.autoConfirm",
  retry: true,
  ledger: true,
  async apply(db, p: Options & { minScore: number }) {
    await classifyReversals(db);
    return autoConfirm(db, p);
  },
  describe: (p) => `Transfers: confirm every pair scoring ${p.minScore} or more`,
});

const isMirror = (t: Transaction | undefined): boolean => !!(t?.raw as Record<string, unknown> | null | undefined)?.mirrorOf;

/** A created other side goes; its account's statement-gap adjustments and closing write-off are sized again without it. */
async function deleteMirror(db: Db, mirror: Transaction): Promise<void> {
  await repo.deleteTransaction(db, mirror.id);
  await resizeAdjustments(db, mirror.accountId, mirror.tradeDate);
}

/**
 * Before a pair chosen by hand is linked: what the app linked by itself after an import (Confirm all, Create all) gives way to
 * it. A leg's link that Confirm all made and nobody kept is undone; a created counterpart it is linked to goes with its link.
 * A link made or kept by hand stays, and confirming then fails as it always did. Returns the link when it is this very pair.
 */
async function clearAppLinks(db: Db, fromTxnId: string, toTxnId: string): Promise<TransferLink | null> {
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
    } else if (link.confidence === "high" && !(await isKeptLink(db, link))) await unlinkTransfer(db, link.id);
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
    const legId = leg.id;
    const to = need(await resolveAccount(db, p.to));
    const toId = to.id;
    // an account started from a statement balance shows nothing of the money that moved before that day: said, not undone later
    const from = trackedFrom(to);
    if (from !== null && leg.tradeDate < from) throw new Error(`${to.institution} · ${to.name} starts on ${from}, from its first statement balance entered here; money that moved before that day is not counted in it`);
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
    const link = await mirrorTransfer(db, legId, toId);
    await rebuildBrokers(db);
    return link;
  },
  describe: (p) => `Transfers: create the other side of ${describeRow(p.leg)} in ${describeAccount(p.to)}`,
});

export const transferConfirm = defineAction({
  kind: "transfer.confirm",
  ledger: true,
  prepare: async (db, input: { fromTxnId: string; toTxnId: string; note?: string }): Promise<Pair & { note: string | null }> => ({ ...(await pairOf(db, input.fromTxnId, input.toTxnId)), note: input.note ?? null }),
  // a pair confirmed one by one was looked at: never listed as doubtful
  async apply(db, p: Pair & { note: string | null }) {
    const { fromTxnId, toTxnId } = await legs(db, p);
    const same = await clearAppLinks(db, fromTxnId, toTxnId);
    // linked already by the app: now looked at, so kept as a confirm by hand keeps it
    if (same) {
      await keepTransferLink(db, same.id);
      return same;
    }
    // linked by hand: an earlier unlink of this pair is taken back
    await undeclinePair(db, fromTxnId, toTxnId);
    return confirmTransfer(db, { fromTxnId, toTxnId, ...(p.note ? { note: p.note } : {}), reviewed: true });
  },
  describe: (p) => `Transfers: confirm ${describePair(p)}`,
});

export const transferKeep = defineAction({
  kind: "transfer.keep",
  ledger: true,
  prepare: (db, input: { linkId: string }): Promise<Pair> => pairOfLink(db, input.linkId),
  apply: async (db, p: Pair) => keepTransferLink(db, (await linkOf(db, p)).id),
  describe: (p) => `Transfers: keep ${describePair(p)}`,
});

export const transferReject = defineAction({
  kind: "transfer.reject",
  retry: true,
  ledger: true,
  prepare: (db, input: { fromTxnId: string; toTxnId: string }): Promise<Pair> => pairOf(db, input.fromTxnId, input.toTxnId),
  async apply(db, p: Pair) {
    const { fromTxnId, toTxnId } = await legs(db, p);
    // a pair the app linked after an import (Confirm all runs there now) that the user, on an older journal, rejected before
    // it was ever linked: not a transfer is not a transfer, so the link goes with it
    const linked = await db.query.transferLinks.findFirst({ where: and(eq(transferLinks.outTxnId, fromTxnId), eq(transferLinks.inTxnId, toTxnId)) });
    if (linked) await unlinkTransfer(db, linked.id);
    await rejectSuggestion(db, fromTxnId, toTxnId);
  },
  describe: (p) => `Transfers: not a transfer, ${describePair(p)}`,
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
  describe: (p) => `Transfers: unlink ${describePair(p)}`,
});
