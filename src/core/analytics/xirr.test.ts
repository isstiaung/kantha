import { describe, it, expect } from "vitest";
import { D } from "@/core/model/decimal";
import { collapseByDate, xirr, type CashFlow } from "./xirr";

const cf = (rows: [string, number][]): CashFlow[] => rows.map(([date, amount]) => ({ date, amount: D(amount) }));

function rateOf(flows: CashFlow[]): number {
  const r = xirr(flows);
  if (r.rate === null) throw new Error(r.reason);
  return r.rate.toNumber();
}

// Reference rates were produced independently by bisecting NPV(r) = sum a_i (1+r)^(-days_i/365) to 1e-12
// (Excel/Sheets XIRR definition); the first table is the worked example from Excel's XIRR documentation,
// which that documentation quotes as 0.373362535.
describe("xirr against spreadsheet values", () => {
  it("Excel documentation example", () => {
    const flows = cf([
      ["2008-01-01", -10000],
      ["2008-03-01", 2750],
      ["2008-10-30", 4250],
      ["2009-02-15", 3250],
      ["2009-04-01", 2750],
    ]);
    expect(rateOf(flows)).toBeCloseTo(0.373362535, 6);
  });

  it("one year, 10%", () => {
    expect(rateOf(cf([["2023-01-01", -100000], ["2024-01-01", 110000]]))).toBeCloseTo(0.1, 9);
  });

  it("ACT/365 ignores leap days: 2024-01-01 to 2024-12-31 is exactly one year", () => {
    expect(rateOf(cf([["2024-01-01", -100000], ["2024-12-31", 112000]]))).toBeCloseTo(0.12, 9);
  });

  it("negative return with two contributions", () => {
    const flows = cf([
      ["2022-06-15", -50000],
      ["2022-11-20", -25000],
      ["2024-03-31", 60000],
    ]);
    expect(rateOf(flows)).toBeCloseTo(-0.12667959408547985, 6);
  });

  it("monthly SIP then redemption", () => {
    const rows: [string, number][] = [];
    for (let m = 1; m <= 12; m++) rows.push([`2023-${String(m).padStart(2, "0")}-05`, -10000]);
    rows.push(["2024-01-05", 135000]);
    expect(rateOf(cf(rows))).toBeCloseTo(0.2375378403520242, 6);
  });

  it("irregular dates with interim withdrawals", () => {
    const flows = cf([
      ["2021-03-17", -250000],
      ["2021-09-02", -80000],
      ["2022-01-28", 15000],
      ["2022-07-11", -120000],
      ["2023-02-03", 40000],
      ["2024-10-25", 520000],
    ]);
    expect(rateOf(flows)).toBeCloseTo(0.08565979666091839, 6);
  });

  it("heavy loss (-86%/yr) is bracketed below -50%", () => {
    const flows = cf([
      ["2020-01-01", -100000],
      ["2020-07-01", -100000],
      ["2021-01-01", 50000],
    ]);
    expect(rateOf(flows)).toBeCloseTo(-0.8644371561512938, 6);
  });

  it("is independent of input order and collapses same-day flows", () => {
    const a = cf([["2024-01-01", -60000], ["2024-01-01", -40000], ["2025-01-01", 110000]]);
    const b = cf([["2025-01-01", 110000], ["2024-01-01", -100000]]);
    expect(rateOf(a)).toBeCloseTo(rateOf(b), 12);
    expect(collapseByDate(a)).toHaveLength(2);
    expect(collapseByDate(a)[0]!.amount.toFixed()).toBe("-100000");
  });

  it("reports why it cannot produce a rate", () => {
    expect(xirr([])).toEqual({ rate: null, reason: expect.stringMatching(/no money was put in or taken out/) });
    expect(xirr(cf([["2024-01-01", -100]]))).toMatchObject({ rate: null, reason: expect.stringMatching(/all the money is on one day/) });
    expect(xirr(cf([["2024-01-01", -100], ["2024-06-01", -100]]))).toMatchObject({ rate: null, reason: expect.stringMatching(/money only went in, or only came out/) });
    // flows on one date cancel out → nothing left to date
    expect(xirr(cf([["2024-01-01", -100], ["2024-01-01", 100]]))).toMatchObject({ rate: null });
    expect(xirr(cf([["2024-01-01", 0], ["2024-02-01", 0]]))).toMatchObject({ rate: null });
  });

  it("converges from a poor guess", () => {
    const flows = cf([["2023-01-01", -100000], ["2024-01-01", 110000]]);
    expect(xirr(flows, { guess: 50 })).toMatchObject({ rate: expect.anything() });
    const r = xirr(flows, { guess: -0.95 });
    expect(r.rate!.toNumber()).toBeCloseTo(0.1, 8);
  });
});
