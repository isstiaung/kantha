// Transfers: Create all and Confirm all replay as the action (today's rules); a pair confirmed, kept, rejected or unlinked
// names both legs. Created counterparts are followed by the broker reconstructions that stand on their cash.

import { eq, and } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type TransferLink } from "@/core/db/schema";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import * as repo from "@/core/repo";
import { autoConfirm, confirmTransfer, keepTransferLink, mirrorAll, mirrorTransfer, rejectSuggestion, unlinkTransfer } from "@/core/transfers";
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
  ledger: true,
  async apply(db, p: Options) {
    const n = await mirrorAll(db, p);
    if (n > 0) await rebuildBrokers(db);
    return n;
  },
  describe: () => "Transfers: create the other side of every one-sided transfer",
});

export const transfersAutoConfirm = defineAction({
  kind: "transfers.autoConfirm",
  ledger: true,
  apply: (db, p: Options & { minScore: number }) => autoConfirm(db, p),
  describe: (p) => `Transfers: confirm every pair scoring ${p.minScore} or more`,
});

export const transferMirror = defineAction({
  kind: "transfer.mirror",
  ledger: true,
  prepare: async (db, input: { legId: string; toAccountId: string }): Promise<{ leg: LedgerRowRef; to: AccountRef }> => ({ leg: await ledgerRowRefOf(db, input.legId), to: await accountRefOf(db, input.toAccountId) }),
  async apply(db, p: { leg: LedgerRowRef; to: AccountRef }) {
    const link = await mirrorTransfer(db, need(await resolveLedgerRow(db, p.leg)).id, need(await resolveAccount(db, p.to)).id);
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
  apply: async (db, p: Pair & { note: string | null }) => confirmTransfer(db, { ...(await legs(db, p)), ...(p.note ? { note: p.note } : {}), reviewed: true }),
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
  ledger: true,
  prepare: (db, input: { fromTxnId: string; toTxnId: string }): Promise<Pair> => pairOf(db, input.fromTxnId, input.toTxnId),
  async apply(db, p: Pair) {
    const { fromTxnId, toTxnId } = await legs(db, p);
    await rejectSuggestion(db, fromTxnId, toTxnId);
  },
  describe: (p) => `Transfers: not a transfer, ${describePair(p)}`,
});

export const transferUnlink = defineAction({
  kind: "transfer.unlink",
  ledger: true,
  prepare: (db, input: { linkId: string }): Promise<Pair> => pairOfLink(db, input.linkId),
  apply: async (db, p: Pair) => unlinkTransfer(db, (await linkOf(db, p)).id),
  describe: (p) => `Transfers: unlink ${describePair(p)}`,
});
