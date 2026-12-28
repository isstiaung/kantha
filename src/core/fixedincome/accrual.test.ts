import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import {
  accrualPriceSeries,
  addMonths,
  bondAccruedOn,
  bondValueOn,
  couponSchedule,
  fdPayoutSchedule,
  fdValueOn,
  maturityValue,
  nextEventAfter,
  periodEnds,
} from "./accrual";
import { parseTerms, serialiseTerms, termsOf, withTerms, type FixedIncomeTerms } from "./terms";

const quarterlyFd: FixedIncomeTerms = {
  kind: "fd",
  principal: D(100000),
  rate: D(8),
  startDate: "2024-01-15",
  maturityDate: "2026-01-15",
  compounding: "quarterly",
  payout: "cumulative",
  issuer: "Sample Small Finance Bank",
};

const simpleFd: FixedIncomeTerms = {
  kind: "fd",
  principal: D(50000),
  rate: D(7),
  startDate: "2024-03-01",
  maturityDate: "2025-03-01",
  compounding: "simple",
  payout: "at_maturity",
};

const monthlyPayoutFd: FixedIncomeTerms = {
  kind: "fd",
  principal: D(50000),
  rate: D("7.5"),
  startDate: "2024-03-01",
  maturityDate: "2025-03-01",
  compounding: "quarterly",
  payout: "monthly",
};

const semiAnnualBond: FixedIncomeTerms = {
  kind: "bond",
  principal: D(20000),
  rate: D("9.5"),
  startDate: "2024-06-10",
  maturityDate: "2027-06-10",
  compounding: "simple",
  payout: "half_yearly",
  faceValue: D(1000),
  couponRate: D(8),
  couponFrequency: "half_yearly",
};

const r2 = (d: ReturnType<typeof D>) => d.toDecimalPlaces(2).toFixed();

describe("calendar helpers", () => {
  it("adds months clamping to month end", () => {
    expect(addMonths("2024-01-31", 1)).toBe("2024-02-29");
    expect(addMonths("2023-01-31", 1)).toBe("2023-02-28");
    expect(addMonths("2024-01-15", 3)).toBe("2024-04-15");
    expect(addMonths("2024-11-30", 3)).toBe("2025-02-28");
  });
  it("lists period ends within the term", () => {
    expect(periodEnds("2024-01-15", "2025-01-15", 3)).toEqual(["2024-04-15", "2024-07-15", "2024-10-15", "2025-01-15"]);
    expect(periodEnds("2024-01-15", "2024-04-14", 3)).toEqual([]);
  });
});

describe("fdValueOn: quarterly compounding, cumulative", () => {
  it("is the principal on or before the start date", () => {
    expect(fdValueOn(quarterlyFd, "2024-01-15").toFixed()).toBe("100000");
    expect(fdValueOn(quarterlyFd, "2023-12-31").toFixed()).toBe("100000");
  });
  it("compounds at r/4 per completed quarter", () => {
    // two full quarters: 100000 × 1.02²
    expect(fdValueOn(quarterlyFd, "2024-07-15").toFixed()).toBe("104040");
  });
  it("earns simple interest for the broken period after the last completed quarter", () => {
    // 30 days into the third quarter: 104040 × (1 + 0.08 × 30/365) = 104724.0986… (canonical form drops the trailing zero)
    expect(r2(fdValueOn(quarterlyFd, "2024-08-14"))).toBe("104724.1");
  });
  it("reaches (1 + r/4)^8 at maturity and stays there", () => {
    // 100000 × 1.02^8 = 117165.938…
    expect(r2(fdValueOn(quarterlyFd, "2026-01-15"))).toBe("117165.94");
    expect(r2(fdValueOn(quarterlyFd, "2027-01-01"))).toBe("117165.94");
    expect(r2(maturityValue(quarterlyFd))).toBe("117165.94");
  });
});

