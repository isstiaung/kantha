import { describe, expect, it } from "vitest";
import { D, ZERO } from "@/core/model/decimal";
import { bucketKey, settleYears, type CapitalGainsOptions, type CarriedLoss, type TaxLine, type Term, type YearSettlement } from "./gains";
import type { Charge, RateSpec } from "./rules";

let n = 0;
/** A line as taxLines would give it, with only what the settlement reads set to something that matters. */
function line(fy: number, term: Term, charge: Charge, percent: string | "slab" | "exempt", gain: number, sale?: string): TaxLine {
  const rate: RateSpec = percent === "slab" || percent === "exempt" ? { type: percent } : { type: "flat", percent };
  const g = D(gain);
  return {
    saleTxnId: sale ?? `s${++n}`,
    acquiredTxnId: `b${n}`,
    accountId: "acc",
    instrumentId: "ins",
    instrumentKey: "name:Sample",
    fy,
    taxClass: "listed_equity",
    listed: true,
    event: "sale",
    acquired: `${fy - 2}-05-01`,
    sold: `${fy}-05-01`,
    units: D(1),
    consideration: g.gt(0) ? g : ZERO,
    proceeds: g.gt(0) ? g : ZERO,
    cost: g.gt(0) ? ZERO : g.neg(),
    costForTax: null,
    costBasis: "actual",
    grandfathered: false,
    fmv2018: null,
    gain: g,
    gainForTax: g,
    term,
    rate,
    charge,
    bucket: bucketKey(term, { charge, rate }),
    section: null,
    row: "test",
    sure: true,
    reasons: [],
    foreignCurrency: false,
  };
}
const stSlab = (fy: number, gain: number) => line(fy, "short", "normal", "slab", gain);
const stEquity = (fy: number, gain: number, percent = "20") => line(fy, "short", "111A", percent, gain);
const ltEquity = (fy: number, gain: number, percent = "12.5") => line(fy, "long", "112A", percent, gain);
const ltOther = (fy: number, gain: number, percent = "12.5") => line(fy, "long", "112", percent, gain);
const exempt = (fy: number, gain: number) => line(fy, "long", "exempt", "exempt", gain);

const only = (lines: TaxLine[], options: CapitalGainsOptions = {}): YearSettlement => {
  const years = settleYears(lines, options);
  expect(years).toHaveLength(1);
  return years[0]!;
};
const taxable = (y: YearSettlement): Record<string, string> => Object.fromEntries(y.buckets.map((b) => [b.key, b.taxable.toFixed()]));
const steps = (y: YearSettlement): string[] => y.setOff.map((s) => `${s.from} ${s.lossFy} ${s.lossTerm} -> ${s.bucket} ${s.amount.toFixed()}`);
const losses = (l: readonly CarriedLoss[]): string[] => l.map((c) => `${c.fy} st ${c.shortTerm.toFixed()} lt ${c.longTerm.toFixed()}`);

