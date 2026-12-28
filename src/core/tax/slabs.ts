// Income-tax slab rates and the surcharge for a resident individual, AS DATA keyed by financial year and regime. Pure TS: no
// DB, no Tauri, no DOM. Nothing here is the owner's: a band is the law's, and which band an income falls in is worked out
// by whoever has the income (the Tax page's proposal from a filed return, src/core/taxdocs/suggest.ts).
//
// Source of every row: the memorandum explaining the provisions of the year's Finance Bill, section "Rates of income-tax",
// as published with the Budget on indiabudget.gov.in and read on 28 Dec 2026. A memorandum gives two years: the rates for
// the year just ended, which it states as enacted ("Part I", and the rates "as already enacted" in section 115BAC), and the
// rates proposed for the year beginning ("Part III"). A row is `sure` when its year is stated as enacted by the following
// year's memorandum, or its table is printed by the year's own memorandum and the following year's says the enacted rates
// are those. The enacted Finance Acts themselves (the e-gazette) could not be reached and were not read: a row that rests
// on a Bill's memorandum alone carries `sure: false` and a reason code the page words. slabs.test.ts pins every band so
// that an edit is deliberate.
//
// What the table does NOT hold: the rebate under section 87A (2025 Act s.156), marginal relief on the surcharge and on the
// rebate, the health and education cess (rules.ts `CESS`), the rates for a non-resident, a Hindu undivided family or any
// other kind of person, and years before FY 2015-16.

import { D, ZERO, type Dec } from "@/core/model/decimal";

export type TaxRegime = "old" | "new";

/**
 * The old regime taxes a resident by age: under 60, 60 to 79 (a senior citizen), 80 and over. The new regime has one table.
 * The app does not keep the owner's age and does not ask for it: a function that needs it takes it as a parameter, and
 * `marginalSlabRate` gives a rate only where it is the same at every age.
 */
export const AGE_BANDS = ["under60", "senior", "superSenior"] as const;
export type AgeBand = (typeof AGE_BANDS)[number];

/** Why a row is not sure; the page words each code. */
export const SLAB_REASONS = [
  "bill_not_act", // read from the memorandum of the Finance Bill; the Act as passed was not read
] as const;
export type SlabReason = (typeof SLAB_REASONS)[number];

/** One band: income over `over` and up to `upTo` (null: no upper limit) is taxed at `percent`. Rupees and percent as text. */
export interface SlabBand {
  over: string;
  upTo: string | null;
  percent: string;
}

export interface SlabRow {
  regime: TaxRegime;
  /** The old regime only. */
  age?: AgeBand;
  /** Financial years by starting year, inclusive at both ends: a year past `toFy` is not in the table, never taken from the last row. */
  fromFy: number;
  toFy: number;
  bands: readonly SlabBand[];
  sure: boolean;
  reason?: SlabReason;
}

/** Bands from their upper limits in order, each with its rate; the last limit is null. */
function bands(...steps: readonly [upTo: number | null, percent: number][]): SlabBand[] {
  let over = 0;
  return steps.map(([upTo, percent]) => {
    const band: SlabBand = { over: String(over), upTo: upTo === null ? null : String(upTo), percent: String(percent) };
    if (upTo !== null) over = upTo;
    return band;
  });
}

const LAKH = 100_000;
const CRORE = 10_000_000;

/** The first financial year in the tables. */
export const SLABS_FROM_FY = 2015;
/** Section 115BAC begins: the first year a person could choose the new regime. */
export const NEW_REGIME_FROM_FY = 2020;

// Old regime, above ₹5 lakh the same at every age since FY 2015-16: 20% to ₹10 lakh, 30% beyond.
const OLD_10 = (free: number): SlabBand[] => (free < 5 * LAKH ? bands([free, 0], [5 * LAKH, 10], [10 * LAKH, 20], [null, 30]) : bands([free, 0], [10 * LAKH, 20], [null, 30]));
const OLD_5 = (free: number): SlabBand[] => (free < 5 * LAKH ? bands([free, 0], [5 * LAKH, 5], [10 * LAKH, 20], [null, 30]) : bands([free, 0], [10 * LAKH, 20], [null, 30]));
const NEW_2025 = bands([4 * LAKH, 0], [8 * LAKH, 5], [12 * LAKH, 10], [16 * LAKH, 15], [20 * LAKH, 20], [24 * LAKH, 25], [null, 30]);

