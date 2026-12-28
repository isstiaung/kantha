import { describe, it, expect } from "vitest";
import { D } from "@/core/model/decimal";
import { twr } from "./twr";
import { addMonths, fyLabel, fyRange, indianFy, periodRange, sampleDates } from "./periods";
import type { SeriesPoint } from "./context";
import type { CashFlow } from "./xirr";

const series = (rows: [string, number][]): SeriesPoint[] => rows.map(([date, value]) => ({ date, value: D(value) }));
const flows = (rows: [string, number][]): CashFlow[] => rows.map(([date, amount]) => ({ date, amount: D(amount) }));
/** A valuation point; `before` is the scope just before that day's flows, at that day's prices. */
const pt = (date: string, value: number, before?: number): SeriesPoint => (before === undefined ? { date, value: D(value) } : { date, value: D(value), before: D(before) });

describe("twr", () => {
  it("no flows: growth is the value ratio; annualised over the real day count", () => {
    const r = twr(series([["2023-01-01", 100], ["2024-01-01", 110], ["2025-01-01", 121]]), []);
    expect(r.cumulative!.toFixed()).toBe("0.21");
    expect(r.days).toBe(731);
    expect(r.annualised!.toNumber()).toBeCloseTo(Math.pow(1.21, 365 / 731) - 1, 12);
    expect(r.subPeriods).toBe(2);
    expect(r.growth.map((g) => g.index.toFixed())).toEqual(["1", "1.1", "1.21"]);
  });

  it("chain-links at every flow day, valuing the scope just before the flows (hand-computed)", () => {
    // 01-01 → 01-10  no flow, 1000 → 1100                                   × 1.1
    // 01-11          holdings move +5% to 1155 (before), then 500 is paid in   × 1155/1100 = 1.05
    //                and sits as cash: close 1655 = 1155 + 500                × 1655/(1155 + 500) = 1
    // 01-11 → 01-20  +10% on everything: 1820.5                               × 1.1
    // 01-21          -5% to 1729.475 (before), then 300 is taken out: 1429.475 × 0.95 and (1429.475 + 300)/1729.475 = 1
    // TWR = 1.1 × 1.05 × 1.1 × 0.95 = 1.206975
    const r = twr(
      [pt("2024-01-01", 1000), pt("2024-01-10", 1100), pt("2024-01-11", 1655, 1155), pt("2024-01-20", 1820.5), pt("2024-01-21", 1429.475, 1729.475)],
      flows([["2024-01-11", -500], ["2024-01-21", 300]]),
    );
    expect(r.cumulative!.toFixed()).toBe("0.206975");
    expect(r.subPeriods).toBe(6); // two flow days count two each
    expect(r.skipped).toBe(0);
    expect(r.growth.map((g) => g.index.toFixed())).toEqual(["1", "1.1", "1.155", "1.2705", "1.206975"]);
    // the money weighting moves XIRR but not this: the same returns with 20x the flows give the same TWR
    const big = twr(
      [pt("2024-01-01", 1000), pt("2024-01-10", 1100), pt("2024-01-11", 11155, 1155), pt("2024-01-20", 12270.5), pt("2024-01-21", 5656.975, 11656.975)],
      flows([["2024-01-11", -10000], ["2024-01-21", 6000]]),
    );
    expect(big.cumulative!.toFixed()).toBe("0.206975");
  });

  it("the flow itself earns what it is worth at the close against what it cost: fees, a price away from the close", () => {
    // 10 units held at 100. 10 more bought at 102 + 4 fee (1024 paid); close 101: before 1010, after 2020.
    // × 1010/1000 up to the buy, × 2020/(1010 + 1024) for the buy itself.
    const r = twr([pt("2024-03-01", 1000), pt("2024-03-04", 2020, 1010)], flows([["2024-03-04", -1024]]));
    expect(r.cumulative!.minus(D(1010).div(1000).times(D(2020).div(2034)).minus(1)).abs().lt("1e-35")).toBe(true);
  });

  it("first money into an empty scope: nothing before it to measure, the day's own return counts", () => {
    // empty on 01-01; 1010 paid in on 01-02 buys 10 units at 100 with a 10 fee, close 105 → 1050; then 1100.
    const r = twr([pt("2024-01-01", 0), pt("2024-01-02", 1050, 0), pt("2024-01-03", 1100)], flows([["2024-01-02", -1010]]));
    expect(r.cumulative!.minus(D(1100).div(1010).minus(1)).abs().lt("1e-35")).toBe(true);
    expect(r.skipped).toBe(0);
  });

  it("a holding sold to zero and bought again: the empty stretch is skipped, not -100%", () => {
    // 10 @ 100 → sold at 120 (1200 out, close 0) → empty two points → 5 bought at 60 (300 in) → 66.
    // × 1.2 × (0 + 1200)/1200 × (300/300) × 1.1 = 1.32
    const r = twr(
      [pt("2024-01-01", 1000), pt("2024-02-01", 0, 1200), pt("2024-03-01", 0), pt("2024-04-01", 0), pt("2024-05-01", 300, 0), pt("2024-06-01", 330)],
      flows([["2024-02-01", 1200], ["2024-05-01", -300]]),
    );
    expect(r.cumulative!.toFixed()).toBe("0.32");
    expect(r.skipped).toBe(0);
    expect(r.growth.map((g) => g.index.toFixed())).toEqual(["1", "1.2", "1.2", "1.2", "1.2", "1.32"]);
  });

  it("income paid after the holding is sold belongs to its last measured sub-period", () => {
    // sold for 1200 (close of the sale sub-period: 0 + 1200), dividend 30 a month later: × 1230/1200
    const r = twr([pt("2024-01-01", 1000), pt("2024-02-01", 0, 1200), pt("2024-03-01", 0, 0)], flows([["2024-02-01", 1200], ["2024-03-01", 30]]));
    expect(r.cumulative!.toFixed()).toBe("0.23");
    expect(r.skipped).toBe(0);
    // with nothing measured before it in the window, the income cannot be placed
    const alone = twr([pt("2024-02-15", 0), pt("2024-03-01", 0, 0)], flows([["2024-03-01", 30]]));
    expect(alone.cumulative).toBeNull();
    expect(alone.skipped).toBe(1);
  });

  it("a flow day without `before` reads the money as moving right after the previous point", () => {
    // 100 → (+50 in) → 160: 160/(100 + 50); → (30 out) → 143: (143 + 30)/160
    const r = twr(series([["2024-01-01", 100], ["2024-02-01", 160], ["2024-03-01", 143]]), flows([["2024-01-20", -50], ["2024-02-15", 30]]));
    expect(r.cumulative!.minus(D(160).div(150).times(D(173).div(160)).minus(1)).abs().lt("1e-35")).toBe(true);
    // flows on the first valuation date belong to the opening value
    expect(twr(series([["2024-01-01", 100], ["2024-02-01", 110]]), flows([["2024-01-01", -100]])).cumulative!.toFixed()).toBe("0.1");
  });

  it("a negative value is not a return: skipped and counted, never floored to -100%", () => {
    const r = twr(series([["2024-01-01", 100], ["2024-01-02", -20], ["2024-01-03", 50], ["2024-01-04", 55]]), []);
    expect(r.skipped).toBe(2); // 100 → -20 and -20 → 50
    expect(r.cumulative!.toFixed()).toBe("0.1"); // 50 → 55
  });

  it("degenerate inputs", () => {
    expect(twr(series([["2024-01-01", 100]]), []).reason).toMatch(/the value on two days/);
    const allZero = twr(series([["2024-01-01", 0], ["2024-02-01", 0]]), []);
    expect(allZero.cumulative).toBeNull();
    expect(allZero.skipped).toBe(0);
    expect(allZero.reason).toMatch(/Nothing was invested at the start/);
    // a real total loss is -100%, and stays there
    const wipe = twr(series([["2024-01-01", 100], ["2024-02-01", 0]]), []);
    expect(wipe.cumulative!.toFixed()).toBe("-1");
  });
});

