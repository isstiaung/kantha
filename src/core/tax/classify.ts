// The class the tax law puts a holding in, from what the app knows about it. Pure TS: no DB, no Tauri, no DOM.
//
// The rules are general and stated here; none names a scheme, a company or an owner's row.
//
//  1. An account that is a retirement scheme (EPF, PPF, NPS) holds no capital asset under these rules, whatever is in it; a
//     bank deposit (FD, RD) pays INTEREST, not a gain; cash, an index and an option grant are not sold as capital assets.
//  2. A share: listed in India when the app has it on NSE or BSE; abroad when its geography, exchange or ISIN is not Indian
//     (not "listed in India", so the unlisted-share rules apply); a REIT's or InvIT's unit by the words in its name, or by the
//     security type in its ISIN (23 and 25, never sure on that alone).
//  3. A fund (mutual fund or ETF) by how much it keeps in domestic shares and in debt, which the app reads from its names in
//     the words SEBI's scheme categories use, after the class the app already gave it:
//       gold or silver                                   -> other   (35% or less in domestic shares, 65% or less in debt)
//       a name saying it invests abroad                  -> other
//       a fund of funds                                  -> debt when the app has it as debt; else NOT SURE: equity when it
//                                                           says it holds an ETF, other when it does not
//       the app has it as debt, or "conservative hybrid" -> debt    (over 65% in debt)
//       "balanced hybrid"                                -> hybrid  (40% to 60% in shares)
//       "aggressive hybrid", "equity hybrid", "arbitrage", "equity savings" -> equity (65% or more by the category's rule)
//       balanced advantage, dynamic asset allocation, multi asset, retirement, children's, any other "hybrid" or "balanced"
//                                                        -> equity, NOT SURE: the name does not say the mix
//       anything else the app has as equity              -> equity
//     The owner's answer for a fund ("how this fund is taxed") wins over all of it and is always sure.
//  4. A bond: a market-linked debenture by its name; listed when the app has an exchange for it; with an ISIN and no exchange
//     taken as listed, with neither as unlisted, and in both cases not sure.

import type { Instrument } from "@/core/db/schema";
import type { AccountType, InstrumentKind, OwnInstrumentKind } from "@/core/model/enums";
import type { ReasonCode, TaxClass } from "./rules";

/** How a fund is taxed, by what it holds: the two thresholds the law uses (65% domestic listed shares; 65% debt; 35% domestic shares). */
export const FUND_TAX_KINDS = ["equity", "hybrid", "debt", "other"] as const;
export type FundTaxKind = (typeof FUND_TAX_KINDS)[number];

/** What a holding that is not a capital asset under these rules pays instead. */
export type NotCapitalKind = "interest" | "retirement" | "salary" | "cash" | "none";

export type TaxInstrument = Pick<Instrument, "kind" | "assetClass" | "subClass" | "geography" | "exchange" | "isin" | "identifiers" | "name" | "symbol">;

export type TaxClassification =
  | {
      capital: true;
      /** The key the owner's answers and the 31 Jan 2018 values are stored under (`taxKey`). */
      key: string;
      taxClass: TaxClass;
      /** Listed on an exchange in India: decides the holding period of fund units and bonds. */
      listed: boolean;
      /** For a fund, the kind it was taken as. */
      fundKind: FundTaxKind | null;
      sure: boolean;
      reason: ReasonCode | null;
    }
  | { capital: false; key: string; instead: NotCapitalKind };

/**
 * The key an instrument's tax answers are kept under, one that holds after everything is imported again: its ISIN, else its
 * symbol, else its name as the statement prints it. Never a row id.
 */
export function taxKey(i: Pick<Instrument, "isin" | "symbol" | "name">): string {
  const isin = i.isin?.trim().toUpperCase();
  if (isin) return isin;
  const symbol = i.symbol?.trim();
  return symbol ? `symbol:${symbol}` : `name:${i.name.trim()}`;
}

/** The kinds one word settles: not a capital asset, or an unlisted one of one class. Shares, funds and bonds take more (`classify`). */
export const CLASS_OF_KIND: ReadonlyMap<InstrumentKind, { instead: NotCapitalKind } | { taxClass: TaxClass }> = new Map<InstrumentKind, { instead: NotCapitalKind } | { taxClass: TaxClass }>([
  ["fd", { instead: "interest" }],
  ["nps_scheme", { instead: "retirement" }],
  ["option_grant", { instead: "salary" }],
  ["cash", { instead: "cash" }],
  ["index", { instead: "none" }],
  ["gold_physical", { taxClass: "physical_gold" }],
  ["real_estate", { taxClass: "property" }],
]);

const INDIAN_EXCHANGES: ReadonlySet<string> = new Set(["NSE", "BSE"]);
const RETIREMENT_ACCOUNTS: ReadonlySet<AccountType> = new Set(["epf", "ppf", "nps"]);

const TRUST_NAME = /\bREIT\b|\bINVIT\b|\b(?:REAL ESTATE|INFRASTRUCTURE)(?: INVESTMENT)? TRUST\b/;
/** IN + E + four of the issuer + two of the security type: 23 an InvIT's unit, 25 a REIT's. */
const TRUST_ISIN = /^INE.{4}(?:23|25)/;
const MLD_NAME = /\bMLD\b|\bMARKET[- ]LINKED\b/;

const ABROAD =
  /\b(?:INTERNATIONAL|OVERSEAS|GLOBAL|WORLD|FOREIGN|NASDAQ|NYSE|S&P ?500|FANG\+?|US|U\.S\.|USA|AMERICAN?|CHINA|HANG SENG|JAPAN|EUROPE(?:AN)?|ASEAN|ASIAN?|TAIWAN|EMERGING MARKETS?|DEVELOPED (?:MARKETS?|WORLD))(?![A-Z])/;
