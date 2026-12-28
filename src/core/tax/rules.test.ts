import { describe, expect, it } from "vitest";
import {
  ACT_2025_FROM,
  CARRY_FORWARD_YEARS,
  CHANGE_2024,
  COST_INFLATION_INDEX,
  GAIN_RULES,
  GRANDFATHER_DAY,
  LTCG_TAXED_FROM,
  REASON_CODES,
  S50AA_FROM,
  SPECIFIED_FUND_REDEFINED,
  TAX_CLASSES,
  cessFor,
  exemptionFor,
  ruleFor,
  sectionOn,
  surchargeCapFor,
  type GainRule,
  type RateSpec,
  type TaxClass,
} from "./rules";

const show = (r: RateSpec | undefined): string => (!r ? "-" : r.type === "flat" ? `${r.percent}%` : r.type);
/** months, short rate, long rate, long section under each Act. */
const brief = (r: GainRule | null): string => (r ? `${r.row}: ${r.longTermMonths ?? "always short"} | ${show(r.short.rate)} | ${show(r.long?.rate)}${r.long?.indexed ? " indexed" : ""}${r.longAlt ? ` or ${show(r.longAlt.rate)}${r.longAlt.indexed ? " indexed" : ""}` : ""}` : "none");
const at = (taxClass: TaxClass, sold: string, acquired = "2015-06-01", listed = false, extra: { event?: "sale" | "redemption"; heldFromIssue?: boolean } = {}) => brief(ruleFor({ taxClass, listed, sold, acquired, ...extra }));

