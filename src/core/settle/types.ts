// Open items and the documents that settle them. Pure types: no DB, no DOM.

import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { AccountType } from "@/core/model/enums";
import type { FixedIncomeTerms } from "@/core/fixedincome/terms";

/** How to get one document, as the institution serves it. Shown step by step under an open item. */
export interface DocumentGuide {
  /** Stable id, e.g. "zerodha-funds-statement". */
  id: string;
  /** Who serves it: "Zerodha", "CAMS", "HDFC Bank". */
  institution: string;
  /** What it is: "Funds statement (ledger)". */
  title: string;
  /** Where to click, in order: "Console → Funds → Statement → segment Equity → each FY → Download". */
  steps: string;
  /** "XLSX / CSV", "PDF (password)". */
  format: string;
  /** What range to ask for: "Every FY since the account opened". */
  range: string;
  /** A suggested file name under ~/Documents/statements/. */
  saveAs?: string;
  notes?: string[];
  /** The account to import it into, as "Institution · Name" (more than one when the file goes into several). */
  account?: string;
  /** That account's type. */
  accountType?: AccountType;
  /** Get it now: a closed account's login can stop working without warning. */
  urgent?: boolean;
  /** How often a fresh one is out; none: it never comes due (a one-off, a closed account). */
  cadence?: StatementCadence;
  /**
   * No statement exists for the app to read: the document is a receipt, an advice, a hand list or a screenshot whose figures
   * are typed in. An account whose own document is this never has "no statement imported" said of it.
   */
  noReader?: true;
}

/**
 * When a recurring statement is next out. Periods are calendar months, quarters (ending Jun, Sep, Dec, Mar: the FY's) and
 * financial years (ending 31 Mar). "statement": the period runs from the last statement's own end, a month at a time (a
 * card's billing date), not the calendar.
 */
export interface StatementCadence {
  /** "half": the FY's halves, ending 30 Sep and 31 Mar. */
  every: "month" | "quarter" | "half" | "year";
  /** Days after a period ends until its statement can be had. */
  availableAfterDays: number;
  anchor?: "calendar" | "statement";
  /** Shown with the reminder: "or whenever you trade". */
  note?: string;
  /**
   * Issued only for a period something happened in: a card with no spend issues no statement. `counts` is what
   * happening means: "units", a movement of units (a trade, a transfer of shares); "any", any row, or a balance the last
   * statement left owing (a card's next bill comes while anything is owed). `quiet`: a statement still comes at the end of
   * each whole such period with nothing in it (the depository's half-yearly statement, when no month had a transaction).
   */
  activityOnly?: { counts: "units" | "any"; quiet?: "half" };
}

export type PlanGroup = "banks" | "cards" | "broker" | "mf" | "us" | "fixed_income" | "retirement" | "gold" | "checkpoints";

/** One source of the import plan: an institution and the documents that bring it in. */
export interface PlanSource {
  /** Stable id, e.g. "stable-bonds". */
  id: string;
  /** Display name of the institution: "Stable Money". */
  institution: string;
  /** "Stable Money — FDs and bonds". */
  title: string;
  group: PlanGroup;
  /** The account type its account is created as. */
  accountType: AccountType;
  /**
   * How to tell the source is in: an account whose institution (or name) matches this, case-insensitive. A source
   * counts as imported once such an account exists and holds at least one imported row.
   */
  institutionMatch: RegExp;
  /**
   * Words a bank or card narration carries when money goes to or comes from this institution (NEFT / UPI / ACH lines).
   * Used to find money sent to an institution there is no account for. Case-insensitive; each a whole word or phrase.
   */
  narrationWords: RegExp[];
  /** DocumentGuide ids, the main document first. */
  guides: string[];
  /**
   * Its place when a folder is imported: the depository CAS before the bond platforms whose bonds it names. Null: after
   * the numbered ones, in the catalogue's order. Never shown.
   */
  importOrder: number | null;
  /** Not to be listed in the plan (a source the app does not ask for, e.g. a holdings export). */
  hidden?: boolean;
}

export type OpenItemKind = "mismatch" | "doubt" | "gap" | "plan";

/**
 * What an amount measures. "off": a difference from a statement. "unrecorded": money that moved with no statement or
 * account to show where it went. Both are measured money and rank first. "unverified": the value of something resting on an
 * unconfirmed basis (an assumption, an ended feed, holdings no statement confirmed); the error is some part of it, not all.
 */
export type StakeMeasure = "off" | "unrecorded" | "unverified";

/** The money an item puts in question, in its own currency and in INR when FX allows. */
export interface AtStake {
  amount: Dec;
  currency: string;
  /** Null when no INR rate is known for the currency. */
  inr: Dec | null;
  measure: StakeMeasure;
  /**
   * For a value made of holdings: each holding's INR value, keyed "account|instrument". Two items about the same holding (no
   * price, and not confirmed by a depository statement) each show it, and a total counts it once.
   */
  holdings?: Readonly<Record<string, Dec>>;
}

/** A document that settles an item, and the period it must cover. */
export interface Settler {
  guideId: string;
  from?: IsoDate;
  to?: IsoDate;
  /** Why this document settles it: "itemises every charge and payment between the two balances". */
  why?: string;
}

/** A fix the app derived from data it holds; applied only when the user says so. */
export type SuggestionAction = { type: "bond_terms"; instrumentId: string; terms: FixedIncomeTerms };

export interface Suggestion {
  /** "Value it from terms read from its symbol and coupons". */
  label: string;
  /** How each term was found, and which are assumed. */
  basis: string;
  action: SuggestionAction;
}

export type OpenItemRoute = "/accounts" | "/instruments" | "/market" | "/transfers" | "/transactions" | "/reconcile" | "/import" | "/fixed-income";

export interface OpenItem {
  /** Stable across rebuilds while it is the same question: accepting and settling are keyed by it. */
  id: string;
  kind: OpenItemKind;
  title: string;
  detail: string;
  atStake: AtStake | null;
  settlers: Settler[];
  suggestion?: Suggestion;
  accountId?: string;
  instrumentId?: string;
  route: OpenItemRoute;
  /** Added to the route: "?events=<instrumentId>" opens that holding's Events list. */
  routeSearch?: string;
  /** What the route's button says, when not the page's name ("Events"). */
  routeLabel?: string;
  /** For a plan entry: what is to import, by its own name (a source's title, an account). */
  importName?: string;
  /** The id of another item that asks the same question; this one is then not asked by itself (`standings`). */
  askedBy?: string;
  /** For a plan entry: the source. */
  sourceId?: string;
  /**
   * What the item rests on: a doubt's instrument and units held, or the terms assumed; "behind", the last day covered;
   * "no statement imported", the rows; a hole, its days and what bridged them; a list, how many and how much; units off, the
   * units. An acceptance holds while this is unchanged, whatever the market does to a value; without it (money off a
   * statement), while the amount stays within ₹1.
   */
  basis?: string;
}
