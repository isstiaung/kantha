// Contract between the Import UI and the bespoke (per-institution) parsers.
// Kept in its own module so parsers can import the types without pulling in
// the registry (which imports every parser) — no import cycles.

import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { AccountType, InstrumentKind } from "@/core/model/enums";
import type { CanonicalRow, Grid } from "../types";
import type { InstrumentRef } from "../toTransactions";

export interface ParseInput {
  filename: string;
  bytes: Uint8Array;
  /** Pre-parsed grid when the UI already ran `loadGrid` on a tabular file. Parsers parse `bytes` themselves when absent. */
  grid?: Grid;
  /** Password for encrypted PDFs; held in memory only. */
  password?: string;
}

/** A statement-reported balance or holding on a date. */
export interface ParsedCheckpoint {
  date: IsoDate;
  kind: "balance" | "holding";
  instrumentRef?: InstrumentRef;
  quantity?: Dec;
  value?: Dec;
  currency: string;
  /** Free-text context the UI may show (e.g. which demat account a holding sits in). */
  note?: string;
}

/**
 * InstrumentRef plus what the parser knows about the instrument it met, so the
 * mapping step can create it with the right kind (and, for fixed income, its
 * terms) instead of asking. Structurally a superset of InstrumentRef.
 */
export interface InstrumentSeen extends InstrumentRef {
  kind?: InstrumentKind;
  /** Currency the instrument is priced in, when the source makes it obvious. */
  currency?: string;
  /** Fixed-income terms as instruments.identifiers string values (see core/fixedincome/terms.ts). */
  terms?: Record<string, string>;
}

export interface ParseResult {
  rows: CanonicalRow[];
  /** Human-readable notes: skipped lines, unrecognised narrations, non-zero opening balances. Never fatal. */
  warnings: string[];
  checkpoints: ParsedCheckpoint[];
  /** Every distinct instrument referenced by `rows` or `checkpoints`, for the one-time mapping step. */
  instrumentsSeen: InstrumentSeen[];
}

export interface ParseOptions {
  /** Cash currency of the target account; rows in another currency say so explicitly. */
  accountCurrency: string;
  /** EquityList: vest tranches dated ≤ asOf are emitted as VEST rows; defaults to today. */
  asOf?: IsoDate;
  /** EquityList: listed-parent ticker when the export has no ticker column. */
  ticker?: string;
}

export interface BespokeParser {
  /** Stable id; doubles as `import_batches.source`. */
  id: string;
  label: string;
  /** Account types this source makes sense for (UI filters the account picker). */
  accountTypes: AccountType[];
  /**
   * Confidence 0..1 that this parser owns the file. Must be cheap: headers,
   * filename, first pages' text. May throw `PdfPasswordError` for an encrypted
   * PDF — the UI prompts and calls again with `password`.
   */
  detect(input: ParseInput): Promise<number>;
  parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult>;
}
