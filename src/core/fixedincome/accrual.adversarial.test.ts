// Adversarial probes for the fixed-income accrual engine.
// Each test began as a defect that was found and fixed, and keeps it from coming back.

import { describe, it, expect } from "vitest";
import { D } from "@/core/model/decimal";
import { bondAccruedOn, bondValueOn, couponSchedule, fdPayoutSchedule, maturityValue, nextEventAfter } from "./accrual";
import type { FixedIncomeTerms } from "./terms";

const bond: FixedIncomeTerms = {
  kind: "bond",
  principal: D(100000),
  rate: D(10),
  couponRate: D(10),
  couponFrequency: "yearly",
  faceValue: D(1000),
  startDate: "2024-01-01",
  maturityDate: "2026-01-01",
  compounding: "quarterly",
  payout: "cumulative",
};

const payoutFd: FixedIncomeTerms = {
  kind: "fd",
  principal: D(100000),
  rate: D(8),
  startDate: "2024-01-01",
  maturityDate: "2025-01-01",
  compounding: "quarterly",
  payout: "quarterly",
};

describe("nextEventAfter / maturityValue drop the cash that is paid on the maturity date itself", () => {
  it("bond: the final coupon (due on the maturity date) is missing from the maturity event", () => {
    const sched = couponSchedule(bond);
    expect(sched.map((c) => c.date)).toEqual(["2025-01-01", "2026-01-01"]); // a coupon IS due on maturity (holds)
    const next = nextEventAfter(bond, "2025-06-01")!;
    expect(next.date).toBe("2026-01-01");
    // cash per unit that day = face 1000 + final coupon 100; reported 1000
    expect(next.amountPerUnit.toFixed()).toBe("1100");
  });

  it("payout FD: the last interest payout (due on the maturity date) is missing from the maturity event and maturity value", () => {
    const sched = fdPayoutSchedule(payoutFd);
    expect(sched.map((p) => p.date)).toEqual(["2024-04-01", "2024-07-01", "2024-10-01", "2025-01-01"]); // holds
    const next = nextEventAfter(payoutFd, "2024-11-01")!;
    expect(next.date).toBe("2025-01-01");
    // principal 100000 back plus the final quarterly payout 2000; reported 100000
    expect(next.amountPerUnit.toFixed()).toBe("102000");
    expect(maturityValue(payoutFd).toFixed()).toBe("102000");
  });
});

describe("bond whose maturity is not on a coupon date: the stub coupon is never scheduled and vanishes at maturity", () => {
  const stub: FixedIncomeTerms = { ...bond, startDate: "2024-01-15", maturityDate: "2025-03-15" };
  it("the coupon accrued the day before maturity is paid at maturity (in the schedule or in the value), not dropped", () => {
    const sched = couponSchedule(stub);
    const accruedDayBefore = bondAccruedOn(stub, "2025-03-14");
    expect(accruedDayBefore.gt(0)).toBe(true); // ~58 days of coupon accrued since 2025-01-15 (holds)
    const stubOnMaturity = sched.find((c) => c.date === "2025-03-15");
    const valueAtMaturity = bondValueOn(stub, "2025-03-15");
    const paidSomewhere = stubOnMaturity !== undefined || valueAtMaturity.gt(stub.faceValue!);
    expect(paidSomewhere).toBe(true); // schedule ends 2025-01-15 and value drops to face on 2025-03-15
  });
});