describe("fdValueOn: simple interest", () => {
  it("grows linearly on actual/365", () => {
    // 184 days: 50000 × (1 + 0.07 × 184/365) = 51764.38
    expect(r2(fdValueOn(simpleFd, "2024-09-01"))).toBe("51764.38");
    // 365 days: 50000 × 1.07
    expect(fdValueOn(simpleFd, "2025-03-01").toFixed()).toBe("53500");
  });
});

describe("fdValueOn: monthly payout", () => {
  it("carries only the interest accrued since the last payout", () => {
    // 15 days after start, nothing paid yet: 50000 + 50000 × 0.075 × 15/365 = 50154.11
    expect(r2(fdValueOn(monthlyPayoutFd, "2024-03-16"))).toBe("50154.11");
    // 9 days after the 1 Apr payout: 50000 + 50000 × 0.075 × 9/365 = 50092.47
    expect(r2(fdValueOn(monthlyPayoutFd, "2024-04-10"))).toBe("50092.47");
    // on a payout date the deposit is back to principal
    expect(fdValueOn(monthlyPayoutFd, "2024-05-01").toFixed()).toBe("50000");
  });
  it("lists twelve monthly payouts of principal × r / 12", () => {
    const sched = fdPayoutSchedule(monthlyPayoutFd);
    expect(sched).toHaveLength(12);
    expect(sched[0]).toMatchObject({ date: "2024-04-01" });
    expect(sched[0]!.amount.toFixed()).toBe("312.5");
    expect(sched[11]!.date).toBe("2025-03-01");
    expect(fdPayoutSchedule(quarterlyFd)).toEqual([]);
  });
  it("next event is the next payout, then maturity", () => {
    expect(nextEventAfter(monthlyPayoutFd, "2024-04-10")).toMatchObject({ date: "2024-05-01", kind: "payout" });
    expect(nextEventAfter(monthlyPayoutFd, "2025-02-15")).toMatchObject({ date: "2025-03-01", kind: "maturity" });
    expect(nextEventAfter(monthlyPayoutFd, "2025-03-01")).toBeNull();
    expect(nextEventAfter(quarterlyFd, "2024-06-01")).toMatchObject({ date: "2026-01-15", kind: "maturity" });
  });
});

describe("bond with semi-annual coupons", () => {
  it("schedules six coupons of face × 8% / 2 per unit", () => {
    const sched = couponSchedule(semiAnnualBond);
    expect(sched.map((c) => c.date)).toEqual(["2024-12-10", "2025-06-10", "2025-12-10", "2026-06-10", "2026-12-10", "2027-06-10"]);
    expect(sched.every((c) => c.amountPerUnit.toFixed() === "40")).toBe(true);
  });
  it("accrues on actual/365 since the last coupon and resets on coupon dates", () => {
    // 90 days after the 10 Dec 2024 coupon: 1000 × 0.08 × 90/365 = 19.73
    expect(r2(bondAccruedOn(semiAnnualBond, "2025-03-10"))).toBe("19.73");
    expect(r2(bondValueOn(semiAnnualBond, "2025-03-10"))).toBe("1019.73");
    expect(bondAccruedOn(semiAnnualBond, "2024-12-10").toFixed()).toBe("0");
    expect(bondAccruedOn(semiAnnualBond, "2024-06-10").toFixed()).toBe("0");
    // 183 days into the first period (10 Jun → 10 Dec minus one day): 1000 × 0.08 × 182/365
    expect(r2(bondAccruedOn(semiAnnualBond, "2024-12-09"))).toBe("39.89");
    expect(bondValueOn(semiAnnualBond, "2027-06-10").toFixed()).toBe("1000");
  });
  it("matures at face plus the final coupon per unit and reports the next coupon", () => {
    expect(maturityValue(semiAnnualBond).toFixed()).toBe("1040");
    expect(nextEventAfter(semiAnnualBond, "2025-01-01")).toMatchObject({ date: "2025-06-10", kind: "coupon" });
    expect(nextEventAfter(semiAnnualBond, "2027-01-01")).toMatchObject({ date: "2027-06-10", kind: "maturity" });
  });
});

