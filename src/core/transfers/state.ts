// Where a row stands as one side of a transfer between the user's accounts, and who linked it: read here from what is stored
// (the link, the row on its other side, what the user said before), so that no page works it out for itself. Pure.
import type { Account, Transaction, TransferLink } from "@/core/db/schema";
import { narrationNamesAccount } from "./match";

/** The note of a link an account's own row took over from the other side the app had created for it. */
export const HANDOVER_LINK_NOTE = "the account's own statement row took over the other side the app had created";
/** The note of a fund event's payout linked to the credit it reached. */
export const FUND_PAYOUT_LINK_NOTE = "A fund's payout";
/** The note of a created other side whose account the user chose: without it (a link from before this was kept) nobody can say. */
export const PLACED_BY_YOU_NOTE = "the account the user chose for the other side";

export type LinkedBy = "app" | "you" | "unknown";

/** A row in some account that the app wrote as the other side of another account's row. */
export const isCreatedSide = (t: Pick<Transaction, "raw"> | null | undefined): boolean => !!(t?.raw as Record<string, unknown> | null | undefined)?.mirrorOf;

/**
 * Who made a link. The app's own say how sure it was; it wrote two kinds as made by hand before it kept who made them: a
 * statement's row taking over a created side, and a fund's payout, both told by their note. A created side from then could
 * be either's: "unknown".
 */
export function linkMadeBy(link: Pick<TransferLink, "confidence" | "note">, created: boolean): LinkedBy {
  if (link.confidence !== "manual" || link.note === HANDOVER_LINK_NOTE || link.note === FUND_PAYOUT_LINK_NOTE) return "app";
  return created && link.note !== PLACED_BY_YOU_NOTE ? "unknown" : "you";
}

/** What the user said before about rows and pairs, by `rowIdentity`. */
export interface TransferMemories {
  /** Pairs looked at and kept, as `pairKey`. */
  kept: ReadonlySet<string>;
  /** The accounts a row's money did not go to or come from: a pair with a row there rejected or unlinked, or "None of these". */
  notIn: ReadonlyMap<string, ReadonlySet<string>>;
}

export type TransferState =
  /** No sign of a transfer, or one nobody has settled: `names` are the user's accounts its narration names. */
  | { k: "plain"; names: string[] }
  /** Which of several accounts it reached is the user's to say. */
  | { k: "unplaced" }
  /** The user has said it went to none of the accounts it names. */
  | { k: "dismissed" }
  | { k: "suggested"; score: number }
  | { k: "linked"; by: LinkedBy; other: "row" | "created"; kept: boolean; doubt?: string[] };

export interface TransferFacts {
  /** `rowIdentity` of the row. */
  identity: string;
  link?: { link: Pick<TransferLink, "confidence" | "note">; pair: string; created: boolean; doubt?: string[] } | null;
  /** The best score of the pairs it is offered in. */
  score?: number;
  unplaced?: boolean;
  /** The user's accounts its narration names (`namedAccounts`). */
  names: readonly string[];
}

export function transferState(row: TransferFacts, memories: TransferMemories): TransferState {
  if (row.link) {
    const { link, pair, created, doubt } = row.link;
    return { k: "linked", by: linkMadeBy(link, created), other: created ? "created" : "row", kept: memories.kept.has(pair), ...(doubt && doubt.length > 0 ? { doubt } : {}) };
  }
  if (row.score !== undefined) return { k: "suggested", score: row.score };
  if (row.unplaced) return { k: "unplaced" };
  const not = memories.notIn.get(row.identity);
  if (row.names.length > 0 && row.names.every((id) => not?.has(id))) return { k: "dismissed" };
  return { k: "plain", names: [...row.names] };
}

/** The user's other accounts a row's narration names. */
export const namedAccounts = (row: Pick<Transaction, "accountId" | "narration">, accounts: readonly Account[]): Account[] => accounts.filter((o) => o.id !== row.accountId && narrationNamesAccount(row.narration, o));
