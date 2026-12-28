import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { maturityValue } from "@/core/fixedincome/accrual";
import { parseTerms } from "@/core/fixedincome/terms";
import { loadGrid } from "../loadGrid";
import { balanceContinuity } from "../toTransactions";
import { axisRelationship, depositTerms, parseDepositSummary, statementPeriod } from "./relationship";

const axisPdf = new Uint8Array(readFileSync(join(process.cwd(), "fixtures", "axis", "axis_relationship_like.pdf")));
const hdfcPdf = new Uint8Array(readFileSync(join(process.cwd(), "fixtures", "hdfc", "hdfc_savings_like.pdf")));
const axisCsv = new Uint8Array(readFileSync(join(process.cwd(), "fixtures", "presets", "axis_savings.csv")));
const hdfcCsv = new Uint8Array(readFileSync(join(process.cwd(), "fixtures", "presets", "hdfc_savings.csv")));
const expected = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "axis", "axis_relationship_like.expected.json"), "utf8")) as { rows: { balance: string }[] };

describe("axis relationship parser", () => {
  it("claims Axis relationship PDFs and Axis XLS exports, nothing else", async () => {
    expect(await axisRelationship.detect({ filename: "2022-10.pdf", bytes: axisPdf })).toBeGreaterThanOrEqual(0.9);
    expect(await axisRelationship.detect({ filename: "x.pdf", bytes: hdfcPdf })).toBe(0);
    const axisGrid = (await loadGrid(axisCsv, "axis.csv")).grid;
    const hdfcGrid = (await loadGrid(hdfcCsv, "hdfc.csv")).grid;
    expect(await axisRelationship.detect({ filename: "axis.csv", bytes: axisCsv, grid: axisGrid })).toBeGreaterThanOrEqual(0.9);
    expect(await axisRelationship.detect({ filename: "hdfc.csv", bytes: hdfcCsv, grid: hdfcGrid })).toBe(0);
  });

  it("INR account: the savings rows, plus every deposit's terms and month-end value", async () => {
    const r = await axisRelationship.parse({ filename: "2022-10.pdf", bytes: axisPdf }, { accountCurrency: "INR" });
    expect(r.rows).toHaveLength(expected.rows.length);
    expect(balanceContinuity(r.rows).breaks).toEqual([]);
    expect(r.rows[r.rows.length - 1]!.balance?.toFixed(2)).toBe(expected.rows[expected.rows.length - 1]!.balance);
    expect(r.warnings).toEqual([]);
    expect(r.instrumentsSeen.map((s) => s.symbol).sort()).toEqual(["FD-90003", "RD-90004"]);
    const fd = r.instrumentsSeen.find((s) => s.symbol === "FD-90003")!;
    const fdTerms = parseTerms(fd.terms!)!;
    expect(fdTerms).toMatchObject({ kind: "fd", startDate: "2020-08-19", maturityDate: "2025-08-19", compounding: "quarterly", payout: "cumulative", unit: "deposit", reference: "9XXXXXXXXX0003" });
    expect(fdTerms.principal.toFixed()).toBe("80000");
    expect(fdTerms.rate.toFixed()).toBe("6.75");
    // the printed maturity value and term are kept, with the convention that reproduces the value
    expect(fdTerms).toMatchObject({ convention: "periodic", rounding: "nearest", termMonths: 60 });
    expect(fdTerms.maturityAmount?.toFixed()).toBe("111800");
    expect(maturityValue(fdTerms).toFixed()).toBe("111800");
    const rd = parseTerms(r.instrumentsSeen.find((s) => s.symbol === "RD-90004")!.terms!, "rd")!;
    expect(rd).toMatchObject({ kind: "rd", startDate: "2022-06-08", maturityDate: "2025-06-08", months: 36, unit: "rupee" });
    expect(rd.instalment?.toFixed()).toBe("4000");
    expect(rd.principal.toFixed()).toBe("144000");
    expect(rd.rate.toFixed()).toBe("6.1");
    expect(rd).toMatchObject({ convention: "periodic", rounding: "nearest", termMonths: 36 });
    expect(rd.maturityAmount?.toFixed()).toBe("158304");
    expect(maturityValue(rd).toFixed()).toBe("158304");
    expect(r.checkpoints.map((c) => [c.date, c.kind, c.instrumentRef?.symbol, c.value?.toFixed()])).toEqual([
      ["2022-10-31", "holding", "FD-90003", "92694"],
      ["2022-10-31", "holding", "RD-90004", "20281"],
    ]);
  });

  it("SGD account: the Forex card table in the card's currency, nothing from the deposits", async () => {
    const r = await axisRelationship.parse({ filename: "2022-10.pdf", bytes: axisPdf }, { accountCurrency: "SGD" });
    expect(r.warnings).toEqual([]);
    expect(r.rows.map((x) => [x.tradeDate, x.type, x.amount.toFixed(), x.balance?.toFixed(), x.currency])).toEqual([
      ["2022-10-05", "WITHDRAWAL", "45.25", "494.75", "SGD"],
      ["2022-10-14", "WITHDRAWAL", "20", "474.75", "SGD"],
      ["2022-10-25", "FEE", "12.6", "462.15", "SGD"],
    ]);
    expect(r.rows[0]!.narration).toBe("1-Purchase");
    expect(r.instrumentsSeen).toEqual([]);
    // the card's month-end balance from its summary block
    expect(r.checkpoints.map((c) => [c.date, c.kind, c.value?.toFixed(), c.currency])).toEqual([["2022-10-31", "balance", "462.15", "SGD"]]);
  });

  it("another currency: no rows, and says which currency the card is in", async () => {
    const r = await axisRelationship.parse({ filename: "2022-10.pdf", bytes: axisPdf }, { accountCurrency: "USD" });
    expect(r.rows).toEqual([]);
    expect(r.warnings).toEqual(["The Forex card in this statement is in SGD, not USD"]);
  });

  it("XLS export: the preset's rows", async () => {
    const grid = (await loadGrid(axisCsv, "axis.csv")).grid;
    const r = await axisRelationship.parse({ filename: "axis.csv", bytes: axisCsv, grid }, { accountCurrency: "INR" });
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.warnings).toEqual([]);
  });

  it("reads the period and a deposit row from text lines", () => {
    expect(statementPeriod(["Relationship Statement for the period from: 01-04-2023 to 30-04-2023"])).toEqual({ from: "2023-04-01", to: "2023-04-30" });
    const [d] = parseDepositSummary(["9XXXXXXXXX0003 TDGRI 6.75 INR 80,000.00 1,11,800.00 92,627.00 60/0 17-09-2023", "not a deposit line"]);
    expect(d).toMatchObject({ typeCode: "TDGRI", months: 60, days: 0, startDate: "2018-09-17", endDate: "2023-09-17" });
    expect(depositTerms(d!).payout).toBe("cumulative");
    const [paid] = parseDepositSummary(["9XXXXXXXXX0009 TDGRI 6.75 INR 80,000.00 80,000.00 80,000.00 12/15 05-12-2024"]);
    expect(paid!.startDate).toBe("2023-11-20");
    expect(depositTerms(paid!).payout).toBe("quarterly");
    // a payout deposit's printed maturity value is its principal: nothing to fit a convention to
    expect(depositTerms(paid!)).toMatchObject({ termMonths: 12, termDays: 15 });
    expect(depositTerms(paid!).maturityAmount).toBeUndefined();
  });
});
