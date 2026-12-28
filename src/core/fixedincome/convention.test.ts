// Golden tests: maturity amounts as each bank rounds them, reproduced to the rupee by its
// own convention, and implied rates that make a closed deposit's series end exactly at the bank's proceeds.
import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { fdValueOn, fdValueUnrounded, fitConvention, impliedRate, maturityGap, maturityValue, rdValueOn, rdValueUnrounded, settleRate, yearFractionBy } from "./accrual";
import { conventionOf, roundingOf, type FixedIncomeTerms } from "./terms";

const fd = (principal: number, rate: string, startDate: string, maturityDate: string, extra: Partial<FixedIncomeTerms> = {}): FixedIncomeTerms => ({
  kind: "fd",
  principal: D(principal),
  rate: D(rate),
  startDate,
  maturityDate,
  compounding: "quarterly",
  payout: "cumulative",
  unit: "deposit",
  ...extra,
});
const rd = (instalment: number, months: number, rate: string, startDate: string, maturityDate: string, extra: Partial<FixedIncomeTerms> = {}): FixedIncomeTerms => ({
  kind: "rd",
  principal: D(instalment * months),
  rate: D(rate),
  startDate,
  maturityDate,
  compounding: "quarterly",
  payout: "cumulative",
  instalment: D(instalment),
  months,
  unit: "rupee",
  ...extra,
});
const r2 = (d: ReturnType<typeof D>) => d.toFixed(2);

describe("HDFC: anniversary quarters on actual days (1/366 in a leap year), maturity amount rounded down", () => {
  const a = fd(65000, "7.35", "2017-05-08", "2019-11-08", { issuer: "HDFC Bank" });
  const b = fd(110000, "7.15", "2019-10-06", "2023-02-06", { issuer: "HDFC" });
  it("is HDFC's default convention", () => {
    expect([conventionOf(a), roundingOf(a)]).toEqual(["act_act", "down"]);
    expect([conventionOf(b), roundingOf(b)]).toEqual(["act_act", "down"]);
  });
  it("65,000 @ 7.35%, 8 May 2017 → 8 Nov 2019: 78,004.44 truncated to 78,004, as the bank rounds it", () => {
    expect(r2(fdValueUnrounded(a, a.maturityDate))).toBe("78004.44");
    expect(maturityValue(a).toFixed()).toBe("78004");
    expect(fdValueOn(a, "2020-06-01").toFixed()).toBe("78004");
  });
  it("1,10,000 @ 7.15%, 6 Oct 2019 → 6 Feb 2023 (13 quarters and a month): 139,351.76 → 139,351, as the bank rounds it", () => {
    expect(r2(fdValueUnrounded(b, b.maturityDate))).toBe("139351.76");
    expect(maturityValue(b).toFixed()).toBe("139351");
  });
  it("the periodic convention misses the 30-month deposit by -22.67", () => {
    expect(r2(maturityValue({ ...a, convention: "periodic", rounding: "none" }).minus(78004))).toBe("-22.67");
  });
  it("counts each day by its own year", () => {
    // 2019-10-06 → 2020-01-06: 87 days of 2019 at 1/365 + 5 days of 2020 at 1/366
    expect(yearFractionBy("act_act", "2019-10-06", "2020-01-06").toFixed(12)).toBe(D(87).div(365).plus(D(5).div(366)).toFixed(12));
    expect(yearFractionBy("periodic", "2019-10-06", "2020-01-06").toFixed(12)).toBe(D(92).div(365).toFixed(12));
  });
});