describe("terms round trip", () => {
  it("serialises to identifier strings and parses back", () => {
    const ids = serialiseTerms(semiAnnualBond);
    expect(ids).toMatchObject({ kind: "bond", principal: "20000", faceValue: "1000", couponRate: "8", couponFrequency: "half_yearly", startDate: "2024-06-10" });
    const back = parseTerms(ids);
    expect(back).not.toBeNull();
    expect(back!.faceValue!.toFixed()).toBe("1000");
    expect(back!.couponFrequency).toBe("half_yearly");
    expect(back!.kind).toBe("bond");
  });
  it("rejects incomplete or inconsistent terms", () => {
    expect(parseTerms({})).toBeNull();
    expect(parseTerms({ principal: "1000", rate: "7", startDate: "2024-01-01", maturityDate: "2023-01-01" })).toBeNull();
    expect(parseTerms({ principal: "1000", rate: "7", startDate: "2024-13-01", maturityDate: "2025-01-01" })).toBeNull();
    expect(parseTerms({ principal: "1000", startDate: "2024-01-01", maturityDate: "2025-01-01" })).toBeNull();
  });
  it("defaults compounding/payout and keeps unrelated identifiers", () => {
    const t = parseTerms({ principal: "1000", rate: "7", startDate: "2024-01-01", maturityDate: "2025-01-01" })!;
    expect(t).toMatchObject({ compounding: "quarterly", payout: "cumulative", kind: "fd" });
    const merged = withTerms({ yahoo: "X", principal: "1" }, t);
    expect(merged.yahoo).toBe("X");
    expect(merged.principal).toBe("1000");
  });
  it("termsOf reads an instrument row by kind", () => {
    const ids = serialiseTerms(quarterlyFd);
    expect(termsOf({ kind: "fd", identifiers: ids })!.rate.toFixed()).toBe("8");
    expect(termsOf({ kind: "equity", identifiers: ids })).toBeNull();
    expect(termsOf({ kind: "sdi", identifiers: serialiseTerms(semiAnnualBond) })!.kind).toBe("bond");
  });
});

describe("accrualPriceSeries", () => {
  it("emits one paisa-rounded row per day within the term, with source accrual", () => {
    const inst = { id: "fd1", kind: "fd" as const, currency: "INR", identifiers: serialiseTerms(quarterlyFd) };
    const rows = accrualPriceSeries(inst, "2024-01-01", "2024-01-20");
    expect(rows.map((r) => r.date)).toEqual(["2024-01-15", "2024-01-16", "2024-01-17", "2024-01-18", "2024-01-19", "2024-01-20"]);
    expect(rows[0]!.price.toFixed()).toBe("100000");
    // one day: 100000 × 0.08 / 365 = 21.92
    expect(rows[1]!.price.toFixed()).toBe("100021.92");
    expect(rows.every((r) => r.source === "accrual" && r.currency === "INR" && r.instrumentId === "fd1")).toBe(true);
  });
  it("clamps to maturity and is empty for non fixed-income instruments", () => {
    const inst = { id: "fd1", kind: "fd" as const, currency: "INR", identifiers: serialiseTerms(quarterlyFd) };
    const rows = accrualPriceSeries(inst, "2026-01-10", "2026-03-01");
    expect(rows[rows.length - 1]!.date).toBe("2026-01-15");
    expect(accrualPriceSeries({ id: "x", kind: "equity", currency: "INR", identifiers: {} }, "2024-01-01", "2024-02-01")).toEqual([]);
  });
  it("bond series is per unit", () => {
    const inst = { id: "b1", kind: "bond" as const, currency: "INR", identifiers: serialiseTerms(semiAnnualBond) };
    const [row] = accrualPriceSeries(inst, "2025-03-10", "2025-03-10");
    expect(row!.price.toFixed()).toBe("1019.73");
  });
});
