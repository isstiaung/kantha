// What a fund or pension scheme invests in, read from its name: an Indian fund ISIN says only that it is a fund. The rules
// read the words SEBI's scheme categories and the exchanges' ETF symbols use; none names a scheme. Pure.

import type { AssetClass, Liquidity } from "@/core/model/enums";

export interface HoldingClass {
  assetClass: AssetClass;
  subClass: string | null;
}

const LIQUID = /LIQUID|\bOVERNIGHT\b|\bMONEY MARKET\b/;
const DEBT = /GILT|G-?SEC\b|BOND|\bDEBT\b|\bDURATION\b|\bCREDIT RISK\b|\bBANKING (?:AND|&) PSU\b|\bFLOAT(?:ER|ING)\b|\bTREASURY\b|\bSDL\b|\bFIXED (?:MATURITY|TERM)\b|\bULTRA SHORT\b|\bSHORT TERM\b|\bINCOME\b|\bCONSERVATIVE HYBRID\b/;
/** A fund that says it holds shares does, whatever else its name says ("Equity & Bond", "Hybrid Equity", "Equity Income"). */
const SHARES = /\bEQUIT(?:Y|IES)\b|\bELSS\b|\bAGGRESSIVE\b/;

/**
 * The class a fund's names give it, or null when they say nothing but "shares" (index, large cap, a balanced fund that moves
 * between the two): then it stays equity until the owner says otherwise. Silver is kept with gold.
 */
export function fundClassFromNames(names: readonly (string | null | undefined)[]): HoldingClass | null {
  const text = names
    .filter(Boolean)
    .join(" | ")
    .toUpperCase()
    // the payout option printed in full is no income fund
    .replace(/INCOME DISTRIBUTION(?: CUM CAPITAL WITHDRAWAL)?/g, " ");
  if (/GOLD(?!EN|MAN)/.test(text)) return { assetClass: "gold", subClass: /SILVER/.test(text) ? null : "Gold fund" };
  if (/SILVER/.test(text)) return { assetClass: "gold", subClass: "Silver fund" };
  if (SHARES.test(text)) return null;
  if (LIQUID.test(text)) return { assetClass: "debt", subClass: "Liquid" };
  return DEBT.test(text) ? { assetClass: "debt", subClass: "Debt fund" } : null;
}

/** A pension scheme by the app's symbol for it (NPS-<manager>-<scheme>-T<tier>[-DIRECT]): E holds shares, the others debt; Tier I is locked. */
export function npsClass(symbol: string | null | undefined): HoldingClass & { liquidity: Liquidity } {
  const m = symbol?.match(/^NPS-[A-Z]+-([A-Z]+)-T([12])(?:-DIRECT)?$/);
  return { assetClass: m?.[1] === "E" ? "equity" : "debt", subClass: m ? `NPS-${m[1]}` : "NPS", liquidity: m?.[2] === "2" ? "liquid" : "locked" };
}
