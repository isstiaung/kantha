import type { AccountStatus, AccountType, AssetClass, Geography, InstrumentKind, Liquidity, TransactionType } from "@/core/model/enums";
import { ACCOUNT_TYPE_KEYS, ASSET_CLASS_KEYS, INSTRUMENT_KIND_KEYS } from "@/core/model/labelKeys";
import { currentLocale, t, type StringKey } from "@/strings";

/**
 * A map of labels that reads the catalog, and the keys, each time a label is asked for (the language is set after modules
 * load, and an add-on brings kinds of its own), so `KIND_LABELS[kind]`, `Object.entries(KIND_LABELS)` and `KIND_LABELS[x] ?? x`
 * go on working as with a plain object.
 */
function labels<K extends string>(keys: Readonly<Partial<Record<K, StringKey>>>): Record<K, string> {
  const read = (k: string | symbol): string | undefined => (typeof k === "string" && Object.hasOwn(keys, k) ? t(keys[k as K]!) : undefined);
  return new Proxy({} as Record<K, string>, {
    get: (_, k) => read(k),
    has: (_, k) => Object.hasOwn(keys, k),
    ownKeys: () => Object.keys(keys),
    getOwnPropertyDescriptor: (_, k) => (Object.hasOwn(keys, k) ? { enumerable: true, configurable: true, value: read(k) } : undefined),
  });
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

export const KIND_LABELS: Readonly<Record<InstrumentKind, string>> = labels<InstrumentKind>(INSTRUMENT_KIND_KEYS);

export const ACCOUNT_TYPE_LABELS: Readonly<Record<AccountType, string>> = labels<AccountType>(ACCOUNT_TYPE_KEYS);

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

export const ASSET_CLASS_LABELS: Readonly<Record<AssetClass, string>> = labels<AssetClass>(ASSET_CLASS_KEYS);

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