const FUND_OF_FUNDS = /\bFOF\b|\bFUNDS? OF FUNDS?\b/;
const DEBT_BY_CATEGORY = /\bCONSERVATIVE HYBRID\b/;
const HYBRID_BY_CATEGORY = /\bBALANCED HYBRID\b/;
const EQUITY_BY_CATEGORY = /\bAGGRESSIVE HYBRID\b|\bEQUITY HYBRID\b|\bHYBRID EQUITY\b|\bARBITRAGE\b|\bEQUITY SAVINGS?\b/;
const MIX_NOT_SAID = /\bBALANCED\b|\bHYBRID\b|\bASSET ALLOCAT(?:ION|OR)\b|\bMULTI[- ]?ASSET\b|\bRETIREMENT\b|\bCHILD(?:REN)?(?:'?S)?\b/;

function namesOf(i: TaxInstrument): string {
  return [i.symbol, i.name, i.identifiers?.["amfi_name"]].filter(Boolean).join(" | ").toUpperCase();
}

function isAbroad(i: TaxInstrument): boolean {
  if (i.geography !== "india") return true;
  if (i.exchange && !INDIAN_EXCHANGES.has(i.exchange.trim().toUpperCase())) return true;
  const isin = i.isin?.trim().toUpperCase();
  return !!isin && !isin.startsWith("IN");
}

/** How a fund in India is taxed, read from the app's class for it and from its names; see the rule at the top. */
export function fundTaxKind(i: TaxInstrument): { kind: FundTaxKind; sure: boolean; reason: ReasonCode | null } {
  const text = namesOf(i);
  const sure = (kind: FundTaxKind) => ({ kind, sure: true, reason: null });
  const unsure = (kind: FundTaxKind, reason: ReasonCode) => ({ kind, sure: false, reason });
  if (i.assetClass === "gold") return sure("other");
  if (ABROAD.test(text)) return sure("other");
  if (FUND_OF_FUNDS.test(text)) {
    if (i.assetClass === "debt") return sure("debt");
    return unsure(/\bETF\b|\bEXCHANGE TRADED\b/.test(text) ? "equity" : "other", "fund_of_funds");
  }
  if (i.assetClass === "debt" || DEBT_BY_CATEGORY.test(text)) return sure("debt");
  if (i.assetClass !== "equity") return unsure("other", "fund_mix_not_known");
  if (HYBRID_BY_CATEGORY.test(text)) return sure("hybrid");
  if (EQUITY_BY_CATEGORY.test(text)) return sure("equity");
  if (MIX_NOT_SAID.test(text)) return unsure("equity", "fund_mix_not_known");
  return sure("equity");
}

const FUND_CLASS: Record<FundTaxKind, TaxClass> = { equity: "equity_fund", hybrid: "hybrid_fund", debt: "debt_fund", other: "other_fund" };

/**
 * The legal class of a holding. `fundKinds` is the owner's answer per fund, keyed by `taxKey`; it applies to mutual funds and
 * ETFs in India only.
 */
export function classify(i: TaxInstrument, accountType: AccountType | null, fundKinds: Readonly<Record<string, FundTaxKind>> = {}): TaxClassification {
  const key = taxKey(i);
  const not = (instead: NotCapitalKind): TaxClassification => ({ capital: false, key, instead });
  const is = (taxClass: TaxClass, listed: boolean, reason: ReasonCode | null = null, fundKind: FundTaxKind | null = null): TaxClassification => ({
    capital: true,
    key,
    taxClass,
    listed,
    fundKind,
    sure: reason === null,
    reason,
  });
  if (accountType !== null && RETIREMENT_ACCOUNTS.has(accountType)) return not("retirement");
  const abroad = isAbroad(i);
  const exchange = i.exchange?.trim().toUpperCase() ?? "";
  const isin = i.isin?.trim().toUpperCase() ?? "";
  const text = namesOf(i);
  const settled = CLASS_OF_KIND.get(i.kind);
  if (settled) return "instead" in settled ? not(settled.instead) : is(settled.taxClass, false);
  switch (i.kind as Exclude<OwnInstrumentKind, "fd" | "nps_scheme" | "option_grant" | "cash" | "index" | "gold_physical" | "real_estate">) {
    case "sgb":
      return is("sgb", true);
    case "sdi":
      return is("sdi", true);
    case "bond":
      if (MLD_NAME.test(text)) return is("mld", INDIAN_EXCHANGES.has(exchange));
      if (INDIAN_EXCHANGES.has(exchange)) return is("listed_bond", true);
      return isin ? is("listed_bond", true, "listing_not_known") : is("unlisted_bond", false, "listing_not_known");
    case "equity":
      if (abroad) return is("foreign_share", false);
      if (TRUST_NAME.test(text)) return is("business_trust", true);
      if (TRUST_ISIN.test(isin)) return is("business_trust", true, "business_trust_by_isin");
      if (INDIAN_EXCHANGES.has(exchange)) return is("listed_equity", true);
      // an employer's share with no exchange on record, or a share with no ISIN: unlisted is the likelier
      if (accountType === "esop_plan" || !isin) return is("unlisted_share", false, "listing_not_known");
      return is("listed_equity", true, "listing_not_known");
    case "etf":
    case "mf": {
      if (abroad) return is("foreign_fund", false);
      const listed = i.kind === "etf";
      if (listed && TRUST_NAME.test(text)) return is("business_trust", true);
      const said = fundKinds[key];
      if (said) return is(FUND_CLASS[said], listed, null, said);
      const read = fundTaxKind(i);
      return is(FUND_CLASS[read.kind], listed, read.reason, read.kind);
    }
  }
}
