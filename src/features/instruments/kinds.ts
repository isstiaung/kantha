// What the instrument form knows of each kind. An add-on's kinds are added here when it is installed.

import type { InstrumentKind, OwnInstrumentKind } from "@/core/model/enums";
import type { InstrumentInput } from "@/core/repo";

/** Sensible defaults when the user picks a kind. */
export const KIND_DEFAULTS: Readonly<Record<OwnInstrumentKind, Partial<InstrumentInput>> & Partial<Record<InstrumentKind, Partial<InstrumentInput>>>> = {
  equity: { assetClass: "equity", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
  etf: { assetClass: "equity", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
  mf: { assetClass: "equity", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
  sgb: { assetClass: "gold", geography: "india", currency: "INR", liquidity: "locked", manualValued: false },
  bond: { assetClass: "debt", geography: "india", currency: "INR", liquidity: "illiquid", manualValued: true },
  sdi: { assetClass: "debt", geography: "india", currency: "INR", liquidity: "illiquid", manualValued: true },
  fd: { assetClass: "debt", geography: "india", currency: "INR", liquidity: "locked", manualValued: true },
  option_grant: { assetClass: "projected", geography: "us", currency: "USD", liquidity: "illiquid", manualValued: false },
  gold_physical: { assetClass: "gold", geography: "india", currency: "INR", liquidity: "illiquid", manualValued: false },
  real_estate: { assetClass: "real_estate", geography: "india", currency: "INR", liquidity: "illiquid", manualValued: false, priceSource: "manual" },
  nps_scheme: { assetClass: "debt", geography: "india", currency: "INR", liquidity: "locked", manualValued: false },
  cash: { assetClass: "cash", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
  index: { assetClass: "equity", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
};
