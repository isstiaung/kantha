import { sqliteTable, text, integer, primaryKey, index, uniqueIndex, customType } from "drizzle-orm/sqlite-core";
import { Decimal } from "@/core/model/decimal";
import type {
  AccountStatus,
  AccountType,
  AssetClass,
  CheckpointKind,
  FlowClass,
  FundEventKind,
  Geography,
  InstrumentKind,
  Liquidity,
  TargetDimension,
  TransactionType,
} from "@/core/model/enums";

/** Decimal stored as TEXT; never summed in SQL. */
export const decimal = customType<{ data: Decimal; driverData: string }>({
  dataType: () => "text",
  toDriver: (v) => v.toFixed(),
  fromDriver: (v) => new Decimal(v),
});

/** JSON stored as TEXT. */
const json = <T>() =>
  customType<{ data: T; driverData: string }>({
    dataType: () => "text",
    toDriver: (v) => JSON.stringify(v),
    fromDriver: (v) => JSON.parse(v) as T,
  });

const bool = (name: string) => integer(name, { mode: "boolean" });

// ---------------------------------------------------------------------------

export const accounts = sqliteTable("accounts", {
  id: text().primaryKey(),
  name: text().notNull(),
  institution: text().notNull(),
  type: text().$type<AccountType>().notNull(),
  currency: text().notNull(), // cash currency of the account, e.g. INR / USD / SGD
  country: text().notNull(), // ISO-3166 alpha-2
  status: text().$type<AccountStatus>().notNull().default("active"),
  openedAt: text("opened_at"),
  closedAt: text("closed_at"),
  /** Free-form keys that help matching: `last4` (card/account tail), `upi`, `client_id`… */
  identifiers: json<Record<string, string>>()().notNull().default({}),
  notes: text(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const instruments = sqliteTable(
  "instruments",
  {
    id: text().primaryKey(),
    kind: text().$type<InstrumentKind>().notNull(),
    name: text().notNull(),
    symbol: text(),
    isin: text(),
    exchange: text(),
    currency: text().notNull(), // currency the instrument is priced in
    assetClass: text("asset_class").$type<AssetClass>().notNull(),
    subClass: text("sub_class"),
    geography: text().$type<Geography>().notNull(),
    liquidity: text().$type<Liquidity>().notNull().default("liquid"),
    identifiers: json<Record<string, string>>()().notNull().default({}),
    priceSource: text("price_source"),
    manualValued: bool("manual_valued").notNull().default(false),
    notes: text(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("instruments_isin_idx").on(t.isin), index("instruments_symbol_idx").on(t.symbol)],
);

export const transactions = sqliteTable(
  "transactions",
  {
    id: text().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id),
    instrumentId: text("instrument_id").references(() => instruments.id),
    type: text().$type<TransactionType>().notNull(),
    tradeDate: text("trade_date").notNull(),
    tradeAt: text("trade_at"), // UTC timestamp when the source has one
    quantity: decimal(),
    price: decimal(),
    amount: decimal().notNull(), // gross, in `currency`
    fees: decimal().notNull(),
    taxes: decimal().notNull(),
    currency: text().notNull(),
    fxRateToInr: decimal("fx_rate_to_inr"), // filled by engine when currency ≠ INR
    narration: text(),
    notes: text(),
    groupId: text("group_id"), // ties the legs of one event: the SELL and the BUY of a switch between schemes
    flowClass: text("flow_class").$type<FlowClass>(),
    importBatchId: text("import_batch_id").references(() => importBatches.id),
    sourceRowHash: text("source_row_hash"),
    raw: json<Record<string, unknown>>()(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("txn_account_date_idx").on(t.accountId, t.tradeDate),
    index("txn_instrument_date_idx").on(t.instrumentId, t.tradeDate),
    uniqueIndex("txn_source_hash_uidx").on(t.sourceRowHash),
  ],
);

export const transferLinks = sqliteTable("transfer_links", {
  id: text().primaryKey(),
  outTxnId: text("out_txn_id")
    .notNull()
    .references(() => transactions.id),
  inTxnId: text("in_txn_id")
    .notNull()
    .references(() => transactions.id),
  confidence: text().notNull(), // "high" | "medium" | "low" | "manual"
  confirmed: bool("confirmed").notNull().default(false),
  note: text(),
  createdAt: text("created_at").notNull(),
});

export const prices = sqliteTable(
  "prices",
  {
    instrumentId: text("instrument_id")
      .notNull()
      .references(() => instruments.id),
    date: text().notNull(),
    price: decimal().notNull(),
    currency: text().notNull(),
    source: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.instrumentId, t.date] })],
);

export const fxRates = sqliteTable(
  "fx_rates",
  {
    base: text().notNull(), // e.g. USD
    quote: text().notNull(), // e.g. INR
    date: text().notNull(),
    rate: decimal().notNull(), // 1 base = rate quote
    source: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.base, t.quote, t.date] })],
);

