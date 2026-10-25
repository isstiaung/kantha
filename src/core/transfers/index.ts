// Transfer matching against the database: suggestions, confirm/unlink, rejections, auto-confirm.
// Pure TS over the drizzle `Db`; no Tauri/DOM.

import { and, eq, inArray, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transactions, transferLinks, type Account, type Transaction, type TransferLink } from "@/core/db/schema";
import { FxIndex } from "@/core/engine/market";
import { addDays, nowIso, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import {
  AUTO_CONFIRM_SCORE,
  DEFAULT_FX_TOLERANCE_PCT,
  DEFAULT_MAX_DAYS,
  isInflowLeg,
  isOutflowLeg,
  penaliseAmbiguity,
  pickDisjoint,
  scorePair,
  type TransferSuggestion,
} from "./match";

export * from "./match";

/** Settings key holding user-rejected pairs as `[fromTxnId, toTxnId][]`. */
export const REJECTED_SETTINGS_KEY = "transfers.rejected";

export interface SuggestOptions {
  /** Maximum calendar-day gap between the legs, either direction. Default 3. */
  maxDays?: number;
  /** Allowed deviation from the fx_rates-implied amount for cross-currency pairs. Default 1.5. */
  fxTolerancePct?: number;
  /** Only consider pairs where at least one leg is dated on/after this; keeps post-import runs cheap. */
  since?: IsoDate;
}

export interface TransferLinkView {
  link: TransferLink;
  out: Transaction;
  in: Transaction;
}

type RejectedPair = [string, string];

function pairKey(fromTxnId: string, toTxnId: string): string {
  return `${fromTxnId}|${toTxnId}`;
}

export async function listRejectedPairs(db: Db): Promise<RejectedPair[]> {
  const raw = await repo.getSetting<unknown>(db, REJECTED_SETTINGS_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.filter((p): p is RejectedPair => Array.isArray(p) && p.length === 2 && typeof p[0] === "string" && typeof p[1] === "string");
}

/** Remember that these two legs are not a transfer; `suggestTransfers` will not propose them again. */
export async function rejectSuggestion(db: Db, fromTxnId: string, toTxnId: string): Promise<void> {
  const current = await listRejectedPairs(db);
  if (current.some(([f, t]) => f === fromTxnId && t === toTxnId)) return;
  await repo.setSetting(db, REJECTED_SETTINGS_KEY, [...current, [fromTxnId, toTxnId]]);
}

export async function unrejectSuggestion(db: Db, fromTxnId: string, toTxnId: string): Promise<void> {
  const current = await listRejectedPairs(db);
  await repo.setSetting(
    db,
    REJECTED_SETTINGS_KEY,
    current.filter(([f, t]) => !(f === fromTxnId && t === toTxnId)),
  );
}

export async function listTransferLinks(db: Db): Promise<TransferLinkView[]> {
  const links = await db.select().from(transferLinks);
  if (links.length === 0) return [];
  const ids = [...new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]))];
  const txns = new Map<string, Transaction>();
  const CHUNK = 400;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const rows = await db.select().from(transactions).where(inArray(transactions.id, ids.slice(i, i + CHUNK)));
    for (const r of rows) txns.set(r.id, r);
  }
  const out: TransferLinkView[] = [];
  for (const link of links) {
    const o = txns.get(link.outTxnId);
    const i = txns.get(link.inTxnId);
    if (o && i) out.push({ link, out: o, in: i });
  }
  out.sort((a, b) => b.out.tradeDate.localeCompare(a.out.tradeDate) || b.link.createdAt.localeCompare(a.link.createdAt));
  return out;
}

/** Candidate outflow/inflow pairs not yet linked, rejected or classed internal, best first. */
export async function suggestTransfers(db: Db, opts: SuggestOptions = {}): Promise<TransferSuggestion[]> {
  const maxDays = opts.maxDays ?? DEFAULT_MAX_DAYS;
  const fxTolerancePct = opts.fxTolerancePct ?? DEFAULT_FX_TOLERANCE_PCT;

  const [accounts, txns, fxRates, links, rejected] = await Promise.all([
    repo.listAccounts(db),
    repo.allTransactions(db),
    repo.allFxRates(db),
    db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks),
    listRejectedPairs(db),
  ]);
  const accountById = new Map<string, Account>(accounts.map((a) => [a.id, a]));
  const linked = new Set<string>();
  for (const l of links) {
    linked.add(l.outTxnId);
    linked.add(l.inTxnId);
  }
  const rejectedKeys = new Set(rejected.map(([f, t]) => pairKey(f, t)));
  const fx = new FxIndex(fxRates);

  const eligible = (t: Transaction) => !linked.has(t.id) && t.flowClass !== "internal" && accountById.has(t.accountId);
  const outs = txns.filter((t) => isOutflowLeg(t) && eligible(t));
  const insByDate = new Map<IsoDate, Transaction[]>();
  for (const t of txns) {
    if (!isInflowLeg(t) || !eligible(t)) continue;
    const list = insByDate.get(t.tradeDate);
    if (list) list.push(t);
    else insByDate.set(t.tradeDate, [t]);
  }

  const suggestions: TransferSuggestion[] = [];
  for (const out of outs) {
    const fromAccount = accountById.get(out.accountId)!;
    for (let d = -maxDays; d <= maxDays; d++) {
      const date = d === 0 ? out.tradeDate : addDays(out.tradeDate, d);
      const candidates = insByDate.get(date);
      if (!candidates) continue;
      for (const inn of candidates) {
        if (opts.since !== undefined && out.tradeDate < opts.since && inn.tradeDate < opts.since) continue;
        if (rejectedKeys.has(pairKey(out.id, inn.id))) continue;
        const toAccount = accountById.get(inn.accountId)!;
        const s = scorePair(out, inn, fromAccount, toAccount, fx, { maxDays, fxTolerancePct });
        if (s) suggestions.push(s);
      }
    }
  }
  return penaliseAmbiguity(suggestions);
}

