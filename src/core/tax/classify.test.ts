import { describe, expect, it } from "vitest";
import type { AccountType } from "@/core/model/enums";
import { mkInstrument } from "@/core/engine/testutil";
import { classify, taxKey, type TaxClassification } from "./classify";

type Spec = Parameters<typeof mkInstrument>[0];
const brief = (c: TaxClassification): string => (c.capital ? `${c.taxClass}${c.listed ? " listed" : ""}${c.sure ? "" : ` ? ${c.reason}`}` : `not capital: ${c.instead}`);
const of = (spec: Spec, account: AccountType | null = "broker") => brief(classify(mkInstrument(spec), account));

describe("classify: the legal class of a holding", () => {
  it.each<[string, Spec, AccountType | null, string]>([
    ["a share on NSE", { kind: "equity", exchange: "NSE", isin: "INE000A01011" }, "broker", "listed_equity listed"],
    ["a share on BSE", { kind: "equity", exchange: "BSE", isin: "INE000A01011" }, "broker", "listed_equity listed"],
    ["a share with an Indian ISIN and no exchange", { kind: "equity", isin: "INE000A01011" }, "broker", "listed_equity listed ? listing_not_known"],
    ["a share with neither", { kind: "equity" }, "broker", "unlisted_share ? listing_not_known"],
    ["an employer's share with no exchange", { kind: "equity", isin: "INE000A01011" }, "esop_plan", "unlisted_share ? listing_not_known"],
    ["a share listed abroad", { kind: "equity", geography: "us", exchange: "US", currency: "USD" }, "broker", "foreign_share"],
    ["a foreign employer's share", { kind: "equity", geography: "us", currency: "USD" }, "esop_plan", "foreign_share"],
    ["a share with a foreign ISIN", { kind: "equity", isin: "US0000000001" }, "broker", "foreign_share"],
    ["a REIT by its name", { kind: "equity", exchange: "NSE", name: "Sample Office Parks REIT" }, "broker", "business_trust listed"],
    ["an InvIT by its name", { kind: "equity", exchange: "NSE", name: "Sample Infrastructure Investment Trust" }, "broker", "business_trust listed"],
    ["a trust by its ISIN alone", { kind: "equity", exchange: "NSE", name: "Sample Select", isin: "INE0AAA25010" }, "broker", "business_trust listed ? business_trust_by_isin"],
    ["an ETF listed abroad", { kind: "etf", geography: "us", exchange: "US", currency: "USD" }, "broker", "foreign_fund"],
    ["an equity ETF", { kind: "etf", exchange: "NSE", name: "Sample Nifty 50 ETF" }, "broker", "equity_fund listed"],
    ["an equity fund", { kind: "mf", name: "Sample Flexi Cap Fund Direct Growth" }, "mf_folio_set", "equity_fund"],
    ["a fund on an exchange platform is not listed", { kind: "mf", exchange: "BSE", name: "Sample Large Cap Fund" }, "broker", "equity_fund"],
    ["a debt fund", { kind: "mf", assetClass: "debt", subClass: "Debt fund", name: "Sample Corporate Bond Fund" }, "mf_folio_set", "debt_fund"],
    ["a liquid ETF", { kind: "etf", assetClass: "debt", subClass: "Liquid", exchange: "NSE", name: "Sample Liquid ETF" }, "broker", "debt_fund listed"],
    ["a gold ETF", { kind: "etf", assetClass: "gold", subClass: "Gold fund", exchange: "NSE", name: "Sample Gold ETF" }, "broker", "other_fund listed"],
    ["a silver fund", { kind: "mf", assetClass: "gold", subClass: "Silver fund", name: "Sample Silver Fund of Fund" }, "mf_folio_set", "other_fund"],
    ["a fund that says it invests abroad", { kind: "mf", name: "Sample US Equity Fund" }, "mf_folio_set", "other_fund"],
    ["an index of another country", { kind: "etf", exchange: "NSE", name: "Sample NASDAQ 100 ETF" }, "broker", "other_fund listed"],
    ["a fund of funds of ETFs", { kind: "mf", name: "Sample Nifty Next 50 ETF Fund of Funds" }, "mf_folio_set", "equity_fund ? fund_of_funds"],
    ["another fund of funds", { kind: "mf", name: "Sample Asset Allocator FoF" }, "mf_folio_set", "other_fund ? fund_of_funds"],
    ["a fund of debt funds", { kind: "mf", assetClass: "debt", name: "Sample Income Plus Fund of Funds" }, "mf_folio_set", "debt_fund"],
    ["a conservative hybrid fund", { kind: "mf", name: "Sample Conservative Hybrid Fund" }, "mf_folio_set", "debt_fund"],
    ["a balanced hybrid fund", { kind: "mf", name: "Sample Balanced Hybrid Fund" }, "mf_folio_set", "hybrid_fund"],
    ["an aggressive hybrid fund", { kind: "mf", name: "Sample Aggressive Hybrid Fund" }, "mf_folio_set", "equity_fund"],
    ["an arbitrage fund", { kind: "mf", name: "Sample Arbitrage Fund" }, "mf_folio_set", "equity_fund"],
    ["an equity savings fund", { kind: "mf", name: "Sample Equity Savings Fund" }, "mf_folio_set", "equity_fund"],
    ["a balanced advantage fund", { kind: "mf", name: "Sample Balanced Advantage Fund" }, "mf_folio_set", "equity_fund ? fund_mix_not_known"],
    ["a dynamic asset allocation fund", { kind: "mf", name: "Sample Dynamic Asset Allocation Fund" }, "mf_folio_set", "equity_fund ? fund_mix_not_known"],
    ["a multi asset fund, by the name AMFI gives it", { kind: "mf", name: "Sample Fund", identifiers: { amfi_name: "Sample Multi-Asset Allocation Fund - Direct - Growth" } }, "mf_folio_set", "equity_fund ? fund_mix_not_known"],
    ["a retirement fund", { kind: "mf", name: "Sample Retirement Fund" }, "mf_folio_set", "equity_fund ? fund_mix_not_known"],
    ["a Sovereign Gold Bond", { kind: "sgb", assetClass: "gold", exchange: "NSE" }, "broker", "sgb listed"],
    ["a bond on an exchange", { kind: "bond", assetClass: "debt", exchange: "NSE", isin: "INE000A07011" }, "broker", "listed_bond listed"],
    ["a bond with an ISIN and no exchange", { kind: "bond", assetClass: "debt", isin: "INE000A07011" }, "bond_platform", "listed_bond listed ? listing_not_known"],
    ["a bond with neither", { kind: "bond", assetClass: "debt" }, "bond_platform", "unlisted_bond ? listing_not_known"],
    ["a market-linked debenture", { kind: "bond", assetClass: "debt", name: "Sample Finance MLD Series 4", exchange: "BSE" }, "broker", "mld listed"],
    ["a securitised debt instrument", { kind: "sdi", assetClass: "debt" }, "bond_platform", "sdi listed"],
    ["physical gold", { kind: "gold_physical", assetClass: "gold" }, "physical", "physical_gold"],
    ["land or a building", { kind: "real_estate", assetClass: "real_estate" }, "property", "property"],
    ["an FD", { kind: "fd", assetClass: "debt", subClass: "FD" }, "bank", "not capital: interest"],
    ["an RD", { kind: "fd", assetClass: "debt", subClass: "RD" }, "fd_platform", "not capital: interest"],
    ["a pension scheme", { kind: "nps_scheme", assetClass: "equity" }, "nps", "not capital: retirement"],
    ["anything in a provident fund account", { kind: "mf", assetClass: "debt" }, "epf", "not capital: retirement"],
    ["anything in a PPF account", { kind: "cash", assetClass: "cash" }, "ppf", "not capital: retirement"],
    ["an option grant", { kind: "option_grant" }, "esop_plan", "not capital: salary"],
    ["cash", { kind: "cash", assetClass: "cash" }, "bank", "not capital: cash"],
    ["an index", { kind: "index" }, null, "not capital: none"],
  ])("%s", (_what, spec, account, want) => {
    expect(of(spec, account)).toBe(want);
  });

  it("words inside other words do not make a fund foreign", () => {
    expect(of({ kind: "mf", name: "Sample Focused Business Cycle Fund" }, "mf_folio_set")).toBe("equity_fund");
    expect(of({ kind: "mf", name: "Sample Industrial Trust Opportunities Fund" }, "mf_folio_set")).toBe("equity_fund");
  });

  it("the owner's answer for a fund wins and is sure; it is kept under the ISIN, else the symbol, else the name", () => {
    const fund = mkInstrument({ kind: "mf", name: "Sample Balanced Advantage Fund", isin: "inf000a01aa1" });
    expect(taxKey(fund)).toBe("INF000A01AA1");
    expect(brief(classify(fund, "mf_folio_set", { INF000A01AA1: "hybrid" }))).toBe("hybrid_fund");
    expect(classify(fund, "mf_folio_set", { INF000A01AA1: "debt" })).toMatchObject({ taxClass: "debt_fund", fundKind: "debt", sure: true, reason: null });
    expect(taxKey(mkInstrument({ symbol: "ABC", name: "Abc Limited" }))).toBe("symbol:ABC");
    expect(taxKey(mkInstrument({ name: " Abc Limited " }))).toBe("name:Abc Limited");
    // not for a share, and not for a fund listed abroad
    expect(brief(classify(mkInstrument({ kind: "equity", exchange: "NSE", isin: "INE000A01011" }), "broker", { INE000A01011: "debt" }))).toBe("listed_equity listed");
  });
});
