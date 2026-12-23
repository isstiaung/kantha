import type { AccountStatus, AccountType, AssetClass, Geography, InstrumentKind, Liquidity, TransactionType } from "@/core/model/enums";
import { currentLocale, t, type StringKey } from "@/strings";

/**
 * A map of labels that reads the catalog each time a label is asked for (the language is set after modules load), so
 * `KIND_LABELS[kind]`, `Object.entries(KIND_LABELS)` and `KIND_LABELS[x] ?? x` go on working as with a plain object.
 */
function labels<K extends string>(keys: Record<K, StringKey>): Record<K, string> {
  const out = {} as Record<K, string>;
  for (const k of Object.keys(keys) as K[]) Object.defineProperty(out, k, { enumerable: true, get: () => t(keys[k]) });
  return out;
}

/** A ledger row's type as the pages name it: never the stored code. */
export const TRANSACTION_TYPE_LABELS: Record<TransactionType, string> = labels<TransactionType>({
  BUY: "app.labels.transactionType.BUY",
  SELL: "app.labels.transactionType.SELL",
  DIVIDEND: "app.labels.transactionType.DIVIDEND",
  INTEREST: "app.labels.transactionType.INTEREST",
  COUPON: "app.labels.transactionType.COUPON",
  REWARD: "app.labels.transactionType.REWARD",
  DEPOSIT: "app.labels.transactionType.DEPOSIT",
  WITHDRAWAL: "app.labels.transactionType.WITHDRAWAL",
  FEE: "app.labels.transactionType.FEE",
  TAX: "app.labels.transactionType.TAX",
  SPLIT: "app.labels.transactionType.SPLIT",
  BONUS: "app.labels.transactionType.BONUS",
  CORP_ACTION: "app.labels.transactionType.CORP_ACTION",
  CARD_SPEND: "app.labels.transactionType.CARD_SPEND",
  CARD_PAYMENT: "app.labels.transactionType.CARD_PAYMENT",
  MATURITY: "app.labels.transactionType.MATURITY",
  OPENING_BALANCE: "app.labels.transactionType.OPENING_BALANCE",
  GRANT: "app.labels.transactionType.GRANT",
  VEST: "app.labels.transactionType.VEST",
  EXERCISE: "app.labels.transactionType.EXERCISE",
  EXPIRE: "app.labels.transactionType.EXPIRE",
});

/** A type read from a file or stored before a label existed: the label when known, else the code in plain words. */
export const txnTypeLabel = (type: string): string =>
  Object.hasOwn(TRANSACTION_TYPE_LABELS, type) ? TRANSACTION_TYPE_LABELS[type as TransactionType] : type.toLowerCase().replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

export const KIND_LABELS: Record<InstrumentKind, string> = labels<InstrumentKind>({
  equity: "app.labels.instrumentKind.equity",
  etf: "app.labels.instrumentKind.etf",
  mf: "app.labels.instrumentKind.mf",
  sgb: "app.labels.instrumentKind.sgb",
  bond: "app.labels.instrumentKind.bond",
  sdi: "app.labels.instrumentKind.sdi",
  fd: "app.labels.instrumentKind.fd",
  option_grant: "app.labels.instrumentKind.option_grant",
  gold_physical: "app.labels.instrumentKind.gold_physical",
  real_estate: "app.labels.instrumentKind.real_estate",
  nps_scheme: "app.labels.instrumentKind.nps_scheme",
  cash: "app.labels.instrumentKind.cash",
  index: "app.labels.instrumentKind.index",
});

export const ACCOUNT_TYPE_LABELS: Record<AccountType, string> = labels<AccountType>({
  bank: "app.labels.accountType.bank",
  broker: "app.labels.accountType.broker",
  mf_folio_set: "app.labels.accountType.mf_folio_set",
  esop_plan: "app.labels.accountType.esop_plan",
  fd_platform: "app.labels.accountType.fd_platform",
  bond_platform: "app.labels.accountType.bond_platform",
  epf: "app.labels.accountType.epf",
  ppf: "app.labels.accountType.ppf",
  nps: "app.labels.accountType.nps",
  credit_card: "app.labels.accountType.credit_card",
  physical: "app.labels.accountType.physical",
  property: "app.labels.accountType.property",
});

/** An account's status as the pages name it: never the stored value. */
export const ACCOUNT_STATUS_LABELS: Record<AccountStatus, string> = labels<AccountStatus>({
  active: "app.labels.accountStatus.active",
  dormant: "app.labels.accountStatus.dormant",
  closed: "app.labels.accountStatus.closed",
});

export const GEO_LABELS: Record<Geography, string> = labels<Geography>({
  india: "app.labels.geography.india",
  us: "app.labels.geography.us",
  singapore: "app.labels.geography.singapore",
  global: "app.labels.geography.global",
});

export const ASSET_CLASS_LABELS: Record<AssetClass, string> = labels<AssetClass>({
  equity: "app.labels.assetClass.equity",
  debt: "app.labels.assetClass.debt",
  gold: "app.labels.assetClass.gold",
  real_estate: "app.labels.assetClass.real_estate",
  cash: "app.labels.assetClass.cash",
  liability: "app.labels.assetClass.liability",
  projected: "app.labels.assetClass.projected",
});

export const LIQUIDITY_LABELS: Record<Liquidity, string> = labels<Liquidity>({
  liquid: "app.labels.liquidity.liquid",
  locked: "app.labels.liquidity.locked",
  illiquid: "app.labels.liquidity.illiquid",
});

/** A country's name for its stored two-letter code ("IN" → "India"); the code itself when the language has no name for it. */
export function countryLabel(code: string): string {
  try {
    return new Intl.DisplayNames([currentLocale()], { type: "region" }).of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}
