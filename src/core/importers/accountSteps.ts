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
  /**
   * After the account's rows or imports changed, by an import, its removal or by hand. A row written here carries `raw.addOnStep`,
   * the step's id: a copy of the app without the add-on then knows that it lacks one (model/known.ts).
   */
  after?: (db: Db, accountId: string) => Promise<void>;
  /** Whether the step wrote this row, for one with no `raw.addOnStep`: it is then no statement's and nobody's entry. */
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

/** What a step adds to one file's import. With several, each goes on from what the one before it made. */
export interface FileStep {
  /** The holdings to look up, from those looked up so far: the file's own, to begin with. One that `booked` adds a row in must be among them. */
  seen?: (soFar: readonly InstrumentSeen[]) => InstrumentSeen[];
  /** Kept with the import's record. */
  params?: Record<string, unknown>;
  /** A row as it is booked, and after it what is booked with it: rows with no identity of their own (`raw.bookedWith` names its row), gone when it goes. */
  booked?: (row: CanonicalRow, hash: string) => CanonicalRow[];
}

export const ACCOUNT_STEPS: readonly AccountStep[] = [];

/** How the steps together book a row: each books the row as the one before left it, and what any of them books with it is kept. */
export function bookedBy(steps: readonly FileStep[]): FileStep["booked"] {
  const all = steps.flatMap((step) => (step.booked ? [step.booked] : []));
  if (all.length === 0) return undefined;
  return (row, hash) =>
    all.reduce<CanonicalRow[]>(
      ([own, ...beside], book) => {
        const [now, ...more] = book(own!, hash);
        return [now!, ...beside, ...more];
      },
      [row],
    );
}

export async function runAccountSteps(db: Db, accountId: string): Promise<void> {
  for (const step of ACCOUNT_STEPS) await step.after?.(db, accountId);
}

export const stepOf = (t: Transaction): AccountStep | undefined => ACCOUNT_STEPS.find((step) => (t.raw as Record<string, unknown> | null)?.addOnStep === step.id || step.wrote?.(t));