describe("set-off within the year", () => {
  it("a loss is not spent on gains the yearly exemption covers anyway while a taxed gain is open", () => {
    // long-term equity gain of 20,000 is inside the 1,25,000 limit: free. The short-term loss goes to the slab gain, though its rate is lower.
    const y = only([ltEquity(2025, 20000), stSlab(2025, 10000), stEquity(2025, -10000)], { slabRate: "5" });
    expect(steps(y)).toEqual(["current 2025 short -> short|normal|slab 10000"]);
    expect(y.exemption.used.toFixed()).toBe("20000");
    expect(y.estimate.tax.toFixed()).toBe("0");
    // above the limit, the part over it is taxed at 12.5% and is taken first; the free part is still last
    const over = only([ltEquity(2025, 200000), stSlab(2025, 10000), stEquity(2025, -80000)], { slabRate: "5" });
    expect(steps(over)).toEqual(["current 2025 short -> long|112A|12.5 75000", "current 2025 short -> short|normal|slab 5000"]);
    expect(over.exemption.used.toFixed()).toBe("125000");
    expect(taxable(over)["long|112A|12.5"]).toBe("0");
    expect(taxable(over)["short|normal|slab"]).toBe("5000");
  });
  it("a loss with only exempt-covered gains to go against is still set off before it is carried", () => {
    const y = only([ltEquity(2025, 20000), stEquity(2025, -30000)]);
    expect(steps(y)).toEqual(["current 2025 short -> long|112A|12.5 20000"]);
    expect(losses(y.losses.carriedOut)).toEqual(["2025 st 10000 lt 0"]);
  });
  it("a short-term loss goes against any gain, the highest-taxed first; at one rate, gains outside the yearly exemption first", () => {
    const y = only([stSlab(2025, -100_000), stEquity(2025, 60_000), ltOther(2025, 50_000), ltEquity(2025, 200_000)]);
    expect(steps(y)).toEqual(["current 2025 short -> short|111A|20 60000", "current 2025 short -> long|112|12.5 40000"]);
    expect(taxable(y)).toEqual({ "long|112A|12.5": "75000", "long|112|12.5": "10000", "short|111A|20": "0", "short|normal|slab": "0" });
    expect(y.reasons).toEqual(["set_off_order"]);
    expect(losses(y.losses.carriedOut)).toEqual([]);
  });

  it("a slab-rate gain ranks above every flat rate when the owner's rate is not given, and by that rate when it is", () => {
    const lines = () => [stEquity(2025, -100), stSlab(2025, 80), stEquity(2025, 0), line(2025, "short", "111A", "15", 80)];
    expect(steps(only(lines()))).toEqual(["current 2025 short -> short|normal|slab 80", "current 2025 short -> short|111A|15 20"]);
    expect(steps(only(lines(), { slabRate: 5 }))).toEqual(["current 2025 short -> short|111A|15 80", "current 2025 short -> short|normal|slab 20"]);
  });

  it("a long-term loss goes only against long-term gains; what is left is carried on, and the short-term gain is taxed in full", () => {
    const y = only([ltOther(2025, -100_000), stEquity(2025, 80_000), ltEquity(2025, 30_000)]);
    expect(steps(y)).toEqual(["current 2025 long -> long|112A|12.5 30000"]);
    expect(taxable(y)).toMatchObject({ "short|111A|20": "80000", "long|112A|12.5": "0" });
    expect([y.losses.added.longTerm.toFixed(), y.losses.added.shortTerm.toFixed(), losses(y.losses.carriedOut)]).toEqual(["70000", "0", ["2025 st 0 lt 70000"]]);
    // the order did not matter: one gain to go against
    expect(y.reasons).toEqual([]);
  });

  it("gains and losses of one bucket are netted before anything else; a long-term loss is used on long-term gains before a short-term one", () => {
    const y = only([ltEquity(2025, 500_000), ltEquity(2025, -100_000), ltOther(2025, -50_000), stSlab(2025, -20_000), stEquity(2025, 5_000)]);
    const own = y.buckets.find((b) => b.key === "long|112A|12.5")!;
    expect([own.gains.toFixed(), own.losses.toFixed(), own.net.toFixed()]).toEqual(["500000", "100000", "400000"]);
    expect(steps(y)).toEqual(["current 2025 long -> long|112A|12.5 50000", "current 2025 short -> short|111A|20 5000", "current 2025 short -> long|112A|12.5 15000"]);
    // 4,00,000 − 50,000 − 15,000 − the 1,25,000 exemption
    expect(taxable(y)["long|112A|12.5"]).toBe("210000");
  });

  it("an exempt gain or loss is in no set-off", () => {
    const y = only([line(2017, "long", "exempt", "exempt", -40_000), line(2017, "long", "exempt", "exempt", 90_000), stEquity(2017, 10_000, "15")]);
    expect([y.exempt.toFixed(), steps(y), taxable(y)]).toEqual(["50000", [], { "short|111A|15": "10000" }]);
  });
});

describe("the yearly exemption on long-term gains from shares and equity funds", () => {
  it("1,00,000 until FY 2023-24, 1,25,000 from FY 2024-25, none before FY 2018-19", () => {
    const left = (fy: number, percent: string) => {
      const y = only([ltEquity(fy, 150_000, percent)]);
      return [y.exemption.limit?.toFixed() ?? null, y.exemption.used.toFixed(), y.buckets[0]!.taxable.toFixed(), y.estimate.tax.toFixed()];
    };
    expect(left(2018, "10")).toEqual(["100000", "100000", "50000", "5000"]);
    expect(left(2023, "10")).toEqual(["100000", "100000", "50000", "5000"]);
    expect(left(2025, "12.5")).toEqual(["125000", "125000", "25000", "3125"]);
    expect(only([ltEquity(2025, 90_000)]).exemption.used.toFixed()).toBe("90000");
    expect(only([stEquity(2017, 1_000, "15")]).exemption.limit).toBeNull();
  });

  it("applies to what is left after losses, this year's and those brought forward", () => {
    const y = only([ltEquity(2025, 200_000), ltOther(2025, -50_000)]);
    expect([y.exemption.used.toFixed(), taxable(y)["long|112A|12.5"]]).toEqual(["125000", "25000"]);
    const [, next] = settleYears([ltOther(2024, -150_000), ltEquity(2025, 200_000)]);
    expect([steps(next!), next!.exemption.used.toFixed(), taxable(next!)["long|112A|12.5"]]).toEqual([["carried 2024 long -> long|112A|12.5 150000"], "50000", "0"]);
    // not to other long-term gains
    expect(only([ltOther(2025, 200_000)]).exemption.used.toFixed()).toBe("0");
  });

  it("FY 2024-25: one limit over the 10% and the 12.5% gains, the higher rate first, and the split is not sure", () => {
    const y = only([ltEquity(2024, 100_000, "10"), ltEquity(2024, 100_000, "12.5")]);
    expect(y.exemption.split.map((s) => `${s.bucket} ${s.amount.toFixed()}`)).toEqual(["long|112A|12.5 100000", "long|112A|10 25000"]);
    expect([taxable(y), y.estimate.tax.toFixed(), y.exemption.sure, y.reasons]).toEqual([{ "long|112A|10": "75000", "long|112A|12.5": "0" }, "7500", false, ["exemption_split_2024"]]);
    // when the limit covers both, or there is one rate only, there is nothing to split
    expect(only([ltEquity(2024, 50_000, "10"), ltEquity(2024, 50_000, "12.5")]).exemption.sure).toBe(true);
    expect(only([ltEquity(2024, 500_000, "12.5")]).exemption.sure).toBe(true);
  });
});