export const SLAB_ROWS: readonly SlabRow[] = [
  // -- old regime: the First Schedule to each year's Finance Act, Part III Paragraph A (Part I of the next year's Act) -------
  // FY 2015-16 and 2016-17: 10% from the exemption limit to ₹5 lakh. Finance Act, 2015 and Finance Act, 2016, First Schedule
  // Part III Para A; tables printed in the memoranda of the Finance Bills 2015 and 2016, enacted per the memoranda of 2016
  // and 2017 ("the same as those laid down in Part III of the First Schedule to the Finance Act, 2015" / "2016").
  { regime: "old", age: "under60", fromFy: 2015, toFy: 2016, bands: OLD_10(2.5 * LAKH), sure: true },
  { regime: "old", age: "senior", fromFy: 2015, toFy: 2016, bands: OLD_10(3 * LAKH), sure: true },
  { regime: "old", age: "superSenior", fromFy: 2015, toFy: 2016, bands: OLD_10(5 * LAKH), sure: true },
  // FY 2017-18 to 2025-26: 5% from the exemption limit to ₹5 lakh. Finance Act, 2017, First Schedule Part III Para A, and
  // unchanged in every Finance Act since; the table is printed for each of these years in the memoranda of the Finance
  // Bills 2017 to 2026 (FY 2025-26: Finance Act, 2025 Part III, stated as Part I-A Para A of the Finance Bill, 2026).
  { regime: "old", age: "under60", fromFy: 2017, toFy: 2025, bands: OLD_5(2.5 * LAKH), sure: true },
  { regime: "old", age: "senior", fromFy: 2017, toFy: 2025, bands: OLD_5(3 * LAKH), sure: true },
  { regime: "old", age: "superSenior", fromFy: 2017, toFy: 2025, bands: OLD_5(5 * LAKH), sure: true },
  // FY 2026-27 (tax year 2026-27, the Income-tax Act, 2025): Finance Bill, 2026, First Schedule Part I-B Para A, unchanged.
  // From the Bill's memorandum; the Finance Act, 2026 as passed was not read.
  { regime: "old", age: "under60", fromFy: 2026, toFy: 2026, bands: OLD_5(2.5 * LAKH), sure: false, reason: "bill_not_act" },
  { regime: "old", age: "senior", fromFy: 2026, toFy: 2026, bands: OLD_5(3 * LAKH), sure: false, reason: "bill_not_act" },
  { regime: "old", age: "superSenior", fromFy: 2026, toFy: 2026, bands: OLD_5(5 * LAKH), sure: false, reason: "bill_not_act" },

  // -- new regime: section 115BAC of the Income-tax Act, 1961; section 202 of the Income-tax Act, 2025 ----------------------
  // FY 2020-21 to 2022-23: s.115BAC(1), inserted by the Finance Act, 2020. Table in the memorandum of the Finance Bill, 2020;
  // stated as enacted for assessment years 2021-22, 2022-23 and 2023-24 in the memoranda of 2021, 2022 and 2023.
  { regime: "new", fromFy: 2020, toFy: 2022, bands: bands([2.5 * LAKH, 0], [5 * LAKH, 5], [7.5 * LAKH, 10], [10 * LAKH, 15], [12.5 * LAKH, 20], [15 * LAKH, 25], [null, 30]), sure: true },
  // FY 2023-24: s.115BAC(1A)(i), inserted by the Finance Act, 2023; stated as enacted for assessment year 2024-25 in the
  // memorandum of the Finance (No. 2) Bill, 2024.
  { regime: "new", fromFy: 2023, toFy: 2023, bands: bands([3 * LAKH, 0], [6 * LAKH, 5], [9 * LAKH, 10], [12 * LAKH, 15], [15 * LAKH, 20], [null, 30]), sure: true },
  // FY 2024-25: s.115BAC(1A)(ii), Finance (No. 2) Act, 2024; stated as enacted for assessment year 2025-26 in the memorandum
  // of the Finance Bill, 2025.
  { regime: "new", fromFy: 2024, toFy: 2024, bands: bands([3 * LAKH, 0], [7 * LAKH, 5], [10 * LAKH, 10], [12 * LAKH, 15], [15 * LAKH, 20], [null, 30]), sure: true },
  // FY 2025-26: s.115BAC(1A)(iii), Finance Act, 2025; stated as enacted for assessment year 2026-27 in the memorandum of the
  // Finance Bill, 2026.
  { regime: "new", fromFy: 2025, toFy: 2025, bands: NEW_2025, sure: true },
  // FY 2026-27: s.202(1) of the Income-tax Act, 2025, the same table ("no change proposed"). From the memorandum of the
  // Finance Bill, 2026; the Finance Act, 2026 as passed was not read.
  { regime: "new", fromFy: 2026, toFy: 2026, bands: NEW_2025, sure: false, reason: "bill_not_act" },
];

