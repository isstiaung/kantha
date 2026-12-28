import { describe, it, expect } from "vitest";
import { D } from "@/core/model/decimal";
import type { Goal, GoalLink } from "@/core/db/schema";
import { buildPositions } from "@/core/engine/positions";
import { buildValuationContext, valuePositions, type EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkInstrument, mkPrice } from "@/core/engine/testutil";
import { claimedPct, goalProgress, linkValue, monthlyContribution, monthsBetween, yearsToReach } from "./goals";

const zerodha = mkAccount({ id: "zerodha", type: "broker" });
const hdfc = mkAccount({ id: "hdfc", type: "bank" });
const INFY = mkInstrument({ id: "INFY" });
const input: EngineInput = {
  accounts: [zerodha, hdfc],
  instruments: [INFY],
  transactions: [deposit("hdfc", "2024-01-01", 300000), deposit("zerodha", "2024-01-01", 200000), buy("zerodha", "INFY", "2024-01-02", 100, 1000)],
  prices: [mkPrice("INFY", "2024-01-02", 1200)],
  fxRates: [],
  valuations: [],
};
const asOf = "2024-01-05";
const valued = valuePositions(buildPositions(input.transactions, asOf), asOf, buildValuationContext(input));

const goal: Goal = { id: "g1", name: "House", targetAmount: D(1000000), targetDate: "2029-01-05", expectedReturnPct: D(10), createdAt: "" };
const link = (o: Partial<GoalLink>): GoalLink => ({ id: "l", goalId: "g1", accountId: null, instrumentId: null, allocationPct: D(100), ...o });

describe("linkValue", () => {
  it("account, instrument, and instrument-in-account", () => {
    expect(linkValue(link({ accountId: "zerodha" }), valued).grossInr.toFixed()).toBe("220000"); // 120k INFY + 100k cash
    expect(linkValue(link({ instrumentId: "INFY" }), valued).grossInr.toFixed()).toBe("120000");
    expect(linkValue(link({ accountId: "hdfc", instrumentId: "INFY" }), valued).grossInr.toFixed()).toBe("0");
    expect(linkValue(link({}), valued).grossInr.toFixed()).toBe("0");
  });
});

describe("solvers", () => {
  it("monthly contribution: zero growth is linear; growth lowers the payment; covered goals need nothing", () => {
    expect(monthlyContribution(0, 120000, 12, 0)).toBeCloseTo(10000, 9);
    expect(monthlyContribution(0, 120000, 12, 0.12)).toBeLessThan(10000);
    expect(monthlyContribution(200000, 100000, 12, 0.1)).toBe(0);
    expect(Number.isNaN(monthlyContribution(0, 100, 0, 0.1))).toBe(true);
    // round trip: paying the computed PMT lands exactly on target
    const pmt = monthlyContribution(50000, 300000, 36, 0.08);
    const m = Math.pow(1.08, 1 / 12) - 1;
    let v = 50000;
    for (let i = 0; i < 36; i++) v = v * (1 + m) + pmt;
    expect(v).toBeCloseTo(300000, 6);
  });

  it("years to reach", () => {
    expect(yearsToReach(100, 200, 0.1)).toBeCloseTo(Math.log(2) / Math.log(1.1), 12);
    expect(yearsToReach(200, 100, 0.1)).toBe(0);
    expect(yearsToReach(0, 100, 0.1)).toBeNull();
    expect(yearsToReach(50, 100, 0)).toBeNull();
    expect(monthsBetween("2024-01-05", "2029-01-05")).toBe(60);
    expect(monthsBetween("2024-01-05", "2023-01-05")).toBe(0);
  });
});

describe("goalProgress", () => {
  it("funded %, projection, shortfall, projected date and monthly top-up", () => {
    const p = goalProgress(goal, [link({ accountId: "zerodha", allocationPct: D(50) }), link({ id: "l2", instrumentId: "INFY", allocationPct: D(25) })], valued, asOf);
    expect(p.linkedValueInr.toFixed()).toBe("140000"); // 110k + 30k
    expect(p.fundedPct.toFixed()).toBe("14");
    expect(p.shortfallInr.toFixed()).toBe("860000");
    expect(p.monthsLeft).toBe(60);
    const years = (Date.parse("2029-01-05") - Date.parse(asOf)) / 86_400_000 / 365;
    expect(p.projectedAtTargetInr.toNumber()).toBeCloseTo(140000 * Math.pow(1.1, years), 3);
    expect(p.projectedShortfallInr.gt(0)).toBe(true);
    expect(p.projectedDate! > "2040-01-01").toBe(true); // doubling takes ~7.3y; ×7 takes ~20y
    expect(p.monthlyContributionInr!.toNumber()).toBeCloseTo(monthlyContribution(140000, 1000000, 60, 0.1), 6);
  });

  it("growth override, fully funded goal, and a goal whose date has passed", () => {
    const p = goalProgress(goal, [link({ accountId: "zerodha" })], valued, asOf, { growthPct: D(0) });
    expect(p.growthPct.toFixed()).toBe("0");
    expect(p.projectedAtTargetInr.toFixed()).toBe("220000");
    expect(p.projectedDate).toBeNull();
    const small = goalProgress({ ...goal, targetAmount: D(100000) }, [link({ accountId: "zerodha" })], valued, asOf);
    expect(small.fundedPct.toFixed()).toBe("220");
    expect(small.projectedDate).toBe(asOf);
    expect(small.monthlyContributionInr!.toFixed()).toBe("0");
    const past = goalProgress({ ...goal, targetDate: "2020-01-01" }, [link({ accountId: "zerodha" })], valued, asOf);
    expect(past.monthlyContributionInr).toBeNull();
    expect(past.monthsLeft).toBe(0);
  });

  it("links of other goals are ignored", () => {
    const p = goalProgress(goal, [link({ goalId: "other", accountId: "zerodha" })], valued, asOf);
    expect(p.linkedValueInr.isZero()).toBe(true);
    expect(p.fundedPct.isZero()).toBe(true);
  });
});

describe("the same money in more than one goal", () => {
  const whole = link({ id: "a", accountId: "zerodha" });
  it("adds up every goal's share of the same thing", () => {
    const other = link({ id: "b", goalId: "g2", accountId: "zerodha", allocationPct: D(60) });
    expect(claimedPct(whole, [whole, other], valued).toFixed()).toBe("160");
    expect(goalProgress(goal, [whole, other], valued, asOf).links[0]!.claimedPct.toFixed()).toBe("160");
  });
  it("sees a holding claimed by itself and by the account it is in", () => {
    const infy = link({ id: "b", goalId: "g2", instrumentId: "INFY", allocationPct: D(50) });
    expect(claimedPct(whole, [whole, infy], valued).toFixed()).toBe("150");
    expect(claimedPct(infy, [whole, infy], valued).toFixed()).toBe("150");
  });
  it("shares that add up to the whole, and other accounts, are fine", () => {
    const half = link({ id: "a", accountId: "zerodha", allocationPct: D(50) });
    expect(claimedPct(half, [half, link({ id: "b", goalId: "g2", accountId: "zerodha", allocationPct: D(50) }), link({ id: "c", goalId: "g2", accountId: "hdfc" })], valued).toFixed()).toBe("100");
  });
});
