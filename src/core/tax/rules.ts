// Indian income-tax rules on capital gains for a resident individual, AS DATA keyed by date. Pure TS: no DB, no Tauri, no DOM.
//
// Source of every entry: the Income-tax Acts of 1961 and 2025 and the Finance Acts, as checked on 25 Dec 2026; `row` is the
// entry's name. An entry that could not be confirmed carries `sure: false` and a reason code the page words. Nothing here is computed:
// classify.ts says which class a holding is, gains.ts applies the entry in force. A change in the law is a new dated entry,
// and rules.test.ts pins the dates and rates so that an edit is deliberate.
//
// The table covers a sale or redemption, from 1 Apr 2017 on, of what the classes below name. Where the Act has a further case
// that a statement does not show (shares sold off the exchange, say), the usual one is taken and gains.ts lists it among its
// assumptions; a sale no entry fits is taxed at the slab rates and never sure.

import type { IsoDate } from "@/core/model/dates";

/** The class the law puts a holding in. */
export const TAX_CLASSES = [
  "listed_equity", // a share listed in India, STT paid
  "equity_fund", // an equity-oriented fund's unit, listed or not
  "business_trust", // a REIT's or InvIT's unit
  "debt_fund", // a fund with over 65% in debt: "specified" by both definitions
  "hybrid_fund", // a fund with over 35% and under 65% in domestic shares
  "other_fund", // gold, silver, international and other funds with 35% or less in domestic shares and 65% or less in debt
  "physical_gold", // gold, silver, jewellery
  "sgb", // Sovereign Gold Bond
  "listed_bond", // a listed bond, debenture or NCD
  "unlisted_bond", // an unlisted bond or debenture
  "mld", // a market-linked debenture
  "sdi", // a securitised debt instrument
  "foreign_share", // a share listed only abroad
  "foreign_fund", // a fund's unit listed only abroad
  "unlisted_share", // an unlisted share, an employer's share from an ESOP or RSU
  "property", // land or a building
] as const;
export type TaxClass = (typeof TAX_CLASSES)[number];