/** The table in force for a year and regime (`age` matters under the old regime only), or null when the tables have none. */
export function slabRowFor(fy: number, regime: TaxRegime, age: AgeBand = "under60"): SlabRow | null {
  return SLAB_ROWS.find((r) => r.regime === regime && fy >= r.fromFy && fy <= r.toFy && (r.age === undefined || r.age === age)) ?? null;
}

/** The band an income falls in. An income exactly on a limit is in the band below it: the law taxes at the next rate only what EXCEEDS the limit. */
function bandOf<B extends { over: string; upTo: string | null }>(list: readonly B[], income: Dec): B {
  return list.find((b) => b.upTo === null || income.lte(b.upTo)) ?? list[list.length - 1]!;
}

export interface TaxAtSlabRates {
  /** Not rounded. A return states it in whole rupees. */
  tax: Dec;
  sure: boolean;
  reason?: SlabReason;
}

/**
 * Income-tax at the slab rates on an income taxed at them (a return's aggregate income: total income less what is taxed at
 * special rates), before the rebate, the surcharge and the cess. Null when the tables have no row for the year and regime.
 * Under the old regime the tax depends on age even above ₹5 lakh (the first ₹5 lakh is taxed by age): `age` says which.
 */
export function taxAtSlabRates(fy: number, regime: TaxRegime, income: Dec, age: AgeBand = "under60"): TaxAtSlabRates | null {
  const row = slabRowFor(fy, regime, age);
  if (!row) return null;
  let tax = ZERO;
  for (const b of row.bands) {
    if (income.lte(b.over)) break;
    const top = b.upTo === null || income.lte(b.upTo) ? income : D(b.upTo);
    tax = tax.plus(top.minus(b.over).times(b.percent).div(100));
  }
  return { tax, sure: row.sure, ...(row.reason ? { reason: row.reason } : {}) };
}

/** Why there is no marginal rate. */
export type NoSlabRate =
  /** The tables have no row for the year and regime (a year before FY 2015-16 or after the last one read; the new regime before it began). */
  | "year_not_in_table"
  /** The old regime up to ₹5 lakh: the rate there depends on the person's age, which the app does not keep. */
  | "depends_on_age";

export type MarginalSlabRate =
  | {
      ok: true;
      /** The rate of the band the income falls in. */
      percent: string;
      /** The stretch of income taxed at it (under the old regime: at every age): over `over`, up to `upTo` (null: no upper limit). */
      over: string;
      upTo: string | null;
      sure: boolean;
      reason?: SlabReason;
    }
  | { ok: false; why: NoSlabRate };

/**
 * The marginal slab rate for an income taxed at slab rates: the rate of the band it falls in. Exactly on a limit is the
 * band below it (₹10,00,000 under the old regime is in the 20% band: 30% is on what exceeds ₹10 lakh). Under the old
 * regime a rate is given only where it is the same at every age; the stretch given is then the one common to all three.
 */
export function marginalSlabRate(fy: number, regime: TaxRegime, income: Dec): MarginalSlabRate {
  const rows = regime === "new" ? [slabRowFor(fy, "new")] : AGE_BANDS.map((age) => slabRowFor(fy, "old", age));
  if (rows.some((r) => r === null)) return { ok: false, why: "year_not_in_table" };
  const found = (rows as SlabRow[]).map((row) => ({ row, band: bandOf(row.bands, income.lt(0) ? ZERO : income) }));
  const first = found[0]!;
  if (found.some((f) => f.band.percent !== first.band.percent)) return { ok: false, why: "depends_on_age" };
  let over = D(first.band.over);
  let upTo: Dec | null = first.band.upTo === null ? null : D(first.band.upTo);
  for (const { band } of found) {
    if (D(band.over).gt(over)) over = D(band.over);
    if (band.upTo !== null && (upTo === null || D(band.upTo).lt(upTo))) upTo = D(band.upTo);
  }
  const unsure = found.find((f) => !f.row.sure)?.row;
  return { ok: true, percent: first.band.percent, over: over.toFixed(), upTo: upTo === null ? null : upTo.toFixed(), sure: !unsure, ...(unsure?.reason ? { reason: unsure.reason } : {}) };
}

