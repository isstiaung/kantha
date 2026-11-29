// Closed vocabularies shared by schema, engine, importers and UI.

export const ACCOUNT_TYPES = [
  "bank",
  "broker",
  "mf_folio_set",
  "esop_plan",
  "fd_platform",
  "bond_platform",
  "epf",
  "ppf",
  "nps",
  "credit_card",
  "physical",
  "property",
] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export const ACCOUNT_STATUSES = ["active", "dormant", "closed"] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export const INSTRUMENT_KINDS = [
  "equity",
  "etf",
  "mf",
  "sgb",
  "bond",
  "sdi",
  "fd",
  "option_grant",
  "gold_physical",
  "real_estate",
  "nps_scheme",
  "cash",
  "index",
] as const;
export type InstrumentKind = (typeof INSTRUMENT_KINDS)[number];

export const ASSET_CLASSES = ["equity", "debt", "gold", "real_estate", "cash", "liability", "projected"] as const;
export type AssetClass = (typeof ASSET_CLASSES)[number];

export const GEOGRAPHIES = ["india", "us", "singapore", "global"] as const;
export type Geography = (typeof GEOGRAPHIES)[number];

export const LIQUIDITIES = ["liquid", "locked", "illiquid"] as const;
export type Liquidity = (typeof LIQUIDITIES)[number];

/**
 * Ledger event types. Sign conventions (quantity/amount/fees/taxes are stored as
 * positive magnitudes unless noted; the type decides direction):
 *
 *  BUY              cash −(amount+fees+taxes), position +quantity
 *  SELL             cash +(amount−fees−taxes), position −quantity
 *  DIVIDEND/INTEREST/COUPON  cash +(amount−taxes); instrument optional (attribution)
 *  REWARD           in-kind receipt (units received as a reward): position +quantity, cost = amount
 *  DEPOSIT          cash +amount; with instrument+quantity → in-kind transfer in
 *  WITHDRAWAL       cash −(amount+fees); with instrument+quantity → in-kind transfer out
 *  FEE / TAX        cash −amount (amount may be negative for a reversal/refund, e.g. a brokerage
 *                   reversal credit in the Zerodha ledger → cash +|amount|; the one sanctioned exception)
 *  SPLIT            position +quantity (negative for a reverse split): every open lot is rescaled by
 *                   (held+quantity)/held, keeping its cost and acquisition date (a sub-division is the
 *                   same shares cut finer); with nothing held, a zero-cost lot
 *  BONUS/CORP_ACTION  position +quantity as a new zero-cost lot dated by the row (bonus shares cost
 *                   nil and are acquired on allotment); negative quantity scales the lots down. A
 *                   CORP_ACTION with quantity 0 and raw.costFraction f moves f of every open lot's
 *                   cost out (a demerger's apportionment): units and dates unchanged. f is below 1,
 *                   except a return of capital's (raw.returnOfCapital) at or above the cost, which is 1.
 *                   Its place in the day is fixed: before the day's purchases, or, for a return
 *                   of capital, after them and before the day's income and sales
 *  raw.acquiredDate on a row that adds a lot dates the lot for the holding period (a demerged
 *                   company's units keep the parent's purchase date)
 *  raw.inKind "demerger" | "side_pocket" | "merger" on an in-kind DEPOSIT or WITHDRAWAL: units carved out of
 *                   or folded into a holding already in the portfolio; never an external flow for
 *                   the portfolio, an account or a class. For one fund's returns a side pocket's or merger's
 *                   row moves value between the two funds (raw.from, raw.to) at that day's price
 *  SELL with quantity 0 and raw.returnOfCapital: cash +amount out of the holding with nothing realised; the
 *                   cost it returns left the lots with the CORP_ACTION costFraction row beside it
 *  CARD_SPEND       cash −amount (card balance goes negative = owed)
 *  CARD_PAYMENT     cash +amount (matched to a bank WITHDRAWAL)
 *  MATURITY         position −quantity, cash +amount
 *  OPENING_BALANCE  instrument: position +quantity at total cost `amount`; else cash +amount
 *  GRANT/VEST/EXERCISE/EXPIRE  ESOP lifecycle
 */
export const TRANSACTION_TYPES = [
  "BUY",
  "SELL",
  "DIVIDEND",
  "INTEREST",
  "COUPON",
  "REWARD",
  "DEPOSIT",
  "WITHDRAWAL",
  "FEE",
  "TAX",
  "SPLIT",
  "BONUS",
  "CORP_ACTION",
  "CARD_SPEND",
  "CARD_PAYMENT",
  "MATURITY",
  "OPENING_BALANCE",
  "GRANT",
  "VEST",
  "EXERCISE",
  "EXPIRE",
] as const;
export type TransactionType = (typeof TRANSACTION_TYPES)[number];

/**
 * What a fund does to a holding that no trade records. A payout that extinguishes units (a wind-up tranche, a side
 * pocket's payment), a payout that keeps them (income, or a return of capital), a side-pocket allotment, a scheme merger.
 */
export const FUND_EVENT_KINDS = ["payout_extinguish", "payout_keep", "side_pocket", "merger"] as const;
export type FundEventKind = (typeof FUND_EVENT_KINDS)[number];

export const FLOW_CLASSES = ["income", "outflow", "internal"] as const;
export type FlowClass = (typeof FLOW_CLASSES)[number];

export const CHECKPOINT_KINDS = ["balance", "holding"] as const;
export type CheckpointKind = (typeof CHECKPOINT_KINDS)[number];

export const TARGET_DIMENSIONS = ["asset_class", "geography", "currency"] as const;
export type TargetDimension = (typeof TARGET_DIMENSIONS)[number];

/** Account types whose balances are liabilities (shown negative). */
export const LIABILITY_ACCOUNT_TYPES: ReadonlySet<AccountType> = new Set(["credit_card"]);

/** Account types counted in the *portfolio* (returns). Banks/cards are net-worth-only. */
export const PORTFOLIO_ACCOUNT_TYPES: ReadonlySet<AccountType> = new Set([
  "broker",
  "mf_folio_set",
  "esop_plan",
  "fd_platform",
  "bond_platform",
  "epf",
  "ppf",
  "nps",
  "physical",
]);