describe("periods", () => {
  it("Indian FY runs Apr 1 to Mar 31", () => {
    expect(indianFy("2024-03-31")).toBe(2023);
    expect(indianFy("2024-04-01")).toBe(2024);
    expect(indianFy("2025-01-15")).toBe(2024);
    expect(fyLabel(2024)).toBe("FY 2024-25");
    expect(fyLabel(2099)).toBe("FY 2099-00");
    expect(fyRange(2024)).toEqual({ from: "2024-04-01", to: "2025-03-31" });
  });

  it("addMonths clamps to month end", () => {
    expect(addMonths("2024-01-31", 1)).toBe("2024-02-29");
    expect(addMonths("2023-01-31", 1)).toBe("2023-02-28");
    expect(addMonths("2024-03-15", -3)).toBe("2023-12-15");
    expect(addMonths("2024-11-30", 14)).toBe("2026-01-30");
  });

  it("periodRange windows end at asOf and never start before inception", () => {
    const asOf = "2026-10-25";
    const earliest = "2019-05-10";
    expect(periodRange("1Y", asOf, earliest)).toMatchObject({ from: "2025-10-25", to: asOf, clamped: false });
    expect(periodRange("3Y", asOf, earliest).from).toBe("2023-10-25");
    expect(periodRange("5Y", asOf, earliest).from).toBe("2021-10-25");
    expect(periodRange("YTD", asOf, earliest).from).toBe("2025-12-31");
    expect(periodRange("FY", asOf, earliest).from).toBe("2026-03-31");
    expect(periodRange("FY", "2026-02-10", earliest).from).toBe("2025-03-31");
    expect(periodRange("ALL", asOf, earliest)).toMatchObject({ from: "2019-05-09", clamped: false });
    expect(periodRange("5Y", asOf, "2024-02-01")).toMatchObject({ from: "2024-01-31", clamped: true });
    expect(periodRange("ALL", asOf, null)).toMatchObject({ from: asOf, to: asOf });
  });

  it("sampleDates is daily up to 3 years and month-ends beyond, always including both ends", () => {
    const daily = sampleDates("2024-01-01", "2024-01-10");
    expect(daily).toHaveLength(10);
    const monthly = sampleDates("2019-05-09", "2026-10-25");
    expect(monthly[0]).toBe("2019-05-09");
    expect(monthly[1]).toBe("2019-05-31");
    expect(monthly[monthly.length - 1]).toBe("2026-10-25");
    expect(monthly.length).toBeLessThan(100);
    expect(sampleDates("2024-01-01", "2024-01-01")).toEqual(["2024-01-01"]);
  });
});