describe("Axis: principal × (1 + r/4)^completed quarters, maturity value rounded half up", () => {
  const cases: [string, FixedIncomeTerms, string, string][] = [
    ["95,000 @ 7.2%, 12 months", fd(95000, "7.2", "2017-08-21", "2018-08-21", { issuer: "Axis Bank" }), "102026.91", "102027"],
    ["33,000 @ 5.9%, 30 months", fd(33000, "5.9", "2021-07-09", "2024-01-09", { issuer: "Axis" }), "38203.62", "38204"],
    ["52,000 @ 6.6%, 18 months", fd(52000, "6.6", "2020-10-28", "2022-04-28", { issuer: "Axis Bank" }), "57365.09", "57365"],
    ["58,000 @ 6.4%, 60 months", fd(58000, "6.4", "2017-06-15", "2022-06-15", { issuer: "Axis Bank" }), "79671.35", "79671"],
  ];
  for (const [name, t, unrounded, paid] of cases) {
    it(`${name}: ${unrounded} → ${paid}, as the bank rounds it`, () => {
      expect([conventionOf(t), roundingOf(t)]).toEqual(["periodic", "nearest"]);
      expect(r2(fdValueUnrounded(t, t.maturityDate))).toBe(unrounded);
      expect(maturityValue(t).toFixed()).toBe(paid);
    });
  }
  it("actual/actual misses the 30-month deposit by +8.62", () => {
    const t = cases[1]![1];
    expect(r2(maturityValue({ ...t, convention: "act_act", rounding: "none" }).minus(38204))).toBe("8.62");
  });
  it("RDs: Σ R(1 + r/4)^(j/3), the textbook formula, to the rupee as the bank rounds it", () => {
    const a = rd(6500, 24, "7.0", "2017-08-21", "2019-08-21", { issuer: "Axis Bank" });
    expect(r2(rdValueUnrounded(a, a.maturityDate))).toBe("167828.58");
    expect(maturityValue(a).toFixed()).toBe("167829");
    const b = rd(1800, 30, "6.2", "2019-11-14", "2022-05-14", { issuer: "Axis Bank" });
    expect(r2(rdValueUnrounded(b, b.maturityDate))).toBe("58524.04");
    expect(maturityValue(b).toFixed()).toBe("58524");
  });
  it("an RD's value grows smoothly between instalments and never jumps backwards", () => {
    const a = rd(6500, 24, "7.0", "2017-08-21", "2019-08-21", { issuer: "Axis Bank" });
    let prev = D(0);
    for (const d of ["2017-09-20", "2017-09-21", "2017-10-05", "2017-11-20", "2017-11-21", "2018-06-30", "2019-08-20", "2019-08-21"]) {
      const v = rdValueOn(a, d);
      expect(v.gte(prev)).toBe(true);
      prev = v;
    }
  });
});

describe("fitting the convention to a printed maturity amount", () => {
  it("picks the convention that reproduces the bank's figure whatever the issuer is called", () => {
    const hdfc = fitConvention(fd(65000, "7.35", "2017-05-08", "2019-11-08", { maturityAmount: D(78004) }));
    expect([hdfc.convention, hdfc.rounding]).toEqual(["act_act", "down"]);
    const hdfc2 = fitConvention(fd(110000, "7.15", "2019-10-06", "2023-02-06", { maturityAmount: D(139351), issuer: "Sample Bank" }));
    expect([hdfc2.convention, hdfc2.rounding]).toEqual(["act_act", "down"]);
    const axis = fitConvention(fd(33000, "5.9", "2021-07-09", "2024-01-09", { maturityAmount: D(38204) }));
    expect([axis.convention, axis.rounding]).toEqual(["periodic", "nearest"]);
    const axisRd = fitConvention(rd(1800, 30, "6.2", "2019-11-14", "2022-05-14", { maturityAmount: D(58524) }));
    expect([axisRd.convention, axisRd.rounding]).toEqual(["periodic", "nearest"]);
    expect(maturityGap(hdfc)!.toFixed()).toBe("0");
  });
  it("leaves the terms alone when nothing reproduces the figure, and says by how much the model misses", () => {
    const t = fitConvention(fd(65000, "7.35", "2017-05-08", "2019-11-08", { maturityAmount: D(80000), issuer: "HDFC Bank" }));
    expect(t.convention).toBeUndefined();
    expect(maturityGap(t)!.toFixed()).toBe("-1996");
  });
});