export interface ConfirmTransferInput {
  fromTxnId: string;
  toTxnId: string;
  /** Free text stored on the link itself. */
  note?: string;
  /** Defaults to "manual". Auto-confirm passes "high". */
  confidence?: "high" | "medium" | "low" | "manual";
}

/** Write a transfer_links row and mark both legs `flowClass = "internal"` so they drop out of income/outflow. */
export async function confirmTransfer(db: Db, input: ConfirmTransferInput): Promise<TransferLink> {
  if (input.fromTxnId === input.toTxnId) throw new Error("A transfer needs two different transactions");
  const [from, to] = await Promise.all([repo.getTransaction(db, input.fromTxnId), repo.getTransaction(db, input.toTxnId)]);
  if (!from) throw new Error(`Outflow transaction ${input.fromTxnId} not found`);
  if (!to) throw new Error(`Inflow transaction ${input.toTxnId} not found`);
  if (from.accountId === to.accountId) throw new Error("Both legs are in the same account");

  const existing = await db
    .select({ id: transferLinks.id })
    .from(transferLinks)
    .where(
      or(
        inArray(transferLinks.outTxnId, [from.id, to.id]),
        inArray(transferLinks.inTxnId, [from.id, to.id]),
      ),
    );
  if (existing.length > 0) throw new Error("One of these transactions is already part of a transfer link");

  const id = repo.newId();
  const now = nowIso();
  await db.insert(transferLinks).values({
    id,
    outTxnId: from.id,
    inTxnId: to.id,
    confidence: input.confidence ?? "manual",
    confirmed: true,
    note: input.note?.trim() ? input.note.trim() : null,
    createdAt: now,
  });
  await db.update(transactions).set({ flowClass: "internal" }).where(inArray(transactions.id, [from.id, to.id]));
  // A confirmed link supersedes any earlier rejection of the same pair.
  await unrejectSuggestion(db, from.id, to.id);
  return (await db.query.transferLinks.findFirst({ where: eq(transferLinks.id, id) }))!;
}

/**
 * Remove a link. Both legs lose `flowClass = "internal"` (set to null, since the pre-link class is
 * not recorded); narration rules or the user can reclassify them.
 */
export async function unlinkTransfer(db: Db, linkId: string): Promise<void> {
  const link = await db.query.transferLinks.findFirst({ where: eq(transferLinks.id, linkId) });
  if (!link) return;
  await db.delete(transferLinks).where(eq(transferLinks.id, linkId));
  await db
    .update(transactions)
    .set({ flowClass: null })
    .where(and(inArray(transactions.id, [link.outTxnId, link.inTxnId]), eq(transactions.flowClass, "internal")));
}

export interface AutoConfirmOptions extends SuggestOptions {
  /** Default AUTO_CONFIRM_SCORE (0.9). */
  minScore?: number;
}

export interface AutoConfirmResult {
  linked: { link: TransferLink; suggestion: TransferSuggestion }[];
  /** Suggestions that cleared the score bar but shared a leg with a better pair. */
  skippedAmbiguous: number;
}

/** Link every high-confidence pair, best first, never reusing a leg. */
export async function autoConfirm(db: Db, opts: AutoConfirmOptions = {}): Promise<AutoConfirmResult> {
  const minScore = opts.minScore ?? AUTO_CONFIRM_SCORE;
  const suggestions = await suggestTransfers(db, opts);
  const picked = pickDisjoint(suggestions, minScore);
  const aboveBar = suggestions.filter((s) => s.score >= minScore).length;
  const linked: AutoConfirmResult["linked"] = [];
  for (const s of picked) {
    const link = await confirmTransfer(db, { fromTxnId: s.from.id, toTxnId: s.to.id, confidence: "high" });
    linked.push({ link, suggestion: s });
  }
  return { linked, skippedAmbiguous: aboveBar - picked.length };
}