describe("losses carried forward", () => {
  it("eight years after the year of the loss, then it lapses", () => {
    // a loss of FY 2017-18, nothing sold for eight years, a gain in the ninth
    const years = settleYears([stSlab(2017, -1_000), stSlab(2026, 500)]);
    expect(years.map((y) => y.fy)).toEqual([2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026]);
    expect(losses(years[0]!.losses.carriedOut)).toEqual(["2017 st 1000 lt 0"]);
    for (const y of years.slice(1, 9)) expect(losses(y.losses.carriedIn), `FY ${y.fy}`).toEqual(["2017 st 1000 lt 0"]);
    expect([losses(years[7]!.losses.carriedOut), losses(years[7]!.losses.lapsed)]).toEqual([["2017 st 1000 lt 0"], []]);
    expect([losses(years[8]!.losses.carriedOut), losses(years[8]!.losses.lapsed)]).toEqual([[], ["2017 st 1000 lt 0"]]);
    expect([losses(years[9]!.losses.carriedIn), steps(years[9]!), years[9]!.buckets[0]!.taxable.toFixed()]).toEqual([[], [], "500"]);
  });

  it("used in the eighth year, oldest loss first; a long-term one only against long-term gains", () => {
    const years = settleYears([stSlab(2017, -1_000), ltOther(2018, -300, "20"), stSlab(2020, -200), stEquity(2025, 400), ltOther(2025, 100)]);
    const y = years.find((x) => x.fy === 2025)!;
    expect(losses(y.losses.carriedIn)).toEqual(["2017 st 1000 lt 0", "2018 st 0 lt 300", "2020 st 200 lt 0"]);
    expect(steps(y)).toEqual(["carried 2017 short -> short|111A|20 400", "carried 2017 short -> long|112|12.5 100"]);
    expect([losses(y.losses.used), losses(y.losses.lapsed), losses(y.losses.carriedOut)]).toEqual([["2017 st 500 lt 0"], ["2017 st 500 lt 0"], ["2018 st 0 lt 300", "2020 st 200 lt 0"]]);
    expect(y.estimate.tax.toFixed()).toBe("0");
  });

  it("this year's loss is used before one brought forward", () => {
    const [, y] = settleYears([stSlab(2024, -500), stSlab(2025, -300), stEquity(2025, 600)]);
    expect(steps(y!)).toEqual(["current 2025 short -> short|111A|20 300", "carried 2024 short -> short|111A|20 300"]);
    expect(losses(y!.losses.carriedOut)).toEqual(["2024 st 200 lt 0"]);
  });

  it("losses as filed replace what the app worked out as the opening figure of that year", () => {
    const lines = [stSlab(2023, -1_000), stEquity(2025, 5_000)];
    const mine = settleYears(lines).find((y) => y.fy === 2025)!;
    expect([mine.losses.asFiled, losses(mine.losses.carriedIn), taxable(mine)["short|111A|20"]]).toEqual([false, ["2023 st 1000 lt 0"], "4000"]);
    const filed = settleYears(lines, { openingLosses: { 2025: [{ fy: 2022, shortTerm: D(2_500), longTerm: D(700) }] } }).find((y) => y.fy === 2025)!;
    expect([filed.losses.asFiled, losses(filed.losses.carriedIn), taxable(filed)["short|111A|20"], losses(filed.losses.carriedOut)]).toEqual([true, ["2022 st 2500 lt 700"], "2500", ["2022 st 0 lt 700"]]);
    // a year with nothing filed goes on from the year before
    expect(settleYears(lines, { openingLosses: { 2024: [] } }).find((y) => y.fy === 2025)!.losses.carriedIn).toEqual([]);
  });
});