describe("implied rates on the series' own model", () => {
  it("a closed FD's value on its closing date is exactly what the bank paid, whichever convention", () => {
    for (const convention of ["periodic", "act_act"] as const) {
      for (const rounding of ["none", "nearest", "down"] as const) {
        const base = { ...fd(65000, "0", "2020-05-12", "2021-12-28"), convention, rounding, issuer: "HDFC" };
        const rate = impliedRate(base, D(71048))!;
        const t = { ...base, rate };
        expect(fdValueOn(t, t.maturityDate).toDecimalPlaces(2).toFixed(2)).toBe("71048.00");
        expect(rate.decimalPlaces()).toBeLessThanOrEqual(8);
      }
    }
  });
  it("an RD closed early (22 of 30 instalments) ends at its proceeds", () => {
    const base = rd(1800, 30, "0", "2019-11-14", "2021-09-03", { issuer: "Axis Bank" });
    const rate = impliedRate(base, D(41562))!;
    expect(rdValueOn({ ...base, rate }, "2021-09-03").toFixed(2)).toBe("41562.00");
  });
  it("is null for a payout FD or a target below the principal", () => {
    expect(impliedRate({ ...fd(100000, "0", "2024-01-01", "2025-01-01"), payout: "quarterly" }, D(107000))).toBeNull();
    expect(impliedRate(fd(100000, "0", "2024-01-01", "2025-01-01"), D(99000))).toBeNull();
    expect(impliedRate(fd(100000, "0", "2024-01-01", "2025-01-01"), D(100000))!.toFixed()).toBe("0");
  });
});

describe("a closed deposit's rate is the bank's quoted rate when one pays exactly what it paid", () => {
  // invented deposits, each paid as HDFC pays: exactly a two-decimal card rate on actual days, rounded to the rupee
  const cases: [string, FixedIncomeTerms, string, string, string][] = [
    ["RD 18 × 4,500 from 19 Apr 2018, paid 85,550", rd(4500, 18, "0", "2018-04-19", "2019-10-19", { issuer: "HDFC" }), "85550", "6.9", "nearest"],
    ["RD 12 × 3,200 from 14 Aug 2016, paid 40,041", rd(3200, 12, "0", "2016-08-14", "2017-08-13", { issuer: "HDFC" }), "40041", "7.8", "down"],
    ["FD 42,000 from 22 Jan 2020, matured 22 Jul 2022 with 49,092", fd(42000, "0", "2020-01-22", "2022-07-22", { issuer: "HDFC" }), "49092", "6.3", "down"],
    ["FD 1,12,000 from 30 Oct 2017, closed 21 Dec 2018 with 1,19,754", fd(112000, "0", "2017-10-30", "2018-12-21", { issuer: "HDFC" }), "119754", "5.9", "nearest"],
    ["FD 68,000 from 27 May 2019, closed 9 Feb 2021 with 74,772", fd(68000, "0", "2019-05-27", "2021-02-09", { issuer: "HDFC" }), "74772", "5.6", "nearest"],
  ];
  for (const [name, base, paid, rate, rounding] of cases) {
    it(`${name}: ${rate}% on actual days, rounded ${rounding}`, () => {
      const t = settleRate(base, D(paid))!;
      expect([t.rate.toFixed(), t.convention, t.rounding]).toEqual([rate, "act_act", rounding]);
      expect(maturityValue(t).toFixed()).toBe(paid);
    });
  }
  it("without such a rate, the exact one on the deposit's own convention (left as the institution's, assumed)", () => {
    const t = settleRate(fd(52500, "0", "2019-07-30", "2020-12-08", { issuer: "HDFC" }), D(56778))!;
    expect(t.rate.decimalPlaces()).toBeGreaterThan(2);
    expect(t.convention).toBeUndefined();
    expect(fdValueOn(t, t.maturityDate).toDecimalPlaces(2).toFixed(2)).toBe("56778.00");
  });
  it("a printed convention and rounding are kept: only the rate is solved", () => {
    const t = settleRate(fd(27000, "0", "2020-03-04", "2021-11-15", { issuer: "Axis Bank", convention: "periodic", rounding: "nearest" }), D(29675))!;
    expect([t.convention, t.rounding]).toEqual(["periodic", "nearest"]);
    expect(maturityValue(t).toFixed()).toBe("29675");
  });
});