/** Manual / statement-derived value of a position or whole account on a date. */
export const valuations = sqliteTable(
  "valuations",
  {
    id: text().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id),
    instrumentId: text("instrument_id").references(() => instruments.id),
    date: text().notNull(),
    value: decimal().notNull(),
    currency: text().notNull(),
    note: text(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("valuations_acct_date_idx").on(t.accountId, t.instrumentId, t.date)],
);

/** Statement-reported balance or holding on a date; engine reconciles against it. */
export const checkpoints = sqliteTable(
  "checkpoints",
  {
    id: text().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id),
    date: text().notNull(),
    kind: text().$type<CheckpointKind>().notNull(),
    instrumentId: text("instrument_id").references(() => instruments.id),
    quantity: decimal(),
    value: decimal(),
    currency: text().notNull(),
    source: text().notNull(),
    importBatchId: text("import_batch_id").references(() => importBatches.id),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("checkpoints_acct_date_idx").on(t.accountId, t.date)],
);

/**
 * Income a broker's report says an instrument paid (Zerodha Tax P&L dividends & interest). The
 * money went to the bank, so it is matched to a bank credit rather than booked as cash in the
 * broker account; the match re-types that bank row and links it to the instrument.
 */
export const reportedIncome = sqliteTable(
  "reported_income",
  {
    id: text().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id),
    instrumentId: text("instrument_id").references(() => instruments.id),
    importBatchId: text("import_batch_id").references(() => importBatches.id),
    kind: text().$type<"DIVIDEND" | "INTEREST">().notNull(),
    date: text().notNull(), // ex-date (dividend) or record date (interest)
    quantity: decimal(),
    perUnit: decimal("per_unit"),
    amount: decimal().notNull(), // gross, as reported
    currency: text().notNull(),
    symbol: text(),
    isin: text(),
    source: text().notNull(),
    /** The bank credit this was matched to; cleared when that row is deleted. */
    matchedTxnId: text("matched_txn_id").references(() => transactions.id, { onDelete: "set null" }),
    /** What the bank row was typed before the match, so unmatching restores it. */
    matchedPriorType: text("matched_prior_type").$type<TransactionType>(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("reported_income_acct_date_idx").on(t.accountId, t.date), index("reported_income_txn_idx").on(t.matchedTxnId)],
);

/**
 * A lot a broker's report says was sold: entry and exit dates, quantity, cost and proceeds (Zerodha
 * Tax P&L "Tradewise Exits"). The ledger may never have seen the entry (a bonus, a demerger, a unit
 * dividend, a transfer in): reconstruction books it from here.
 */
export const reportedLots = sqliteTable(
  "reported_lots",
  {
    id: text().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id),
    instrumentId: text("instrument_id").references(() => instruments.id),
    importBatchId: text("import_batch_id").references(() => importBatches.id),
    symbol: text(),
    isin: text(),
    /** The report's section ("Equity - Long Term", "Debt Etf", "Mutual Funds"). */
    section: text().notNull(),
    entryDate: text("entry_date").notNull(),
    exitDate: text("exit_date").notNull(),
    quantity: decimal().notNull(),
    buyValue: decimal("buy_value").notNull(),
    sellValue: decimal("sell_value").notNull(),
    source: text().notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("reported_lots_acct_idx").on(t.accountId, t.instrumentId, t.entryDate)],
);