// -- surcharge --------------------------------------------------------------------------------------------------------------

/** The kinds of income whose tax never carries more than 15% surcharge, and which do not count towards the bands above it. */
export type CappedIncome = "111A" | "112" | "112A" | "dividend";

export interface SurchargeBand {
  /** Total income over this… */
  over: string;
  /** …and up to this (null: no upper limit). */
  upTo: string | null;
  /** Percent of income-tax. */
  percent: string;
  /**
   * The band is reached only by total income EXCLUDING the row's `capped` kinds: a person whose total income is over the
   * limit only with them pays the rate of the band below.
   */
  onOtherIncomeOnly?: true;
}

export interface SurchargeRow {
  regimes: readonly TaxRegime[];
  fromFy: number;
  toFy: number;
  bands: readonly SurchargeBand[];
  /** Income whose own tax is surcharged at 15% at most (rules.ts `SURCHARGE_CAP` applies the cap to a gain's tax). */
  capped: readonly CappedIncome[];
  sure: boolean;
  reason?: SlabReason;
}

const sBand = (over: number, upTo: number | null, percent: number, onOtherIncomeOnly = false): SurchargeBand => ({ over: String(over), upTo: upTo === null ? null : String(upTo), percent: String(percent), ...(onOtherIncomeOnly ? { onOtherIncomeOnly: true as const } : {}) });
/** 10% over ₹50 lakh, 15% over ₹1 crore, 25% over ₹2 crore and 37% over ₹5 crore, the last two on income other than the capped kinds. */
const S_2019: readonly SurchargeBand[] = [sBand(0, 50 * LAKH, 0), sBand(50 * LAKH, CRORE, 10), sBand(CRORE, 2 * CRORE, 15), sBand(2 * CRORE, 5 * CRORE, 25, true), sBand(5 * CRORE, null, 37, true)];
/** The new regime from FY 2023-24: no 37% band; 25% is the most. */
const S_NEW_2023: readonly SurchargeBand[] = [sBand(0, 50 * LAKH, 0), sBand(50 * LAKH, CRORE, 10), sBand(CRORE, 2 * CRORE, 15), sBand(2 * CRORE, null, 25, true)];
const BOTH: readonly TaxRegime[] = ["old", "new"];
const CAPPED_2022: readonly CappedIncome[] = ["111A", "112", "112A", "dividend"];

