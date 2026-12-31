// Contract between the Import UI and the bespoke (per-institution) parsers.
// Kept in its own module so parsers can import the types without pulling in
// the registry (which imports every parser) — no import cycles.

import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { AccountType, InstrumentKind } from "@/core/model/enums";
import type { CanonicalRow, Grid } from "../types";
import type { InstrumentRef } from "../toTransactions";
import type { CardFacts } from "../cards/facts";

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

/**
 * Income a source reports an instrument paid, which the source itself never received: Indian
 * dividends, SGB and bond interest go to the bank. Not a ledger row; the app matches it
 * to the bank credit after import (core/income).
 */
export interface ReportedIncome {
  kind: "DIVIDEND" | "INTEREST";
  /** Ex-date (dividend) or record date (interest): the bank credit follows within weeks. */
  date: IsoDate;
  instrumentRef: InstrumentRef;
  quantity?: Dec;
  perUnit?: Dec;
  /** Gross amount as reported; the bank may receive it net of TDS. */
  amount: Dec;
  currency: string;
}

/** A sold lot as a broker's report describes it: what was acquired when and at what cost, and when it went. */
export interface ReportedLot {
  instrumentRef: InstrumentRef;
  section: string;
  entryDate: IsoDate;
  exitDate: IsoDate;
  quantity: Dec;
  buyValue: Dec;
  sellValue: Dec;
}

/**
 * What a statement prints about an account it covers: who holds it and the numbers that identify it. The folder import matches
 * a file to its account by these, and a new account gets them as its identifiers. A statement covering several accounts (an Axis
 * relationship statement's savings table and Forex card, a depository CAS's demat accounts and fund folios) gives one per account.
 */
export interface AccountHint {
  /** The institution as the statement names it: "Axis Bank", or a CAS demat's participant, "ZERODHA BROKING LIMITED". */
  institution: string;
  /** The account type it belongs in, when the statement says; a CAS demat's is its broker's, left to the matching. */
  accountType?: AccountType;
  /** The account's cash currency, when the statement says (a Forex card's SGD). */
  currency?: string;
  /** The account (or card) number's last four digits. */
  last4?: string;
  /**
   * Every number the same card has had, this one included, when the statements read with it show the card was given a new
   * one: an account under any of them is this account. Set by the folder import, never by a reader.
   */
  cardNumbers?: string[];
  ifsc?: string;
  /** DP id + client id, as `identifiers.demat` keeps it. */
  demat?: string;
  /** A broker's client id (Zerodha's "AB1234"). */
  clientId?: string;
  /** Which part of the statement, for display: "savings", "Forex card", "fund folios". */
  part?: string;
  /**
   * The account's name, when the file names its accounts itself (the app's CSV template: "Zerodha · Demat"), or names
   * what it is a statement of (a card: "Platinum Card"): a new account made for the file takes it.
   */
  name?: string;
}