describe("an exempt gain is outside set-off", () => {
  it("is in no bucket and no tax, no loss is spent on it, and a loss beside it is not carried", () => {
    const [y, next] = settleYears([exempt(2024, 1_000), exempt(2024, -400), stSlab(2024, -300), exempt(2025, -200)]);
    expect([y!.exempt.toFixed(), Object.keys(taxable(y!)), y!.estimate.tax.toFixed(), steps(y!), losses(y!.losses.carriedOut)]).toEqual(["600", ["short|normal|slab"], "0", [], ["2024 st 300 lt 0"]]);
    expect([next!.exempt.toFixed(), losses(next!.losses.carriedOut)]).toEqual(["-200", ["2024 st 300 lt 0"]]);
  });
});

describe("estimated tax", () => {
  it("flat rates as they are; slab-rate gains only when the owner's rate is given", () => {
    const lines = () => [stSlab(2025, 10_000), stEquity(2025, 10_000), ltOther(2025, 10_000)];
    const none = only(lines()).estimate;
    // 2,000 + 1,250, and 4% cess
    expect([none.tax.toFixed(), none.slabTaxable.toFixed(), none.slabRate, none.cess.toFixed(), none.total.toFixed(), none.complete]).toEqual(["3250", "10000", null, "130", "3380", false]);
    expect(only(lines()).buckets.find((b) => b.key === "short|normal|slab")).toMatchObject({ tax: null, surcharge: null });
    const with30 = only(lines(), { slabRate: "30" }).estimate;
    expect([with30.tax.toFixed(), with30.cess.toFixed(), with30.total.toFixed(), with30.complete]).toEqual(["6250", "250", "6500", true]);
    // no slab-rate gain: complete without the rate
    expect(only([stEquity(2025, 10_000)]).estimate.complete).toBe(true);
  });

  it("surcharge: capped at 15% on tax under s.111A, 112 and 112A; in full at the slab rate", () => {
    const y = only([stSlab(2025, 10_000), stEquity(2025, 10_000), ltOther(2025, 10_000)], { slabRate: 30, surchargeRate: 25 });
    expect(Object.fromEntries(y.buckets.map((b) => [b.key, b.surcharge!.toFixed()]))).toEqual({ "long|112|12.5": "187.5", "short|111A|20": "300", "short|normal|slab": "750" });
    // (6,250 + 1,237.5) × 4%
    expect([y.estimate.surcharge.toFixed(), y.estimate.cess.toFixed(), y.estimate.total.toFixed(), y.reasons]).toEqual(["1237.5", "299.5", "7787", []]);
    // at or under the cap it is the owner's rate
    expect(only([stEquity(2025, 10_000)], { surchargeRate: 10 }).estimate.surcharge.toFixed()).toBe("200");
  });

  it("the years the cap began are not sure: said where the cap or its absence changes the figure", () => {
    // FY 2021-22: s.112 not capped yet by the table, s.111A capped
    const y = only([stEquity(2021, 10_000, "15"), ltOther(2021, 10_000, "20")], { surchargeRate: 25 });
    expect([y.buckets.map((b) => `${b.key} ${b.surcharge!.toFixed()}`), y.reasons]).toEqual([["long|112|20 500", "short|111A|15 225"], ["surcharge_cap_start"]]);
    expect(only([stEquity(2021, 10_000, "15")], { surchargeRate: 15 }).reasons).toEqual([]);
  });

  it("cess: 3% for FY 2017-18, 4% after; before that the table has none and the year says so", () => {
    const cess = (fy: number) => {
      const y = only([stEquity(fy, 10_000, "15")]);
      return [y.estimate.cessPercent?.toFixed() ?? null, y.estimate.cess.toFixed(), y.reasons];
    };
    expect(cess(2017)).toEqual(["3", "45", []]);
    expect(cess(2018)).toEqual(["4", "60", []]);
    expect(cess(2016)).toEqual([null, "0", ["outside_rules_sheet"]]);
  });

  it("years with nothing in them are listed when asked for, and no lines at all is no years", () => {
    expect(settleYears([])).toEqual([]);
    expect(settleYears([stEquity(2024, 100)], { fromFy: 2022, throughFy: 2026 }).map((y) => y.fy)).toEqual([2022, 2023, 2024, 2025, 2026]);
  });
});
