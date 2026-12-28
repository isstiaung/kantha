// Stable Bonds investment report and the Wint Wealth investment summary: synthetic fixtures laid out as the real exports.
import { describe, expect, it } from "vitest";
import { fixtureBytes } from "../bespoke/testing";
import { fixedIncomeHoldings, stableBondsReport } from "./index";

const stable = { filename: "stable_bonds_like.xlsx", bytes: fixtureBytes("fixedincome", "stable_bonds_like.xlsx") };
const wint = { filename: "wint_like.xlsx", bytes: fixtureBytes("fixedincome", "wint_like.xlsx") };

describe("Stable Bonds investment report", () => {
  it("is recognised as itself, not as a generic holdings table", async () => {
    expect(await stableBondsReport.detect(stable)).toBe(0.95);
    expect(await stableBondsReport.detect(wint)).toBe(0);
  });

  it("books each buy as the bond arriving in kind at its clean value, dated as written ('19 Nov 2025'), and names the demat", async () => {
    const r = await stableBondsReport.parse(stable, { accountCurrency: "INR" });
    expect(r.rows.map((x) => [x.tradeDate, x.type, x.instrumentRef?.isin, x.quantity?.toFixed(), x.amount.toFixed(), x.price?.toFixed()])).toEqual([
      ["2025-11-19", "DEPOSIT", "INE000S07011", "1", "97640.5", "97640.5"],
      ["2025-07-23", "DEPOSIT", "INE000T07012", "14", "138198.76", "9871.34"],
      // a sale: units out at the price paid, for its total value (its proceeds leave for the bank as the WITHDRAWAL companion)
      ["2026-01-20", "SELL", "INE000T07012", "3", "30150", "10050"],
    ]);
    expect(r.rows[2]!.raw).toMatchObject({ transactionType: "Sell", faceValue: "10000" });
    expect(r.warnings.join("\n")).not.toMatch(/sell row/);
    expect(r.rows[0]!.raw).toMatchObject({ accruedAtBuy: "318.65", invested: "97959.15" });
    expect(r.accountIdentifiers).toEqual({ demat: "1200000000000001" });
    expect(r.period).toEqual({ from: "2025-04-01", to: "2026-03-31" });
    // coupons are the demat broker's to report; repayments come from the bank credits
    expect(r.warnings.join("\n")).toMatch(/2 coupon payouts left to the broker/);
    expect(r.warnings.join("\n")).toMatch(/Principal repaid in the payouts \(₹40,000\) is booked from the bank credits/);
    expect(r.reportedIncome ?? []).toEqual([]);
  });
});

describe("Stable Bonds investment report as the PDF it has been since late 2026", () => {
  const pdf = { filename: "stable_bonds_like.pdf", bytes: fixtureBytes("fixedincome", "stable_bonds_like.pdf") };

  it("is recognised, and another PDF is not", async () => {
    expect(await stableBondsReport.detect(pdf)).toBe(0.95);
    expect(await stableBondsReport.detect({ filename: "cas.pdf", bytes: fixtureBytes("cas", "cdsl_cas_like.pdf") })).toBe(0);
  });

  it("reads the same report to the same rows as the sheet: names joined across their wrapped lines, figures without their commas", async () => {
    const [fromPdf, fromSheet] = await Promise.all([stableBondsReport.parse(pdf, { accountCurrency: "INR" }), stableBondsReport.parse(stable, { accountCurrency: "INR" })]);
    const shape = (r: typeof fromPdf) => r.rows.map((x) => [x.tradeDate, x.type, x.instrumentRef?.isin, x.instrumentRef?.name, x.quantity?.toFixed(), x.amount.toFixed(), x.price?.toFixed(), x.narration, x.raw]);
    expect(shape(fromPdf)).toEqual(shape(fromSheet));
    expect(fromPdf.rows.map((x) => x.narration)).toEqual([
      "Bought on Stable Bonds: 1 × Sample Lending Private Limited at 97640.5",
      "Bought on Stable Bonds: 14 × Sample Finserv Limited at 9871.34",
      "Sold on Stable Bonds: 3 × Sample Finserv Limited at 10050",
    ]);
    expect(fromPdf.accountIdentifiers).toEqual({ demat: "1200000000000001" });
    expect(fromPdf.period).toEqual({ from: "2025-04-01", to: "2026-03-31" });
    expect(fromPdf.warnings).toEqual(fromSheet.warnings);
  });
});

describe("Wint Wealth investment summary (one table per year)", () => {
  it("reads every year's rows, dated by 'Date of Investment', with the yield as rate, and skips totals, repeated headers and footnotes", async () => {
    const r = await fixedIncomeHoldings.parse(wint, { accountCurrency: "INR" });
    expect(r.rows.map((x) => [x.tradeDate, x.instrumentRef?.isin, x.quantity?.toFixed(), x.amount.toFixed()])).toEqual([
      ["2025-02-24", "INE000U07013", "4", "40212.36"],
      ["2025-03-03", "INE000V07014", "9", "91367.54"],
      ["2026-08-17", "INE000W07015", "3", "311482.7"],
    ]);
    expect(r.instrumentsSeen.every((i) => i.kind === "bond")).toBe(true);
    expect(r.rows[0]!.narration).toMatch(/@ 10\.8% to 2026-09-11/);
    expect(r.warnings.filter((w) => /skipped|no rate/.test(w))).toEqual([]);
    // the face value column is the whole holding's (4 units, 40000): 10000 a unit; the principal repayment schedule is kept
    expect(r.instrumentsSeen.map((i) => [i.terms?.faceValue, i.terms?.couponFrequency, i.terms?.principalFrequency])).toEqual([
      ["10000", "monthly", "at_maturity"],
      ["10000", "quarterly", "quarterly"],
      ["100000", "at_maturity", "at_maturity"],
    ]);
  });
});
