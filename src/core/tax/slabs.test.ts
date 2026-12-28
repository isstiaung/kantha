import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { AGE_BANDS, NEW_REGIME_FROM_FY, SLAB_ROWS, SLABS_FROM_FY, SURCHARGE_ROWS, marginalSlabRate, slabRowFor, surchargeRate, surchargeRowFor, taxAtSlabRates, type AgeBand, type SlabRow, type SurchargeRow, type TaxRegime } from "./slabs";

/** "upper limit in lakh @ rate" per band; the last band has no limit. */
const brief = (row: SlabRow | null): string => (row ? row.bands.map((b) => `${b.upTo === null ? "above" : D(b.upTo).div(100000).toFixed()}@${b.percent}`).join(" ") : "none");
const slabs = (fy: number, regime: TaxRegime, age: AgeBand = "under60") => brief(slabRowFor(fy, regime, age));
/** "limit in lakh @ rate", a star where the band counts only income other than the capped kinds. */
const sBrief = (row: SurchargeRow | null): string =>
  row
    ? `${row.bands
        .filter((b) => b.percent !== "0")
        .map((b) => `${D(b.over).div(100000).toFixed()}@${b.percent}${b.onOtherIncomeOnly ? "*" : ""}`)
        .join(" ")} | ${row.capped.join(",") || "-"}`
    : "none";
const tax = (fy: number, regime: TaxRegime, income: number, age: AgeBand = "under60") => taxAtSlabRates(fy, regime, D(income), age)?.tax.toFixed() ?? null;
const marginal = (fy: number, regime: TaxRegime, income: number) => {
  const m = marginalSlabRate(fy, regime, D(income));
  return m.ok ? `${m.percent}% over ${m.over} up to ${m.upTo ?? "-"}` : m.why;
};
const surcharge = (fy: number, regime: TaxRegime, total: number, other?: number) => {
  const s = surchargeRate(fy, regime, D(total), other === undefined ? undefined : D(other));
  return s.ok ? `${s.percent}% over ${s.over} up to ${s.upTo ?? "-"}` : s.why;
};
const LAKH = 100000;
const CRORE = 10000000;

describe("the slab table", () => {
  // A change here is a change in the law the app applies: make it on purpose, with the Finance Act beside it.
  it("the old regime under 60: 10% then 5% from ₹2.5 lakh, 20% from ₹5 lakh, 30% from ₹10 lakh", () => {
    expect({ SLABS_FROM_FY, NEW_REGIME_FROM_FY }).toEqual({ SLABS_FROM_FY: 2015, NEW_REGIME_FROM_FY: 2020 });
    expect([2014, 2015, 2016, 2017, 2021, 2025, 2026, 2027].map((fy) => slabs(fy, "old"))).toEqual([
      "none",
      "2.5@0 5@10 10@20 above@30",
      "2.5@0 5@10 10@20 above@30",
      "2.5@0 5@5 10@20 above@30",
      "2.5@0 5@5 10@20 above@30",
      "2.5@0 5@5 10@20 above@30",
      "2.5@0 5@5 10@20 above@30",
      "none",
    ]);
  });

  it("the old regime's two senior tables: nothing to ₹3 lakh and to ₹5 lakh, the same as everyone above ₹5 lakh", () => {
    expect([2016, 2017, 2026].map((fy) => slabs(fy, "old", "senior"))).toEqual(["3@0 5@10 10@20 above@30", "3@0 5@5 10@20 above@30", "3@0 5@5 10@20 above@30"]);
    expect([2015, 2020, 2026].map((fy) => slabs(fy, "old", "superSenior"))).toEqual(["5@0 10@20 above@30", "5@0 10@20 above@30", "5@0 10@20 above@30"]);
  });

  it("the new regime: from FY 2020-21, new bands in FY 2023-24, FY 2024-25 and FY 2025-26", () => {
    expect([2019, 2020, 2022, 2023, 2024, 2025, 2026, 2027].map((fy) => slabs(fy, "new"))).toEqual([
      "none",
      "2.5@0 5@5 7.5@10 10@15 12.5@20 15@25 above@30",
      "2.5@0 5@5 7.5@10 10@15 12.5@20 15@25 above@30",
      "3@0 6@5 9@10 12@15 15@20 above@30",
      "3@0 7@5 10@10 12@15 15@20 above@30",
      "4@0 8@5 12@10 16@15 20@20 24@25 above@30",
      "4@0 8@5 12@10 16@15 20@20 24@25 above@30",
      "none",
    ]);
    // one table at every age
    for (const age of AGE_BANDS) expect(slabs(2025, "new", age)).toBe(slabs(2025, "new"));
  });

  it("every row's bands start at nothing, run on without a break and end open; years of one table do not overlap", () => {
    for (const row of SLAB_ROWS) {
      expect(row.bands[0]!.over).toBe("0");
      expect(row.bands[row.bands.length - 1]!.upTo).toBeNull();
      for (let i = 1; i < row.bands.length; i++) expect(row.bands[i]!.over).toBe(row.bands[i - 1]!.upTo);
      expect(row.toFy).toBeGreaterThanOrEqual(row.fromFy);
      expect(SLAB_ROWS.filter((o) => o !== row && o.regime === row.regime && o.age === row.age && o.fromFy <= row.toFy && row.fromFy <= o.toFy)).toEqual([]);
    }
    for (const row of SURCHARGE_ROWS) {
      expect(row.bands[0]).toMatchObject({ over: "0", percent: "0" });
      expect(row.bands[row.bands.length - 1]!.upTo).toBeNull();
      for (let i = 1; i < row.bands.length; i++) expect(row.bands[i]!.over).toBe(row.bands[i - 1]!.upTo);
    }
  });

  it("a year read from a Bill's memorandum only is not sure, and says why; a year past the table has no row", () => {
    expect(SLAB_ROWS.filter((r) => !r.sure).map((r) => [r.regime, r.age ?? "-", r.fromFy, r.toFy, r.reason])).toEqual([
      ["old", "under60", 2026, 2026, "bill_not_act"],
      ["old", "senior", 2026, 2026, "bill_not_act"],
      ["old", "superSenior", 2026, 2026, "bill_not_act"],
      ["new", "-", 2026, 2026, "bill_not_act"],
    ]);
    expect(SURCHARGE_ROWS.filter((r) => !r.sure).map((r) => [r.regimes.join("+"), r.fromFy, r.reason])).toEqual([
      ["old", 2026, "bill_not_act"],
      ["new", 2026, "bill_not_act"],
    ]);
    expect(SLAB_ROWS.every((r) => r.sure === (r.reason === undefined))).toBe(true);
    expect(taxAtSlabRates(2026, "new", D(10 * LAKH))).toMatchObject({ sure: false, reason: "bill_not_act" });
    expect(taxAtSlabRates(2025, "new", D(10 * LAKH))).toMatchObject({ sure: true });
    expect(taxAtSlabRates(2027, "new", D(10 * LAKH))).toBeNull();
    expect(taxAtSlabRates(2019, "new", D(10 * LAKH))).toBeNull();
  });
});

