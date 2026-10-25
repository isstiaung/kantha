import { sqliteTable, text, integer, primaryKey, index, uniqueIndex, customType } from "drizzle-orm/sqlite-core";
import { Decimal } from "@/core/model/decimal";
import type {
  AccountStatus,
  AccountType,
  AssetClass,
  CheckpointKind,
  FlowClass,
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
    groupId: text("group_id"), // ties the legs of one event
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
export type ImportPreset = typeof importPresets.$inferSelect;
export type Target = typeof targets.$inferSelect;
export type Goal = typeof goals.$inferSelect;
export type GoalLink = typeof goalLinks.$inferSelect;
export type Setting = typeof settings.$inferSelect;
