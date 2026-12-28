import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { TransactionType } from "@/core/model/enums";

/**
 * One source row, normalised. Every parser (generic or bespoke) produces these;
 * everything downstream (hashing, preview, commit) consumes them.
 *
 * `amount`, `fees`, `taxes` and `quantity` are positive magnitudes; `type`
 * carries the direction (see sign conventions in core/model/enums.ts).
 * `balance` keeps its sign (a "Dr" bank balance is an overdraft, negative).
 */
export interface CanonicalRow {
  tradeDate: IsoDate;
  /** UTC timestamp when the source has one (trades); ISO 8601. */
  tradeAt?: string;
  /** Ties legs of one event (MF switch-out/in, a charge taken by redeeming units). Stable across re-imports. */
  groupId?: string;
  type: TransactionType;
  amount: Dec;
  quantity?: Dec;
  price?: Dec;
  fees: Dec;
  taxes: Dec;
  currency: string;
  narration?: string;
  instrumentRef?: { symbol?: string; isin?: string; name?: string };
  /** Running balance when the statement has one. */
  balance?: Dec;
  /** Rupees per unit of `currency` this row was paid at, when the file shows it (a foreign holding bought with rupees): the row's INR cost. */
  fxRateToInr?: Dec;
  /**
   * A line another source lists too, word for word (Zerodha's funds statement and its Tax P&L's "Other Debits and Credits" sheet
   * carry the same AMC, DP and gateway charges): such rows hash under this key instead of their source, so either file imported
   * after the other adds the line once.
   */
  dedupeAs?: string;
  /**
   * What tells the row apart in place of its narration, when the source gives the transaction a reference of its own
   * (model/reference.ts): that with the row's type, asset and units. Two files listing the transaction then hold it once,
   * whatever note each adds.
   */
  identity?: string;
  /** Index into `Grid.rows` (0-based). Sheet row = `grid.headerRow + 1 + rowIndex`. */
  rowIndex: number;
  /** header → cell, as strings, for every column of the source row. */
  raw: Record<string, string>;
}

/**
 * A parsed flat file. `rows` are the data rows *after* the header row, each
 * padded to `headers.length`. `headerRow` is the 0-based index of the header
 * row in the source sheet (preamble rows precede it).
 */
export interface Grid {
  headers: string[];
  rows: string[][];
  headerRow: number;
  sheetNames?: string[];
  /** The rows above the header (holder, account, the period the statement says it covers), as read. Absent when there are none. */
  preamble?: string[][];
}
