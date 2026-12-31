// Two questions the To settle list, the Sources page, the results snapshot and the dashboard all ask, each answered in one
// place: where a source stands, and where an item stands with the user. Pure: no DB, no DOM.

import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { DueStatus, SourceDue } from "./due";
import { movedSinceAccepted, type Acceptance } from "./state";
import type { OpenItem, PlanSource } from "./types";

/**
 * What the ledger holds of a source. "done": a statement of it, or what it holds, is in. "cash_only": its account holds
 * investments and only cash is in. "account_only": an account with nothing brought in. "none": no account. These words are
 * kept in what an accepted plan item rests on (OpenItem.basis), so they never change.
 */
export type SourceState = "done" | "account_only" | "cash_only" | "none";

/** Payments seen going to a source, by the words their narrations carry. */
export interface PaymentsSeen {
  out: Dec;
  count: number;
  first: IsoDate;
  last: IsoDate;
}

export interface SourceFacts {
  state: SourceState;
  seen?: PaymentsSeen | null;
  /** When its statements are next out, where that was worked out. */
  due?: SourceDue | null;
}

export type SourceStage =
  /** No account and no payment to it: something the app can import, not something left to do. */
  | { s: "unused" }
  /** No account, but money went to it. */
  | { s: "hinted"; out: Dec; count: number; first: IsoDate; last: IsoDate }
  | { s: "account_only" }
  | { s: "cash_only" }
  | { s: "in"; due: SourceDue | null };

/** Where a source stands. A source left out of the plan (`hidden`) is never pending. */
export function sourceStage(source: Pick<PlanSource, "hidden">, facts: SourceFacts): SourceStage {
  if (facts.state === "done") return { s: "in", due: facts.due ?? null };
  if (source.hidden) return { s: "unused" };
  if (facts.state !== "none") return { s: facts.state };
  const seen = facts.seen;
  return seen && seen.out.gt(0) ? { s: "hinted", out: seen.out, count: seen.count, first: seen.first, last: seen.last } : { s: "unused" };
}

/** Whether something of the source is still to import. */
export const isPending = (stage: SourceStage): boolean => stage.s === "hinted" || stage.s === "account_only" || stage.s === "cash_only";

const DUE_RANK: Record<DueStatus, number> = { overdue: 3, due: 2, up_to_date: 1, not_started: 0 };

/** The worst of several accounts' dues: overdue, due, up to date, nothing in yet; the one out first among equals. Null for none. */
export function worstDue<T extends { due: SourceDue }>(dues: readonly T[]): T | null {
  const sorted = [...dues].sort((a, b) => DUE_RANK[b.due.status] - DUE_RANK[a.due.status] || (a.due.nextDue ?? "9999-12-31").localeCompare(b.due.nextDue ?? "9999-12-31"));
  return sorted[0] ?? null;
}

export type ItemState =
  | { s: "open" }
  | { s: "accepted"; acceptance: Acceptance }
  /** Accepted before, and what it rests on has moved since: open again. */
  | { s: "reopened"; was: Acceptance };

/** Where an item stands with the user. */
export function itemState(item: OpenItem, acceptance: Acceptance | undefined): ItemState {
  if (!acceptance) return { s: "open" };
  return movedSinceAccepted(acceptance, item) ? { s: "reopened", was: acceptance } : { s: "accepted", acceptance };
}

/** What a page says to see only what is to settle for one source: the source and the accounts that are its own. */
export interface SettleOf {
  sourceId: string;
  accountIds: readonly string[];
}

/**
 * Whether an item is one of a source's: the source's own, or about one of its accounts. The number Sources shows beside a
 * source counts by this, and Reconcile opened from that number shows by it, so the two never differ.
 */
export function itemIsOf(item: Pick<OpenItem, "sourceId" | "accountId">, of: SettleOf): boolean {
  return item.sourceId === of.sourceId || (item.accountId !== undefined && of.accountIds.includes(item.accountId));
}

/**
 * The items that are questions of their own, each with where it stands. An item another one already asks (`askedBy`: import a
 * source, beside the payments seen going to it) is left out unless the user accepted it by itself; if they did and it has
 * moved, the item that asks for it says so.
 */
export function standings(items: readonly OpenItem[], accepted: Readonly<Record<string, Acceptance>>): { item: OpenItem; state: ItemState }[] {
  const wasOf = new Map<string, Acceptance>();
  const own: { item: OpenItem; state: ItemState }[] = [];
  for (const item of items) {
    const state = itemState(item, accepted[item.id]);
    if (item.askedBy === undefined || state.s === "accepted") own.push({ item, state });
    else if (state.s === "reopened") wasOf.set(item.askedBy, state.was);
  }
  return own.map((x) => {
    const was = x.state.s === "open" ? wasOf.get(x.item.id) : undefined;
    return was ? { item: x.item, state: { s: "reopened", was } } : x;
  });
}

/** What is still to import, the most money seen going there first, then by title. */
export function comparePlan(a: OpenItem, b: OpenItem): number {
  const x = a.atStake?.inr ?? null;
  const y = b.atStake?.inr ?? null;
  if (x !== null && y !== null && !x.eq(y)) return y.cmp(x);
  if ((x === null) !== (y === null)) return x === null ? 1 : -1;
  return a.title.localeCompare(b.title);
}