describe("tax at slab rates", () => {
  it("adds up each band's part, before any rebate, surcharge or cess", () => {
    // old regime, under 60, FY 2017-18 on: 12,500 on the first ₹5 lakh, 1,00,000 on the next ₹5 lakh, 30% beyond
    expect([0, 250000, 250001, 500000, 1000000, 1500000].map((x) => tax(2022, "old", x))).toEqual(["0", "0", "0.05", "12500", "112500", "262500"]);
    // FY 2015-16 and 2016-17: 10% from ₹2.5 lakh to ₹5 lakh
    expect([500000, 1200000].map((x) => tax(2016, "old", x))).toEqual(["25000", "185000"]);
    // new regime, each set of bands, at ₹20 lakh
    expect([2020, 2023, 2024, 2025].map((fy) => tax(fy, "new", 2000000))).toEqual(["337500", "300000", "290000", "200000"]);
    // FY 2025-26: 20,000 + 40,000 + 60,000 + 80,000 + 1,00,000 to ₹24 lakh, 30% beyond
    expect(tax(2025, "new", 3000000)).toBe("480000");
    expect(tax(2025, "new", -5)).toBe("0");
  });

  it("depends on age under the old regime at every income, since the first ₹5 lakh is taxed by age", () => {
    expect(AGE_BANDS.map((age) => tax(2024, "old", 1500000, age))).toEqual(["262500", "260000", "250000"]);
    expect(AGE_BANDS.map((age) => tax(2015, "old", 400000, age))).toEqual(["15000", "10000", "0"]);
  });
});

describe("the marginal slab rate", () => {
  it("is the rate of the band the income falls in; an income exactly on a limit is in the band below it", () => {
    expect([1500000, 1500001, 2400000, 2400001, 400000, 0].map((x) => marginal(2025, "new", x))).toEqual([
      "15% over 1200000 up to 1600000",
      "15% over 1200000 up to 1600000",
      "25% over 2000000 up to 2400000",
      "30% over 2400000 up to -",
      "0% over 0 up to 400000",
      "0% over 0 up to 400000",
    ]);
    expect([1000000, 1000001].map((x) => marginal(2025, "old", x))).toEqual(["20% over 500000 up to 1000000", "30% over 1000000 up to -"]);
  });

  it("under the old regime gives a rate only where it is the same at every age, with the stretch common to all three", () => {
    // to ₹2.5 lakh nothing at any age; from there to ₹5 lakh 5% (or 10%), 5% from ₹3 lakh or nothing, by age
    expect([200000, 250000, 250001, 300001, 500000, 500001].map((x) => marginal(2024, "old", x))).toEqual([
      "0% over 0 up to 250000",
      "0% over 0 up to 250000",
      "depends_on_age",
      "depends_on_age",
      "depends_on_age",
      "20% over 500000 up to 1000000",
    ]);
    expect(marginal(2016, "old", 450000)).toBe("depends_on_age");
  });

  it("has no rate for a year or a regime the table does not hold, and carries a row's doubt", () => {
    expect([marginal(2014, "old", 800000), marginal(2019, "new", 800000), marginal(2027, "new", 800000)]).toEqual(["year_not_in_table", "year_not_in_table", "year_not_in_table"]);
    expect(marginalSlabRate(2026, "old", D(800000))).toMatchObject({ ok: true, percent: "20", sure: false, reason: "bill_not_act" });
    expect(marginalSlabRate(2025, "old", D(800000))).toMatchObject({ ok: true, sure: true });
  });
});

