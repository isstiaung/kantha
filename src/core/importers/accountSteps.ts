// What an add-on does for accounts whose books need more than their statements print: rows of its own beside the statements', worked
// out where the app works out its openings and adjustments, and what those rows mean to Reconcile and To settle.

import type { Db } from "@/core/db/drizzle";
import type { Account, Instrument, Transaction } from "@/core/db/schema";
import type { PositionBook } from "@/core/engine/positions";
import type { Dec } from "@/core/model/decimal";
import type { Context as OpenItemsContext } from "@/core/settle/items";
import type { OpenItem } from "@/core/settle/types";
import type { InstrumentSeen } from "./bespoke/types";
import type { ReadStatement } from "./statementImport";
import type { CanonicalRow } from "./types";

export interface AccountStep {
  id: string;
  /** Before a read file is written into the account. */
  before?: (db: Db, account: Account, read: ReadStatement) => Promise<FileStep | null>;
  /** After the account's rows or imports changed, by an import, its removal or by hand. */
  after?: (db: Db, accountId: string) => Promise<void>;
  /** Whether the step wrote this row: it is then no statement's and nobody's entry. */
  wrote?: (t: Transaction) => boolean;
  /** The owner changed one of the step's rows by hand. */
  edited?: (db: Db, t: Transaction) => Promise<void>;
  /** What counts towards a printed balance besides the account's cash. */
  balance?: (book: PositionBook, account: Pick<Account, "id" | "type">, currency: string, symbolOf: (instrumentId: string) => string | null | undefined) => Dec;
  /** What counts towards a printed holding besides its units, and what to say of it. */
  holding?: (book: PositionBook, account: Pick<Account, "id" | "type">, instrument: Instrument) => { units: Dec; note: string } | null;
  /** What To settle asks about its rows. */
  doubts?: (db: Db, ctx: OpenItemsContext) => Promise<OpenItem[]>;
}

/** What a step adds to one file's import. */
export interface FileStep {
  /** The holdings to look up, in place of the file's own list. */
  seen?: InstrumentSeen[];
  /** Kept with the import's record. */
  params?: Record<string, unknown>;
  /** A row as it is booked, and after it what is booked with it: rows with no identity of their own, gone when it goes. */
  booked?: (row: CanonicalRow, hash: string) => CanonicalRow[];
}

export const ACCOUNT_STEPS: readonly AccountStep[] = [];

export async function runAccountSteps(db: Db, accountId: string): Promise<void> {
  for (const step of ACCOUNT_STEPS) await step.after?.(db, accountId);
}

export const stepOf = (t: Transaction): AccountStep | undefined => ACCOUNT_STEPS.find((step) => step.wrote?.(t));
