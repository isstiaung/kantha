// The catalog key of each kind's name, for the pages and the exports alike. An add-on's kinds are added here when it is installed.

import type { StringKey } from "@/strings";
import type { AccountType, AssetClass, InstrumentKind, OwnAccountType, OwnAssetClass, OwnInstrumentKind } from "./enums";

export const ASSET_CLASS_KEYS: Readonly<Record<OwnAssetClass, StringKey> & Partial<Record<AssetClass, StringKey>>> = {
  equity: "app.labels.assetClass.equity",
  debt: "app.labels.assetClass.debt",
  gold: "app.labels.assetClass.gold",
  real_estate: "app.labels.assetClass.real_estate",
  cash: "app.labels.assetClass.cash",
  liability: "app.labels.assetClass.liability",
  projected: "app.labels.assetClass.projected",
};

export const INSTRUMENT_KIND_KEYS: Readonly<Record<OwnInstrumentKind, StringKey> & Partial<Record<InstrumentKind, StringKey>>> = {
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
};

export const ACCOUNT_TYPE_KEYS: Readonly<Record<OwnAccountType, StringKey> & Partial<Record<AccountType, StringKey>>> = {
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
};
