import type { AccountType, AssetClass, Geography, InstrumentKind, Liquidity, TransactionType } from "@/core/model/enums";

/** A ledger row's type as the pages name it: never the stored code. */
export const TRANSACTION_TYPE_LABELS: Record<TransactionType, string> = {
  BUY: "Buy",
  SELL: "Sell",
  DIVIDEND: "Dividend",
  INTEREST: "Interest",
  COUPON: "Coupon",
  REWARD: "Reward",
  DEPOSIT: "Deposit",
  WITHDRAWAL: "Withdrawal",
  FEE: "Fee",
  TAX: "Tax",
  SPLIT: "Split",
  BONUS: "Bonus",
  CORP_ACTION: "Corporate action",
  CARD_SPEND: "Card spend",
  CARD_PAYMENT: "Card payment",
  MATURITY: "Maturity",
  OPENING_BALANCE: "Opening balance",
  GRANT: "Grant",
  VEST: "Vest",
  EXERCISE: "Exercise",
  EXPIRE: "Expiry",
};

/** A type read from a file or stored before a label existed: the label when known, else the code in plain words. */
export const txnTypeLabel = (t: string): string =>
  Object.hasOwn(TRANSACTION_TYPE_LABELS, t) ? TRANSACTION_TYPE_LABELS[t as TransactionType] : t.toLowerCase().replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

export const KIND_LABELS: Record<InstrumentKind, string> = {
  equity: "Equity",
  etf: "ETF",
  mf: "Mutual fund",
  sgb: "SGB",
  bond: "Bond",
  sdi: "SDI",
  fd: "Fixed deposit",
  option_grant: "Option grant",
  gold_physical: "Physical gold",
  real_estate: "Property",
  nps_scheme: "NPS scheme",
  cash: "Cash",
  index: "Index",
};

export const ACCOUNT_TYPE_LABELS: Record<AccountType, string> = {
  bank: "Bank",
  broker: "Broker",
  mf_folio_set: "MF folios",
  esop_plan: "ESOP plan",
  fd_platform: "FD platform",
  bond_platform: "Bond platform",
  epf: "EPF",
  ppf: "PPF",
  nps: "NPS",
  credit_card: "Credit card",
  physical: "Physical assets",
  property: "Property",
};

export const GEO_LABELS: Record<Geography, string> = { india: "India", us: "US", singapore: "Singapore", global: "Global" };
export const ASSET_CLASS_LABELS: Record<AssetClass, string> = {
  equity: "Equity",
  debt: "Debt",
  gold: "Gold & silver",
  real_estate: "Real estate",
  cash: "Cash",
  liability: "Liabilities",
  projected: "Projected",
};
export const LIQUIDITY_LABELS: Record<Liquidity, string> = { liquid: "Liquid", locked: "Locked", illiquid: "Illiquid" };