describe("the dated rules table", () => {
  // A change here is a change in the law the app applies: make it on purpose, with the law's text beside it.
  it("the dates the rules turn on", () => {
    expect({ LTCG_TAXED_FROM, GRANDFATHER_DAY, S50AA_FROM, CHANGE_2024, SPECIFIED_FUND_REDEFINED, ACT_2025_FROM, CARRY_FORWARD_YEARS }).toEqual({
      LTCG_TAXED_FROM: "2018-04-01",
      GRANDFATHER_DAY: "2018-01-31",
      S50AA_FROM: "2023-04-01",
      CHANGE_2024: "2024-07-23",
      SPECIFIED_FUND_REDEFINED: "2025-04-01",
      ACT_2025_FROM: "2026-04-01",
      CARRY_FORWARD_YEARS: 8,
    });
  });

  it("shares and equity funds: exempt, then 15% / 10%, then 20% / 12.5%", () => {
    for (const c of ["listed_equity", "equity_fund"] as const) {
      expect([at(c, "2018-03-31"), at(c, "2018-04-01"), at(c, "2024-07-22"), at(c, "2024-07-23"), at(c, "2026-04-01")]).toEqual([
        "shares, to Mar 2018: 12 | 15% | exempt",
        "shares, to Jul 2024: 12 | 15% | 10%",
        "shares, to Jul 2024: 12 | 15% | 10%",
        "shares: 12 | 20% | 12.5%",
        "shares: 12 | 20% | 12.5%",
      ]);
    }
    expect(ruleFor({ taxClass: "listed_equity", listed: true, sold: "2018-03-31", acquired: "2015-01-01" })!.stepUp2018).toBeUndefined();
    expect(ruleFor({ taxClass: "listed_equity", listed: true, sold: "2018-04-01", acquired: "2015-01-01" })!.stepUp2018).toBe(true);
    expect([at("business_trust", "2024-07-22"), at("business_trust", "2024-07-23")]).toEqual(["trust, to Jul 2024: 36 | 15% | 10%", "trust: 12 | 20% | 12.5%"]);
  });

  it("debt funds: by the day the unit was BOUGHT from 1 Apr 2023; before it 36 months and 20% indexed, then 24 months and 12.5%", () => {
    expect([at("debt_fund", "2024-07-22", "2023-03-31"), at("debt_fund", "2024-07-23", "2023-03-31"), at("debt_fund", "2024-07-23", "2023-04-01"), at("debt_fund", "2030-01-01", "2023-04-01")]).toEqual([
      "debt fund, to Jul 2024: 36 | slab | 20% indexed",
      "debt fund: 24 | slab | 12.5%",
      "debt fund, bought from Apr 2023: always short | slab | -",
      "debt fund, bought from Apr 2023: always short | slab | -",
    ]);
    // a listed one: the same, 12 months once listed, and never sure
    expect([at("debt_fund", "2024-07-22", "2023-03-31", true), at("debt_fund", "2024-07-23", "2023-03-31", true), at("debt_fund", "2024-07-23", "2023-04-01", true)]).toEqual(["listed debt fund, to Jul 2024: 36 | slab | 20% indexed", "listed debt fund: 12 | slab | 12.5%", "listed debt fund, bought from Apr 2023: always short | slab | -"]);
    expect(GAIN_RULES.filter((r) => r.row.startsWith("listed debt fund")).every((r) => !r.sure && r.reason === "liquid_etf")).toBe(true);
  });

  it("gold, silver and international funds bought from 1 Apr 2023: always short-term until 31 Mar 2025, long-term possible after", () => {
    expect([at("other_fund", "2025-03-31", "2023-04-01", true), at("other_fund", "2025-04-01", "2023-04-01", true), at("other_fund", "2025-04-01", "2023-04-01", false)]).toEqual([
      "other fund, bought from Apr 2023, to Mar 2025: always short | slab | -",
      "listed other fund, bought from Apr 2023: 12 | slab | 12.5%",
      "other fund, bought from Apr 2023: 24 | slab | 12.5%",
    ]);
    expect([at("other_fund", "2024-07-22", "2023-03-31", true), at("other_fund", "2024-07-23", "2023-03-31", true), at("other_fund", "2024-07-23", "2023-03-31", false), at("other_fund", "2025-04-01", "2023-03-31", false)]).toEqual([
      "other fund, to Jul 2024: 36 | slab | 20% indexed",
      "listed other fund: 12 | slab | 12.5%",
      "other fund: 24 | slab | 12.5%",
      "other fund: 24 | slab | 12.5%",
    ]);
    expect([at("hybrid_fund", "2024-07-22"), at("hybrid_fund", "2024-07-23"), at("hybrid_fund", "2024-07-23", "2020-01-01", true)]).toEqual(["hybrid fund, to Jul 2024: 36 | slab | 20% indexed", "hybrid fund: 24 | slab | 12.5%", "listed hybrid fund: 12 | slab | 12.5%"]);
  });

  it("gold, bonds, foreign and unlisted shares, property", () => {
    expect([at("physical_gold", "2024-07-22"), at("physical_gold", "2024-07-23")]).toEqual(["gold, to Jul 2024: 36 | slab | 20% indexed", "gold: 24 | slab | 12.5%"]);
    expect([at("listed_bond", "2024-07-22"), at("listed_bond", "2024-07-23")]).toEqual(["listed bond, to Jul 2024: 12 | slab | 10%", "listed bond: 12 | slab | 12.5%"]);
    expect([at("unlisted_bond", "2024-07-22"), at("unlisted_bond", "2024-07-23")]).toEqual(["unlisted bond, to Jul 2024: 36 | slab | 20%", "unlisted bond: always short | slab | -"]);
    expect([at("mld", "2023-03-31"), at("mld", "2023-04-01")]).toEqual(["market-linked debenture, to Mar 2023: 12 | slab | 10%", "market-linked debenture: always short | slab | -"]);
    expect([at("foreign_share", "2024-07-22"), at("foreign_share", "2024-07-23"), at("foreign_fund", "2024-07-22"), at("foreign_fund", "2024-07-23")]).toEqual([
      "foreign share, to Jul 2024: 24 | slab | 20% indexed",
      "foreign share or fund: 24 | slab | 12.5%",
      "foreign fund, to Jul 2024: 36 | slab | 20% indexed",
      "foreign share or fund: 24 | slab | 12.5%",
    ]);
    expect([at("unlisted_share", "2024-07-22"), at("unlisted_share", "2024-07-23")]).toEqual(["unlisted share, to Jul 2024: 24 | slab | 20% indexed", "unlisted share: 24 | slab | 12.5%"]);
    expect([at("property", "2024-07-22"), at("property", "2024-07-23", "2024-07-22"), at("property", "2027-01-01", "2024-07-23")]).toEqual([
      "property, to Jul 2024: 24 | slab | 20% indexed",
      "property, bought to Jul 2024: 24 | slab | 12.5% or 20% indexed",
      "property: 24 | slab | 12.5%",
    ]);
    expect(at("sdi", "2025-01-01")).toBe("securitised debt: 12 | slab | 12.5%");
    expect(ruleFor({ taxClass: "sdi", listed: true, sold: "2025-01-01", acquired: "2024-01-01" })!.sure).toBe(false);
  });

  it("Sovereign Gold Bonds: every entry", () => {
    const sgb = (sold: string, event: "sale" | "redemption", heldFromIssue?: boolean) => at("sgb", sold, "2019-01-01", true, { event, ...(heldFromIssue === undefined ? {} : { heldFromIssue }) });
    expect([sgb("2026-03-31", "redemption"), sgb("2026-04-01", "redemption", true), sgb("2026-04-01", "redemption", false), sgb("2026-04-01", "redemption")]).toEqual([
      "gold bond redeemed, to Mar 2026: 12 | exempt | exempt",
      "gold bond redeemed, held from issue: 12 | exempt | exempt",
      "gold bond redeemed: 12 | slab | 12.5%",
      "gold bond redeemed: 12 | slab | 12.5%",
    ]);
    expect([sgb("2024-07-22", "sale"), sgb("2024-07-23", "sale")]).toEqual(["gold bond sold, to Jul 2024: 12 | slab | 20% indexed or 10%", "gold bond sold: 12 | slab | 12.5%"]);
    expect(ruleFor({ taxClass: "sgb", listed: true, sold: "2024-07-22", acquired: "2019-01-01", event: "sale" })).toMatchObject({ sure: false, reason: "sgb_holding_before_2024" });
  });

  it("every class has an entry on every day, and each entry not sure says why", () => {
    const days = ["2015-01-01", "2018-03-31", "2018-04-01", "2023-03-31", "2023-04-01", "2024-07-22", "2024-07-23", "2025-03-31", "2025-04-01", "2026-03-31", "2026-04-01", "2030-01-01"];
    for (const taxClass of TAX_CLASSES) for (const listed of [true, false]) for (const sold of days) for (const acquired of days.filter((d) => d <= sold)) for (const event of ["sale", "redemption"] as const) expect(ruleFor({ taxClass, listed, sold, acquired, event }), `${taxClass} ${sold} ${acquired}`).not.toBeNull();
    for (const r of GAIN_RULES) {
      expect(r.sure, r.row).toBe(r.reason === undefined);
      if (r.reason) expect(REASON_CODES).toContain(r.reason);
      // a long term needs a rate for it, and "always short" has none
      expect(r.long === null, r.row).toBe(r.longTermMonths === null);
    }
  });

  it("sections: the 1961 Act until 31 Mar 2026, the 2025 Act from 1 Apr 2026", () => {
    const r = ruleFor({ taxClass: "listed_equity", listed: true, sold: "2026-04-01", acquired: "2020-01-01" })!;
    expect([sectionOn(r.short, "2026-03-31"), sectionOn(r.short, "2026-04-01"), sectionOn(r.long!, "2026-03-31"), sectionOn(r.long!, "2026-04-01")]).toEqual(["111A", "196", "112A", "198"]);
    const debt = ruleFor({ taxClass: "debt_fund", listed: false, sold: "2026-04-01", acquired: "2024-01-01" })!;
    expect([sectionOn(debt.short, "2026-03-31"), sectionOn(debt.short, "2026-04-01")]).toEqual(["50AA", "76"]);
    const gold = ruleFor({ taxClass: "physical_gold", listed: false, sold: "2026-04-01", acquired: "2020-01-01" })!;
    expect([sectionOn(gold.long!, "2026-03-31"), sectionOn(gold.long!, "2026-04-01"), sectionOn(gold.short, "2026-04-01")]).toEqual(["112", "197", null]);
  });

  it("yearly exemption, cost inflation index, cess and the surcharge cap", () => {
    expect([2017, 2018, 2023, 2024, 2025, 2030].map((fy) => exemptionFor(fy)?.limit ?? null)).toEqual([null, "100000", "100000", "125000", "125000", "125000"]);
    expect([2023, 2024, 2025].map((fy) => exemptionFor(fy)?.sharedAcrossRates === true)).toEqual([false, true, false]);
    // 2001-02 to 2017-18 as the Gazette prints them (CBDT Notification 44/2017, S.O. 1790(E)); later years as notified since
    expect(COST_INFLATION_INDEX).toEqual({
      ...{ 2001: 100, 2002: 105, 2003: 109, 2004: 113, 2005: 117, 2006: 122, 2007: 129, 2008: 137, 2009: 148, 2010: 167, 2011: 184, 2012: 200, 2013: 220, 2014: 240, 2015: 254, 2016: 264, 2017: 272 },
      ...{ 2018: 280, 2019: 289, 2020: 301, 2021: 317, 2022: 331, 2023: 348, 2024: 363, 2025: 376, 2026: 384 },
    });
    // every year from the base to the last is there: no lot first held in between is left without its index
    expect(Array.from({ length: 2026 - 2001 + 1 }, (_, n) => 2001 + n).filter((fy) => COST_INFLATION_INDEX[fy] === undefined)).toEqual([]);
    expect([2016, 2017, 2018, 2026].map(cessFor)).toEqual([null, "3", "4", "4"]);
    expect([surchargeCapFor("111A", 2018), surchargeCapFor("111A", 2019), surchargeCapFor("112A", 2019), surchargeCapFor("112", 2021), surchargeCapFor("112", 2022), surchargeCapFor("normal", 2026)]).toEqual([null, "15", "15", null, "15", null]);
  });
});