/** On income-tax, by total income. Each year's Finance Act, First Schedule Part III Paragraph A (Part I of the next year's). */
export const SURCHARGE_ROWS: readonly SurchargeRow[] = [
  // FY 2015-16: 12% over ₹1 crore. Finance Act, 2015 (memorandum of the Finance Bill, 2015, Part III Para A).
  { regimes: ["old"], fromFy: 2015, toFy: 2015, bands: [sBand(0, CRORE, 0), sBand(CRORE, null, 12)], capped: [], sure: true },
  // FY 2016-17: 15% over ₹1 crore. Finance Act, 2016 (memorandum of the Finance Bill, 2016; as enacted, memorandum of 2017).
  { regimes: ["old"], fromFy: 2016, toFy: 2016, bands: [sBand(0, CRORE, 0), sBand(CRORE, null, 15)], capped: [], sure: true },
  // FY 2017-18 and 2018-19: 10% over ₹50 lakh, 15% over ₹1 crore. Finance Act, 2017 and Finance Act, 2018 (memoranda of the
  // Finance Bills 2017 and 2018; as enacted, memoranda of 2018 and 2019).
  { regimes: ["old"], fromFy: 2017, toFy: 2018, bands: [sBand(0, 50 * LAKH, 0), sBand(50 * LAKH, CRORE, 10), sBand(CRORE, null, 15)], capped: [], sure: true },
  // FY 2019-20: 25% over ₹2 crore and 37% over ₹5 crore added by the Finance (No. 2) Act, 2019; gains under s.111A and
  // s.112A kept out of them by the Taxation Laws (Amendment) Act, 2019 (as enacted: memorandum of the Finance Bill, 2020).
  { regimes: ["old"], fromFy: 2019, toFy: 2019, bands: S_2019, capped: ["111A", "112A"], sure: true },
  // FY 2020-21 and 2021-22: dividends kept out as well; the same under s.115BAC. Finance Act, 2020 and Finance Act, 2021 (as
  // enacted: memoranda of the Finance Bills 2021 and 2022).
  { regimes: BOTH, fromFy: 2020, toFy: 2021, bands: S_2019, capped: ["111A", "112A", "dividend"], sure: true },
  // FY 2022-23: long-term gains under s.112 kept out as well. Finance Act, 2022 (as enacted: memorandum of the Finance Bill, 2023).
  { regimes: BOTH, fromFy: 2022, toFy: 2022, bands: S_2019, capped: CAPPED_2022, sure: true },
  // FY 2023-24 to 2025-26: the old regime unchanged; under s.115BAC(1A) the 37% band does not apply and 25% is the most.
  // Finance Act, 2023, Finance (No. 2) Act, 2024, Finance Act, 2025 (as enacted: memoranda of the Finance Bills 2024, 2025, 2026).
  { regimes: ["old"], fromFy: 2023, toFy: 2025, bands: S_2019, capped: CAPPED_2022, sure: true },
  { regimes: ["new"], fromFy: 2023, toFy: 2025, bands: S_NEW_2023, capped: CAPPED_2022, sure: true },
  // FY 2026-27 (the Income-tax Act, 2025: the capped kinds are its sections 196, 197 and 198 and dividends): unchanged.
  // From the memorandum of the Finance Bill, 2026 (First Schedule Part I-B Para A; s.202); the Act as passed was not read.
  { regimes: ["old"], fromFy: 2026, toFy: 2026, bands: S_2019, capped: CAPPED_2022, sure: false, reason: "bill_not_act" },
  { regimes: ["new"], fromFy: 2026, toFy: 2026, bands: S_NEW_2023, capped: CAPPED_2022, sure: false, reason: "bill_not_act" },
];

export function surchargeRowFor(fy: number, regime: TaxRegime): SurchargeRow | null {
  return SURCHARGE_ROWS.find((r) => r.regimes.includes(regime) && fy >= r.fromFy && fy <= r.toFy) ?? null;
}

/** Why there is no surcharge rate. */
export type NoSurchargeRate =
  | "year_not_in_table"
  /** Total income is over a limit that counts only income other than capital gains at special rates and dividends, and that income was not given. */
  | "depends_on_kinds_of_income";

export type SurchargeRate =
  | {
      ok: true;
      /** Percent of income-tax; "0" below the first limit. */
      percent: string;
      /** The band: total income over `over`, up to `upTo` (null: no upper limit). */
      over: string;
      upTo: string | null;
      sure: boolean;
      reason?: SlabReason;
    }
  | { ok: false; why: NoSurchargeRate };

/**
 * The surcharge rate for a total income: the rate of the band it falls in, exactly on a limit being the band below it (the
 * surcharge is on income EXCEEDING the limit). From FY 2019-20 the bands over ₹2 crore count only income other than the
 * row's `capped` kinds: give that income as `otherIncome` and the rate is exact; without it a total income over ₹2 crore
 * has no rate here. Marginal relief (the surcharge never costs more than the income over the limit) is not worked out: the
 * rate is the band's, and the surcharge a return states just over a limit can be less than the rate times the tax.
 */
export function surchargeRate(fy: number, regime: TaxRegime, totalIncome: Dec, otherIncome?: Dec): SurchargeRate {
  const row = surchargeRowFor(fy, regime);
  if (!row) return { ok: false, why: "year_not_in_table" };
  let band = bandOf(row.bands, totalIncome.lt(0) ? ZERO : totalIncome);
  if (band.onOtherIncomeOnly) {
    if (otherIncome === undefined) return { ok: false, why: "depends_on_kinds_of_income" };
    // the highest band whose own measure of income is over its limit
    band = [...row.bands].reverse().find((b) => (b.onOtherIncomeOnly ? otherIncome : totalIncome).gt(b.over)) ?? row.bands[0]!;
  }
  return { ok: true, percent: band.percent, over: band.over, upTo: band.upTo, sure: row.sure, ...(row.reason ? { reason: row.reason } : {}) };
}
