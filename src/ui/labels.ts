import type { AccountType, AssetClass, Geography, InstrumentKind, Liquidity } from "@/core/model/enums";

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
  gold: "Gold",
  real_estate: "Real estate",
  cash: "Cash",
  liability: "Liabilities",
  projected: "Projected",
};
export const LIQUIDITY_LABELS: Record<Liquidity, string> = { liquid: "Liquid", locked: "Locked", illiquid: "Illiquid" };