/** A split or bonus a price feed reports for an instrument (Yahoo's split events; a 1:1 bonus arrives as "2:1"). Holdings that span it are adjusted by reconstruction. */
export const corporateActions = sqliteTable(
  "corporate_actions",
  {
    id: text().primaryKey(),
    instrumentId: text("instrument_id")
      .notNull()
      .references(() => instruments.id),
    date: text().notNull(),
    kind: text().$type<"split">().notNull(),
    /** New units per old, as published: "5:1" is five new for one old. */
    ratio: text().notNull(),
    source: text().notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [uniqueIndex("corporate_actions_uidx").on(t.instrumentId, t.date, t.kind)],
);

/**
 * What a fund did to a holding that no trade records: a payout extinguishing units, a payout keeping them, a side-pocket
 * allotment, a scheme merger. The app writes the event's ledger rows (raw.fundEvent = id) and rewrites them when it changes.
 * `params` holds the kind's figures, Decimals as strings (src/core/fundevents).
 */
export const fundEvents = sqliteTable(
  "fund_events",
  {
    id: text().primaryKey(),
    instrumentId: text("instrument_id")
      .notNull()
      .references(() => instruments.id),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id),
    kind: text().$type<FundEventKind>().notNull(),
    date: text().notNull(),
    params: json<Record<string, unknown>>()().notNull().default({}),
    note: text(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("fund_events_instrument_idx").on(t.instrumentId, t.date), index("fund_events_account_idx").on(t.accountId)],
);

/**
 * The journal of in-app decisions: each action's kind and payload (targets named by what they are, never by id) and the
 * statement files imported when it was made (their SHA-256). Replayed in `seq` order as those files return (src/core/decisions).
 */
export const decisions = sqliteTable(
  "decisions",
  {
    id: text().primaryKey(),
    seq: integer().notNull(),
    kind: text().notNull(),
    payload: json<Record<string, unknown>>()().notNull(),
    requires: json<string[]>()().notNull(),
    recordedAt: text("recorded_at").notNull(),
    /** `applying`: written before it applies; found on a later day, the app closed in between. */
    status: text().$type<"applied" | "waiting" | "failed" | "applying">().notNull(),
    /** Why it could not apply. */
    message: text(),
    appliedAt: text("applied_at"),
  },
  (t) => [uniqueIndex("decisions_seq_uidx").on(t.seq)],
);

export const importBatches = sqliteTable("import_batches", {
  id: text().primaryKey(),
  source: text().notNull(), // importer id, e.g. "generic", "zerodha_tradebook"
  accountId: text("account_id").references(() => accounts.id),
  filename: text().notNull(),
  sha256: text().notNull(),
  storedPath: text("stored_path"),
  rowCount: integer("row_count").notNull(),
  params: json<Record<string, unknown>>()().notNull().default({}),
  importedAt: text("imported_at").notNull(),
});

/** One entry of a tax document as it is kept: `TaxDocEntry` (src/core/taxdocs/types.ts) with every amount an exact decimal string. */
export type StoredTaxDocEntry = {
  topic: string;
  code: string;
  label: string;
  party?: string;
  date?: string;
  amount: string;
  tax?: string;
  basis: string;
  level: "total" | "item";
  inactive?: boolean;
  detail?: Record<string, string>;
};

/**
 * A tax document as it was read: the department's AIS or TIS, a filed return, an intimation. It belongs to no account and
 * books nothing on the ledger; its import (`import_batches`, account null, source the reader's id) holds the file's name and
 * fingerprint, and deleting that import deletes the document. Nothing that says who the person is is kept (src/core/taxdocs).
 */
export const taxDocuments = sqliteTable(
  "tax_documents",
  {
    id: text().primaryKey(),
    kind: text().$type<"ais" | "tis" | "itr" | "intimation">().notNull(),
    /** The financial year it is about, by its first calendar year: 2025 is FY 2025-26. */
    fy: integer().notNull(),
    /** The day the document gives for itself: generated, filed or ordered; null where it prints none. */
    asOf: text("as_of"),
    form: text(),
    filing: text().$type<"original" | "revised" | "belated" | "updated" | "other">(),
    filedOn: text("filed_on"),
    regime: text().$type<"new" | "old">(),
    entries: json<StoredTaxDocEntry[]>()().notNull(),
    importBatchId: text("import_batch_id")
      .notNull()
      .references(() => importBatches.id),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("tax_documents_kind_fy_idx").on(t.kind, t.fy), index("tax_documents_batch_idx").on(t.importBatchId)],
);

/** Saved column mappings for the generic importer, one per institution/layout. */
export const importPresets = sqliteTable("import_presets", {
  id: text().primaryKey(),
  name: text().notNull(),
  accountId: text("account_id").references(() => accounts.id),
  mapping: json<Record<string, unknown>>()().notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const instrumentAliases = sqliteTable(
  "instrument_aliases",
  {
    source: text().notNull(),
    rawIdentifier: text("raw_identifier").notNull(),
    instrumentId: text("instrument_id")
      .notNull()
      .references(() => instruments.id),
  },
  (t) => [primaryKey({ columns: [t.source, t.rawIdentifier] })],
);

export const targets = sqliteTable(
  "targets",
  {
    dimension: text().$type<TargetDimension>().notNull(),
    key: text().notNull(),
    targetPct: decimal("target_pct").notNull(),
  },
  (t) => [primaryKey({ columns: [t.dimension, t.key] })],
);

export const goals = sqliteTable("goals", {
  id: text().primaryKey(),
  name: text().notNull(),
  targetAmount: decimal("target_amount").notNull(),
  targetDate: text("target_date").notNull(),
  expectedReturnPct: decimal("expected_return_pct").notNull(),
  createdAt: text("created_at").notNull(),
});

export const goalLinks = sqliteTable("goal_links", {
  id: text().primaryKey(),
  goalId: text("goal_id")
    .notNull()
    .references(() => goals.id),
  accountId: text("account_id").references(() => accounts.id),
  instrumentId: text("instrument_id").references(() => instruments.id),
  allocationPct: decimal("allocation_pct").notNull(),
});

export const settings = sqliteTable("settings", {
  key: text().primaryKey(),
  value: json<unknown>()().notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * What the decision being made has written so far, row by row, so it can be taken back whole: by the step that fails, or on the
 * next open when the app closed in the middle (src/core/db/whole.ts). Empty unless a decision is under way or was cut short.
 */
export const decisionUndo = sqliteTable("decision_undo", {
  /** In the order written. */
  id: integer("id").primaryKey(),
  decisionId: text("decision_id")
    .notNull()
    .references(() => decisions.id, { onDelete: "cascade" }),
  /** `begun`: the decision is under way. The rest: a row written. */
  kind: text("kind", { enum: ["begun", "insert", "update", "delete"] }).notNull(),
  tableName: text("table_name"),
  /** The row before and after, as JSON by column name (an added row by its key alone). */
  was: text("was"),
  now: text("now"),
});

// Row types ------------------------------------------------------------------

export type Account = typeof accounts.$inferSelect;
export type NewAccount = typeof accounts.$inferInsert;
export type Instrument = typeof instruments.$inferSelect;
export type NewInstrument = typeof instruments.$inferInsert;
export type Transaction = typeof transactions.$inferSelect;
export type NewTransaction = typeof transactions.$inferInsert;
export type TransferLink = typeof transferLinks.$inferSelect;
export type Price = typeof prices.$inferSelect;
export type FxRate = typeof fxRates.$inferSelect;
export type Valuation = typeof valuations.$inferSelect;
export type Checkpoint = typeof checkpoints.$inferSelect;
export type ImportBatch = typeof importBatches.$inferSelect;
export type ReportedIncomeRow = typeof reportedIncome.$inferSelect;
export type ReportedLotRow = typeof reportedLots.$inferSelect;
export type CorporateActionRow = typeof corporateActions.$inferSelect;
export type FundEventRow = typeof fundEvents.$inferSelect;
export type NewFundEventRow = typeof fundEvents.$inferInsert;
export type NewReportedLotRow = typeof reportedLots.$inferInsert;
export type NewReportedIncomeRow = typeof reportedIncome.$inferInsert;
export type ImportPreset = typeof importPresets.$inferSelect;
export type Target = typeof targets.$inferSelect;
export type Goal = typeof goals.$inferSelect;
export type GoalLink = typeof goalLinks.$inferSelect;
export type Setting = typeof settings.$inferSelect;
export type DecisionRow = typeof decisions.$inferSelect;
export type TaxDocumentRow = typeof taxDocuments.$inferSelect;
export type NewTaxDocumentRow = typeof taxDocuments.$inferInsert;
