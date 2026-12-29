// What the instrument form knows of each kind. An add-on's kinds are added here when it is installed.

import type { InstrumentKind, OwnInstrumentKind } from "@/core/model/enums";
import type { InstrumentInput } from "@/core/repo";
import type { StringKey } from "@/strings";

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
  nps_scheme: { assetClass: "debt", geography: "india", currency: "INR", liquidity: "locked", manualValued: false },
  cash: { assetClass: "cash", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
  index: { assetClass: "equity", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
};

/** The code a kind's prices are looked up by, beside the Yahoo ticker: where it is kept, and the words for it. */
export interface KindIdentifier {
  identifier: string;
  label: StringKey;
  hint: StringKey;
  /** The price source, on the Instruments page ({code}). */
  source: StringKey;
}
const FUND_CODE: KindIdentifier = { identifier: "amfi", label: "instruments.form.amfiCode", hint: "instruments.form.amfiCodeHint", source: "instruments.source.amfi" };
export const KIND_IDENTIFIERS: ReadonlyMap<InstrumentKind, KindIdentifier> = new Map([["mf", FUND_CODE]]);
/** A kind with no code of its own is asked for a fund's: an ETF has one too. */
export const identifierOf = (kind: InstrumentKind): KindIdentifier => KIND_IDENTIFIERS.get(kind) ?? FUND_CODE;
export const allIdentifiers = (): KindIdentifier[] => [...KIND_IDENTIFIERS.values()];
/** The codes of the other kinds: a holding that becomes this kind keeps none of them. */
export const codesNotOf = (kind: InstrumentKind): string[] =>
  allIdentifiers().map((k) => k.identifier).filter((code) => code !== KIND_IDENTIFIERS.get(kind)?.identifier);