/** Why a figure is not sure; the page words each code. Stable: stored nowhere, but tests and pages name them. */
export const REASON_CODES = [
  // the law, where it leaves room or could not be confirmed
  "liquid_etf", // no source names a liquid or debt ETF; the treatment follows from the definition
  "sdi_sale_not_confirmed", // holding period and rate on the sale of a securitised debt instrument
  "foreign_fund_holding_before_2024", // 36 months taken for a foreign fund's unit sold before 23 Jul 2024
  "fx_conversion_rule", // the return converts foreign-currency gains by its own rule, the app by its own rates
  "sgb_holding_before_2024", // 12 months (the Act) or 36 (several guides) for a bond sold on an exchange before 23 Jul 2024
  "exemption_split_2024", // FY 2024-25, how the one limit is shared between the 10% and the 12.5% gains
  "set_off_order", // which gain a loss is set against first is not laid down
  "surcharge_cap_start", // the years the 15% cap began
  "split_holding_period", // holding period of split or consolidated shares counted from the first purchase
  "outside_rules_sheet", // a date or case the rules here do not cover (a sale before 1 Apr 2017, a business trust before 1 Apr 2018)
  // what the app knows about the holding
  "fund_mix_not_known", // a fund whose name does not say how much it keeps in shares
  "fund_of_funds", // a fund of funds: what it counts as depends on the funds it holds
  "listing_not_known", // a share or bond with no exchange on record
  "business_trust_by_isin", // taken for a REIT or InvIT from its ISIN alone
  "sgb_issue_not_known", // a redemption from 1 Apr 2026: the ledger does not say the bond was held from issue to maturity
  "sold_more_than_held", // units sold that the ledger has no purchase for: no cost, no purchase day
  "held_before_2001", // bought before 1 Apr 2001: the value on that day may be taken as cost
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export type RateSpec = { type: "flat"; percent: string } | { type: "slab" } | { type: "exempt" };

/** The provision that charges the gain: it decides the bucket for set-off, the yearly exemption and the surcharge cap. */
export type Charge = "normal" | "111A" | "112" | "112A" | "exempt";

interface ActSections {
  act1961: string | null;
  act2025: string | null;
}

/** Each charging provision's section under the two Acts ("normal": the slab rates, no special section). */
export const CHARGE_SECTIONS: Readonly<Record<Charge, ActSections>> = {
  normal: { act1961: null, act2025: null },
  "111A": { act1961: "111A", act2025: "196" },
  "112": { act1961: "112", act2025: "197" },
  "112A": { act1961: "112A", act2025: "198" },
  exempt: { act1961: null, act2025: null },
};

export interface TermRule {
  rate: RateSpec;
  charge: Charge;
  /** The section to show, under the 1961 Act and under the 2025 Act (null: the normal rates, no special section). */
  act1961: string | null;
  act2025: string | null;
  /** Cost is raised by the cost inflation index (sales before 23 Jul 2024 only, and the property comparison). */
  indexed?: boolean;
}

export interface GainRule {
  /** The entry's name; a tax line carries it to say which entry it followed. */
  row: string;
  classes: readonly TaxClass[];
  /** Only listed units, or only unlisted ones; absent: both. */
  listed?: boolean;
  /** Sovereign Gold Bonds only: a sale on an exchange, or a redemption with the RBI. */
  event?: "sale" | "redemption";
  /** Sovereign Gold Bonds redeemed from 1 Apr 2026: only a bond held by an individual from its original issue to maturity. */
  heldFromIssue?: true;
  /** Sale-date window, inclusive. */
  soldFrom?: IsoDate;
  soldTo?: IsoDate;
  /** Acquisition-date window, inclusive (s.50AA is keyed by the day the unit was bought). */
  acquiredFrom?: IsoDate;
  acquiredTo?: IsoDate;
  /** Long-term when held for MORE than this many months. null: always short-term (s.50AA). */
  longTermMonths: number | null;
  short: TermRule;
  long: TermRule | null;
  /**
   * A second way to tax a long-term GAIN; the one giving less tax applies (s.112 proviso: 10% without indexation against 20%
   * with it; land and buildings bought before 23 Jul 2024: 20% with indexation against 12.5% without). A loss stays with `long`.
   */
  longAlt?: TermRule;
  /** Cost of a long-term lot bought before 1 Feb 2018 is stepped up to the 31 Jan 2018 value (s.55(2)(ac)). */
  stepUp2018?: boolean;
  sure: boolean;
  reason?: ReasonCode;
}

const flat = (percent: string): RateSpec => ({ type: "flat", percent });
const SLAB: RateSpec = { type: "slab" };

/** Short-term at the person's slab rates: no special section. */
const ST_SLAB: TermRule = { rate: SLAB, charge: "normal", act1961: null, act2025: null };
/** Deemed short-term whatever the holding period (s.50AA; 2025 Act s.76). */
const ST_50AA: TermRule = { rate: SLAB, charge: "normal", act1961: "50AA", act2025: "76" };
const st111A = (percent: string): TermRule => ({ rate: flat(percent), charge: "111A", act1961: "111A", act2025: "196" });
const lt112A = (percent: string): TermRule => ({ rate: flat(percent), charge: "112A", act1961: "112A", act2025: "198" });
const lt112 = (percent: string, indexed = false): TermRule => ({ rate: flat(percent), charge: "112", act1961: "112", act2025: "197", ...(indexed ? { indexed: true } : {}) });
const LT_EXEMPT_10_38: TermRule = { rate: { type: "exempt" }, charge: "exempt", act1961: "10(38)", act2025: null };
const SGB_EXEMPT: TermRule = { rate: { type: "exempt" }, charge: "exempt", act1961: "47(viic)", act2025: "70(1)(x)" };

/** The day the Finance (No. 2) Act 2024 changed holding periods and rates. */
export const CHANGE_2024: IsoDate = "2024-07-23";
/** s.112A begins; long-term gains on STT-paid equity are no longer exempt. */
export const LTCG_TAXED_FROM: IsoDate = "2018-04-01";
/** Lots bought up to this day take the 31 Jan 2018 value. */
export const GRANDFATHER_DAY: IsoDate = "2018-01-31";
/** s.50AA: specified fund units bought from this day are always short-term. */
export const S50AA_FROM: IsoDate = "2023-04-01";
/** The second definition of a specified fund applies to sales from this day (FY 2025-26). */
export const SPECIFIED_FUND_REDEFINED: IsoDate = "2025-04-01";
/** The Income-tax Act, 2025 applies to sales from this day; the Sovereign Gold Bond exemption narrows the same day. */
export const ACT_2025_FROM: IsoDate = "2026-04-01";
/** The rules cover sales from this day. */
export const RULES_FROM: IsoDate = "2017-04-01";

const D2024_BEFORE: IsoDate = "2024-07-22";
const EQUITY: readonly TaxClass[] = ["listed_equity", "equity_fund"];

/** The first entry that matches applies. */
export const GAIN_RULES: readonly GainRule[] = [
  // -- shares and equity-oriented funds -----------------------------------------------------------------------------------
  { row: "shares, to Mar 2018", classes: EQUITY, soldTo: "2018-03-31", longTermMonths: 12, short: st111A("15"), long: LT_EXEMPT_10_38, sure: true },
  { row: "shares, to Jul 2024", classes: EQUITY, soldFrom: LTCG_TAXED_FROM, soldTo: D2024_BEFORE, longTermMonths: 12, short: st111A("15"), long: lt112A("10"), stepUp2018: true, sure: true },
  { row: "shares", classes: EQUITY, soldFrom: CHANGE_2024, longTermMonths: 12, short: st111A("20"), long: lt112A("12.5"), stepUp2018: true, sure: true },
  // -- REIT and InvIT units; before 1 Apr 2018 not covered: taken as shares were, 36 months
  { row: "trust, to Mar 2018", classes: ["business_trust"], soldTo: "2018-03-31", longTermMonths: 36, short: st111A("15"), long: LT_EXEMPT_10_38, sure: false, reason: "outside_rules_sheet" },
  { row: "trust, to Jul 2024", classes: ["business_trust"], soldFrom: LTCG_TAXED_FROM, soldTo: D2024_BEFORE, longTermMonths: 36, short: st111A("15"), long: lt112A("10"), stepUp2018: true, sure: true },
  { row: "trust", classes: ["business_trust"], soldFrom: CHANGE_2024, longTermMonths: 12, short: st111A("20"), long: lt112A("12.5"), stepUp2018: true, sure: true },
  // -- funds with over 65% in debt; for the listed ones no source is certain ----------------------------------------------
  { row: "listed debt fund, bought from Apr 2023", classes: ["debt_fund"], listed: true, acquiredFrom: S50AA_FROM, longTermMonths: null, short: ST_50AA, long: null, sure: false, reason: "liquid_etf" },
  { row: "listed debt fund, to Jul 2024", classes: ["debt_fund"], listed: true, soldTo: D2024_BEFORE, longTermMonths: 36, short: ST_SLAB, long: lt112("20", true), sure: false, reason: "liquid_etf" },
  { row: "listed debt fund", classes: ["debt_fund"], listed: true, soldFrom: CHANGE_2024, longTermMonths: 12, short: ST_SLAB, long: lt112("12.5"), sure: false, reason: "liquid_etf" },
  { row: "debt fund, bought from Apr 2023", classes: ["debt_fund"], acquiredFrom: S50AA_FROM, longTermMonths: null, short: ST_50AA, long: null, sure: true },
  { row: "debt fund, to Jul 2024", classes: ["debt_fund"], soldTo: D2024_BEFORE, longTermMonths: 36, short: ST_SLAB, long: lt112("20", true), sure: true },
  { row: "debt fund", classes: ["debt_fund"], soldFrom: CHANGE_2024, longTermMonths: 24, short: ST_SLAB, long: lt112("12.5"), sure: true },
  // -- funds between 35% and 65% in domestic shares -----------------------------------------------------------------------
  { row: "hybrid fund, to Jul 2024", classes: ["hybrid_fund"], soldTo: D2024_BEFORE, longTermMonths: 36, short: ST_SLAB, long: lt112("20", true), sure: true },
  { row: "listed hybrid fund", classes: ["hybrid_fund"], listed: true, soldFrom: CHANGE_2024, longTermMonths: 12, short: ST_SLAB, long: lt112("12.5"), sure: true },
  { row: "hybrid fund", classes: ["hybrid_fund"], soldFrom: CHANGE_2024, longTermMonths: 24, short: ST_SLAB, long: lt112("12.5"), sure: true },
  // -- gold, silver, international and like funds: "specified" by the first definition only -------------------------------
  { row: "other fund, bought from Apr 2023, to Mar 2025", classes: ["other_fund"], acquiredFrom: S50AA_FROM, soldTo: "2025-03-31", longTermMonths: null, short: ST_50AA, long: null, sure: true },
  { row: "listed other fund, bought from Apr 2023", classes: ["other_fund"], listed: true, acquiredFrom: S50AA_FROM, soldFrom: SPECIFIED_FUND_REDEFINED, longTermMonths: 12, short: ST_SLAB, long: lt112("12.5"), sure: true },
  { row: "other fund, bought from Apr 2023", classes: ["other_fund"], acquiredFrom: S50AA_FROM, soldFrom: SPECIFIED_FUND_REDEFINED, longTermMonths: 24, short: ST_SLAB, long: lt112("12.5"), sure: true },
  { row: "other fund, to Jul 2024", classes: ["other_fund"], soldTo: D2024_BEFORE, longTermMonths: 36, short: ST_SLAB, long: lt112("20", true), sure: true },
  { row: "listed other fund", classes: ["other_fund"], listed: true, soldFrom: CHANGE_2024, longTermMonths: 12, short: ST_SLAB, long: lt112("12.5"), sure: true },
  { row: "other fund", classes: ["other_fund"], soldFrom: CHANGE_2024, longTermMonths: 24, short: ST_SLAB, long: lt112("12.5"), sure: true },
  // -- physical gold, silver, jewellery -----------------------------------------------------------------------------------
  { row: "gold, to Jul 2024", classes: ["physical_gold"], soldTo: D2024_BEFORE, longTermMonths: 36, short: ST_SLAB, long: lt112("20", true), sure: true },
  { row: "gold", classes: ["physical_gold"], soldFrom: CHANGE_2024, longTermMonths: 24, short: ST_SLAB, long: lt112("12.5"), sure: true },
  // -- Sovereign Gold Bonds -----------------------------------------------------------------------------------------------
  // a redemption, at maturity or early, up to 31 Mar 2026: not a transfer
  { row: "gold bond redeemed, to Mar 2026", classes: ["sgb"], event: "redemption", soldTo: "2026-03-31", longTermMonths: 12, short: SGB_EXEMPT, long: SGB_EXEMPT, sure: true },
  // from 1 Apr 2026 exempt only when held by an individual from the original issue to maturity; every other redemption
  // (bought on an exchange, or redeemed early) is a taxable gain: 12 months, 12.5%
  { row: "gold bond redeemed, held from issue", classes: ["sgb"], event: "redemption", heldFromIssue: true, soldFrom: ACT_2025_FROM, longTermMonths: 12, short: SGB_EXEMPT, long: SGB_EXEMPT, sure: true },
  { row: "gold bond redeemed", classes: ["sgb"], event: "redemption", soldFrom: ACT_2025_FROM, longTermMonths: 12, short: ST_SLAB, long: lt112("12.5"), sure: true },
  // a sale on an exchange: before 23 Jul 2024 20% with indexation or 10% without; the Act's 12 months for a listed security
  // is taken, several guides said 36
  { row: "gold bond sold, to Jul 2024", classes: ["sgb"], event: "sale", soldTo: D2024_BEFORE, longTermMonths: 12, short: ST_SLAB, long: lt112("20", true), longAlt: lt112("10"), sure: false, reason: "sgb_holding_before_2024" },
  { row: "gold bond sold", classes: ["sgb"], event: "sale", soldFrom: CHANGE_2024, longTermMonths: 12, short: ST_SLAB, long: lt112("12.5"), sure: true },
  // -- bonds and debentures -----------------------------------------------------------------------------------------------
  { row: "market-linked debenture", classes: ["mld"], soldFrom: S50AA_FROM, longTermMonths: null, short: ST_50AA, long: null, sure: true },
  { row: "market-linked debenture, to Mar 2023", classes: ["mld"], soldTo: "2023-03-31", longTermMonths: 12, short: ST_SLAB, long: lt112("10"), sure: true },
  { row: "listed bond, to Jul 2024", classes: ["listed_bond"], soldTo: D2024_BEFORE, longTermMonths: 12, short: ST_SLAB, long: lt112("10"), sure: true },
  { row: "listed bond", classes: ["listed_bond"], soldFrom: CHANGE_2024, longTermMonths: 12, short: ST_SLAB, long: lt112("12.5"), sure: true },
  { row: "unlisted bond, to Jul 2024", classes: ["unlisted_bond"], soldTo: D2024_BEFORE, longTermMonths: 36, short: ST_SLAB, long: lt112("20"), sure: true },
  { row: "unlisted bond", classes: ["unlisted_bond"], soldFrom: CHANGE_2024, longTermMonths: null, short: ST_50AA, long: null, sure: true },
  // no source states how the sale of a securitised debt instrument is taxed: taken as a listed bond, never sure
  { row: "securitised debt, to Jul 2024", classes: ["sdi"], soldTo: D2024_BEFORE, longTermMonths: 12, short: ST_SLAB, long: lt112("10"), sure: false, reason: "sdi_sale_not_confirmed" },
  { row: "securitised debt", classes: ["sdi"], soldFrom: CHANGE_2024, longTermMonths: 12, short: ST_SLAB, long: lt112("12.5"), sure: false, reason: "sdi_sale_not_confirmed" },
  // -- shares and funds listed only abroad, unlisted shares ---------------------------------------------------------------
  { row: "foreign share, to Jul 2024", classes: ["foreign_share"], soldTo: D2024_BEFORE, longTermMonths: 24, short: ST_SLAB, long: lt112("20", true), sure: true },
  { row: "foreign share or fund", classes: ["foreign_share", "foreign_fund"], soldFrom: CHANGE_2024, longTermMonths: 24, short: ST_SLAB, long: lt112("12.5"), sure: true },
  { row: "foreign fund, to Jul 2024", classes: ["foreign_fund"], soldTo: D2024_BEFORE, longTermMonths: 36, short: ST_SLAB, long: lt112("20", true), sure: false, reason: "foreign_fund_holding_before_2024" },
  { row: "unlisted share, to Jul 2024", classes: ["unlisted_share"], soldTo: D2024_BEFORE, longTermMonths: 24, short: ST_SLAB, long: lt112("20", true), sure: true },
  { row: "unlisted share", classes: ["unlisted_share"], soldFrom: CHANGE_2024, longTermMonths: 24, short: ST_SLAB, long: lt112("12.5"), sure: true },
  // -- land and buildings -------------------------------------------------------------------------------------------------
  { row: "property, to Jul 2024", classes: ["property"], soldTo: D2024_BEFORE, longTermMonths: 24, short: ST_SLAB, long: lt112("20", true), sure: true },
  { row: "property, bought to Jul 2024", classes: ["property"], soldFrom: CHANGE_2024, acquiredTo: D2024_BEFORE, longTermMonths: 24, short: ST_SLAB, long: lt112("12.5"), longAlt: lt112("20", true), sure: true },
  { row: "property", classes: ["property"], soldFrom: CHANGE_2024, acquiredFrom: CHANGE_2024, longTermMonths: 24, short: ST_SLAB, long: lt112("12.5"), sure: true },
];

export interface RuleQuery {
  taxClass: TaxClass;
  listed: boolean;
  sold: IsoDate;
  /** The day the lot was bought; the sale day when the ledger has no purchase for the units. */
  acquired: IsoDate;
  /** Sovereign Gold Bonds: a sale on an exchange or a redemption. Ignored for every other class. */
  event?: "sale" | "redemption";
  /** Sovereign Gold Bonds: held by the person from the original issue to maturity. Absent: not known to be. */
  heldFromIssue?: boolean;
}

/** Every entry that fits, in the table's order. */
export function rulesFor(q: RuleQuery): GainRule[] {
  return GAIN_RULES.filter(
    (r) =>
      r.classes.includes(q.taxClass) &&
      (r.listed === undefined || r.listed === q.listed) &&
      (r.event === undefined || r.event === (q.event ?? "sale")) &&
      (r.heldFromIssue === undefined || q.heldFromIssue === true) &&
      (r.soldFrom === undefined || q.sold >= r.soldFrom) &&
      (r.soldTo === undefined || q.sold <= r.soldTo) &&
      (r.acquiredFrom === undefined || q.acquired >= r.acquiredFrom) &&
      (r.acquiredTo === undefined || q.acquired <= r.acquiredTo),
  );
}

/** The entry in force for a lot sold on a day, or null when the table has none. */
export function ruleFor(q: RuleQuery): GainRule | null {
  return rulesFor(q)[0] ?? null;
}

/** The section to show for a sale on `sold`: the 1961 Act's until 31 Mar 2026, the 2025 Act's from 1 Apr 2026. */
export function sectionOn(term: Pick<TermRule, "act1961" | "act2025">, sold: IsoDate): string | null {
  return sold >= ACT_2025_FROM ? term.act2025 : term.act1961;
}

// -- yearly exemption on long-term gains under s.112A (shared by shares, equity funds and business trusts) ---------------------

export interface ExemptionRule {
  /** Financial years by starting year, inclusive. */
  fromFy: number;
  toFy?: number;
  limit: string;
  /** FY 2024-25: one limit over the gains at 10% and at 12.5%; the Act does not say which uses it first. */
  sharedAcrossRates?: boolean;
}

export const EQUITY_LTCG_EXEMPTION: readonly ExemptionRule[] = [
  { fromFy: 2018, toFy: 2023, limit: "100000" },
  { fromFy: 2024, toFy: 2024, limit: "125000", sharedAcrossRates: true },
  { fromFy: 2025, limit: "125000" },
];

export function exemptionFor(fy: number): ExemptionRule | null {
  return EQUITY_LTCG_EXEMPTION.find((e) => fy >= e.fromFy && (e.toFy === undefined || fy <= e.toFy)) ?? null;
}

// -- cost inflation index ---------------------------------------------------------------------------------------------------

/**
 * By financial year's starting year. 2001-02 to 2017-18 as the Gazette prints them: CBDT Notification No. 44/2017, S.O.
 * 1790(E) of 5 Jun 2017 (https://egazette.gov.in/WriteReadData/2017/176464.pdf), read on 25 Dec 2026. The figures of 2018-19
 * onward are those notified for each year since. A year
 * not here is computed without indexation and listed as needing the index (gains.ts).
 */
export const COST_INFLATION_INDEX: Readonly<Record<number, number>> = {
  2001: 100,
  2002: 105,
  2003: 109,
  2004: 113,
  2005: 117,
  2006: 122,
  2007: 129,
  2008: 137,
  2009: 148,
  2010: 167,
  2011: 184,
  2012: 200,
  2013: 220,
  2014: 240,
  2015: 254,
  2016: 264,
  2017: 272,
  2018: 280,
  2019: 289,
  2020: 301,
  2021: 317,
  2022: 331,
  2023: 348,
  2024: 363,
  2025: 376,
  2026: 384,
};
/** A lot held from before 1 Apr 2001 takes the index of 2001-02. */
export const CII_BASE_FY = 2001;

// -- set-off and carry-forward ----------------------------------------------------------------------------------------------

/** A capital loss is carried forward for this many years after the year it arose (s.74; 2025 Act s.111). */
export const CARRY_FORWARD_YEARS = 8;
export const SET_OFF_SECTIONS = {
  withinHead: { act1961: "70", act2025: "108" },
  carryForward: { act1961: "74", act2025: "111" },
} as const;

// -- cess and surcharge -----------------------------------------------------------------------------------------------------

/** Percent of tax plus surcharge, by financial year's starting year. Before FY 2017-18 there is no figure here. */
export const CESS: readonly { fromFy: number; toFy?: number; percent: string }[] = [
  { fromFy: 2017, toFy: 2017, percent: "3" },
  { fromFy: 2018, percent: "4" },
];

export function cessFor(fy: number): string | null {
  return CESS.find((c) => fy >= c.fromFy && (c.toFy === undefined || fy <= c.toFy))?.percent ?? null;
}

/**
 * Surcharge on tax under these provisions cannot exceed `percent`. The years each cap began come from a mention in the budget
 * memoranda, not the enacted text: never sure. Gains under any other charge carry the full surcharge.
 */
export const SURCHARGE_CAP: readonly { charges: readonly Charge[]; fromFy: number; percent: string; sure: boolean; reason: ReasonCode }[] = [
  { charges: ["111A", "112A"], fromFy: 2019, percent: "15", sure: false, reason: "surcharge_cap_start" },
  { charges: ["112"], fromFy: 2022, percent: "15", sure: false, reason: "surcharge_cap_start" },
];
/** From this financial year the cap on all three is read in the Finance Acts themselves. */
export const SURCHARGE_CAP_SURE_FROM_FY = 2024;

export function surchargeCapFor(charge: Charge, fy: number): string | null {
  return SURCHARGE_CAP.find((c) => c.charges.includes(charge) && fy >= c.fromFy)?.percent ?? null;
}