export interface ParseResult {
  rows: CanonicalRow[];
  /** A card statement: the card's name and its rewards as the statement prints them (`cards/facts.ts`), kept with the import. */
  card?: CardFacts;
  /**
   * Human-readable notes: skipped lines, unrecognised narrations, non-zero opening balances. They stop nothing here, but one that says
   * a line was not read makes the folder import leave the file for the person to import by hand (`isUnreadNote`, folder.ts).
   */
  warnings: string[];
  checkpoints: ParsedCheckpoint[];
  /** Every distinct instrument referenced by `rows`, `checkpoints` or `reportedIncome`, for the one-time mapping step. */
  instrumentsSeen: InstrumentSeen[];
  /** Dividends / interest the source reports but did not receive (see ReportedIncome). */
  reportedIncome?: ReportedIncome[];
  /** Sold lots with their entry dates and costs, for reconstructing acquisitions the ledger never saw. */
  lots?: ReportedLot[];
  /**
   * The period a summary report covers. A later import whose period overlaps an earlier one of the
   * same source and account supersedes it (a part-year Tax P&L re-downloaded at year end).
   */
  period?: { from: IsoDate; to: IsoDate; scope?: string };
  /**
   * The days the file accounts for, when it prints them and is a list of dated lines rather than a summary (a year's pension
   * statement, from its opening balances to its closing ones): its coverage, in place of its rows' first and last dates,
   * with none of `period`'s replacing. A year in which money moved on three days still covers the year.
   */
  covers?: { from: IsoDate; to: IsoDate };
  /**
   * The holding checkpoints are every holding the target account had on this date (a depository statement lists every
   * security in the demat account): an instrument the ledger holds there that is not among them was not held. The import
   * records it at zero, so the difference shows (a fund wound up, a share extinguished).
   */
  completeHoldings?: IsoDate;
  /**
   * Numbers the statement prints for the account it is imported into (`demat`: the demat account its holdings sit in). Written
   * onto that account, so accounts whose statements name one demat share it.
   */
  accountIdentifiers?: Record<string, string>;
  /** Every account the statement covers, as it describes them (see AccountHint). */
  accountHints?: AccountHint[];
  /**
   * Securities bought outside the exchange (a G-sec auction, an SGB issue) whose money the statement shows leaving, but not their
   * units: the reconstruction books the purchase on this day at this cost when it finds the units.
   */
  orders?: BrokerOrder[];
  /**
   * Money that came back from a broker's overnight fund with its investment in an earlier file: what came back and when. Kept with
   * the import; its return is booked against that investment once both files are in (settleOvernightFunds).
   */
  overnight?: { date: IsoDate; amount: Dec }[];
  /**
   * Lines of a hand-kept record (the CSV template) not booked until they are completed, each saying which line and
   * what to fill ("row 5 (2024-01-04 buy 1 SAMPLE): price missing: …"). Recorded with the import (`params.toFill`); To settle lists
   * the latest version's.
   */
  toFill?: string[];
}

/** One security bought outside the exchange, as a broker's funds statement shows it: the money blocked, less the difference returned. */
export interface BrokerOrder {
  /** The day the purchase price was settled (the difference returned), else the day the money was blocked. */
  date: IsoDate;
  /** The order's security code as printed ("717GS28M24", "SGB242502"). */
  code: string;
  kind: "gsec" | "sgb" | "tbill";
  /** What it cost: blocked less returned. A difference returned in a later file than the order is its own line, negative. */
  amount: Dec;
  /** A T-bill's face credited back into this account at maturity (the statement names its code), not an order. */
  credit?: boolean;
}

export interface ParseOptions {
  /** Cash currency of the target account; rows in another currency (a US broker's dollars) say so explicitly. */
  accountCurrency: string;
  /**
   * The account the file is being imported into. A statement covering several accounts (a depository CAS: demat accounts
   * with different brokers, fund folios) keeps only what belongs to this one and says what it left out.
   */
  account?: { institution: string; name: string; type: AccountType };
  /** EquityList: vest tranches dated ≤ asOf are emitted as VEST rows; defaults to today. */
  asOf?: IsoDate;
  /** EquityList: listed-parent ticker when the export has no ticker column. */
  ticker?: string;
  /** The part of a file covering several accounts being read, as its AccountHint names it (`part`): the folder's line. */
  part?: string;
}

export interface BespokeParser {
  /** Stable id; doubles as `import_batches.source`. */
  id: string;
  label: string;
  /** Account types this source makes sense for (UI filters the account picker). */
  accountTypes: AccountType[];
  /**
   * Whether the source lists the account's own cash movements (a bank statement, a broker funds
   * ledger). False for a tradebook, a tax summary, a holdings or grants report:
   * their rows and balances say nothing about what money came in or went out, so they do not count
   * as statement coverage when the other side of a transfer is created. Default true.
   */
  cashMovements?: boolean;
  /**
   * Confidence 0..1 that this parser owns the file. Must be cheap: headers,
   * filename, first pages' text. May throw `PdfPasswordError` for an encrypted
   * PDF — the UI prompts and calls again with `password`.
   */
  detect(input: ParseInput): Promise<number>;
  parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult>;
  /**
   * The row as an earlier version of this parser made it from the same line, when the parser has since changed what it makes
   * of it (a different amount, direction or narration); null when it made it the same. A row already imported keeps the hash
   * of the earlier reading, so a later statement printing the same line is known by it and not imported a second time.
   */
  earlierReading?(row: CanonicalRow): CanonicalRow | null;
}