describe("the surcharge", () => {
  it("the bands by year: 12%, then 15% over ₹1 crore; 10% from ₹50 lakh; 25% and 37% from FY 2019-20; 25% the most under the new regime from FY 2023-24", () => {
    const rows = (regime: TaxRegime, years: number[]) => years.map((fy) => sBrief(surchargeRowFor(fy, regime)));
    expect(rows("old", [2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2025, 2026, 2027])).toEqual([
      "none",
      "100@12 | -",
      "100@15 | -",
      "50@10 100@15 | -",
      "50@10 100@15 | -",
      "50@10 100@15 200@25* 500@37* | 111A,112A",
      "50@10 100@15 200@25* 500@37* | 111A,112A,dividend",
      "50@10 100@15 200@25* 500@37* | 111A,112A,dividend",
      "50@10 100@15 200@25* 500@37* | 111A,112,112A,dividend",
      "50@10 100@15 200@25* 500@37* | 111A,112,112A,dividend",
      "50@10 100@15 200@25* 500@37* | 111A,112,112A,dividend",
      "50@10 100@15 200@25* 500@37* | 111A,112,112A,dividend",
      "none",
    ]);
    expect(rows("new", [2019, 2020, 2022, 2023, 2025, 2026])).toEqual([
      "none",
      "50@10 100@15 200@25* 500@37* | 111A,112A,dividend",
      "50@10 100@15 200@25* 500@37* | 111A,112,112A,dividend",
      "50@10 100@15 200@25* | 111A,112,112A,dividend",
      "50@10 100@15 200@25* | 111A,112,112A,dividend",
      "50@10 100@15 200@25* | 111A,112,112A,dividend",
    ]);
  });

  it("is the rate of the band the total income falls in; exactly on a limit is the band below", () => {
    expect([40 * LAKH, 50 * LAKH, 50 * LAKH + 10, CRORE, CRORE + 10, 2 * CRORE].map((x) => surcharge(2025, "new", x))).toEqual([
      "0% over 0 up to 5000000",
      "0% over 0 up to 5000000",
      "10% over 5000000 up to 10000000",
      "10% over 5000000 up to 10000000",
      "15% over 10000000 up to 20000000",
      "15% over 10000000 up to 20000000",
    ]);
    expect([80 * LAKH, 2 * CRORE].map((x) => surcharge(2016, "old", x))).toEqual(["0% over 0 up to 10000000", "15% over 10000000 up to -"]);
    expect(surcharge(2018, "old", 80 * LAKH)).toBe("10% over 5000000 up to 10000000");
    // before the 25% and 37% bands, any total over ₹1 crore has its rate
    expect(surcharge(2018, "old", 9 * CRORE)).toBe("15% over 10000000 up to -");
  });

  it("over ₹2 crore needs the income other than capital gains at special rates and dividends, and is exact with it", () => {
    expect(surcharge(2024, "old", 3 * CRORE)).toBe("depends_on_kinds_of_income");
    expect(surcharge(2024, "new", 6 * CRORE)).toBe("depends_on_kinds_of_income");
    // ₹3 crore in all, ₹80 lakh of it other income: 15%; ₹2.5 crore of it other income: 25%
    expect(surcharge(2024, "old", 3 * CRORE, 80 * LAKH)).toBe("15% over 10000000 up to 20000000");
    expect(surcharge(2024, "old", 3 * CRORE, 2.5 * CRORE)).toBe("25% over 20000000 up to 50000000");
    // ₹6 crore of other income: 37% under the old regime, 25% under the new from FY 2023-24, 37% under it before
    expect([surcharge(2024, "old", 6 * CRORE, 6 * CRORE), surcharge(2024, "new", 6 * CRORE, 6 * CRORE), surcharge(2022, "new", 6 * CRORE, 6 * CRORE)]).toEqual([
      "37% over 50000000 up to -",
      "25% over 20000000 up to -",
      "37% over 50000000 up to -",
    ]);
    expect(surcharge(2027, "old", CRORE)).toBe("year_not_in_table");
    expect(surchargeRate(2026, "new", D(60 * LAKH))).toMatchObject({ ok: true, percent: "10", sure: false, reason: "bill_not_act" });
  });
});
