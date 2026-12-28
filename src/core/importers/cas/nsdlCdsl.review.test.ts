// Review: the depository CAS when a heading prints its date another way. Synthetic lines only.
import { describe, expect, it } from "vitest";
import type { TextLine } from "../bespoke/helpers";
import { parseDepositoryCas } from "./nsdlCdsl";

const line = (y: number, items: [string, number][]): TextLine => ({
  page: 1,
  y,
  text: items.map(([s]) => s).join(" "),
  items: items.map(([str, x]) => ({ str, x, y, width: str.length * 4, fontSize: 8 })),
});

describe("holdings table whose 'as on' date is not dd-mm-yyyy / dd-MMM-yyyy", () => {
  it("is read, or the statement says it was not; never dropped silently while the next table is kept", () => {
    const lines = [
      line(100, [["HOLDING STATEMENT AS ON 30 Jun 2022", 30]]),
      line(120, [["ISIN", 30], ["Security", 120], ["Current", 300], ["Value", 450]]),
      line(140, [["INE000A01010", 30], ["SAMPLE CO LTD#EQUITY SHARES", 120], ["10", 300], ["1,000.00", 450]]),
      line(200, [["MUTUAL FUND UNITS HELD AS ON 30-06-2022", 30]]),
      line(220, [["Scheme Name", 30], ["ISIN", 200], ["Folio", 260], ["Closing", 330], ["NAV", 400], ["Valuation", 470]]),
      line(240, [["SAMPLE FUND DIRECT GROWTH", 30], ["INF000A01010", 200], ["12345", 260], ["10.000", 330], ["100.0000", 400], ["1,000.00", 470]]),
    ];
    const r = parseDepositoryCas(lines, { accountCurrency: "INR" });
    expect(r.checkpoints.map((c) => c.instrumentRef?.isin)).toContain("INF000A01010"); // the folio table is read
    const equityRead = r.checkpoints.some((c) => c.instrumentRef?.isin === "INE000A01010");
    const equityWarned = r.warnings.some((w) => /INE000A01010|date/i.test(w));
    expect(equityRead || equityWarned).toBe(true);
  });

  it("a demat whose share table is unread is not declared complete from its bonds table alone (that would zero the shares)", () => {
    const lines = [
      line(20, [["Your Demat Account and Mutual Fund Folios", 30]]),
      line(30, [["Account Type", 30], ["Account Details", 150]]),
      line(40, [["CDSL Demat Account", 30], ["SAMPLE BROKING LIMITED", 150]]),
      line(50, [["DP Id: 12000000 Client Id: 00000001", 150]]),
      line(60, [["Grand Total", 30]]),
      line(80, [["DEMAT ACCOUNTS HELD WITH CDSL", 30]]),
      // a heading whose date cannot be read at all ("30 Jun 2022" now is: the share table would be read)
      line(100, [["HOLDING STATEMENT AS ON", 30]]),
      line(120, [["ISIN", 30], ["Security", 120], ["Current", 300], ["Value", 450]]),
      line(140, [["INE000A01010", 30], ["SAMPLE CO LTD#EQUITY SHARES", 120], ["10", 300], ["1,000.00", 450]]),
      line(200, [["HOLDING STATEMENT OF BONDS AS ON 30-06-2022", 30]]),
      line(220, [["ISIN", 30], ["Bond Name", 120], ["Quantity", 300], ["Value", 450]]),
      line(240, [["INE000B07010", 30], ["SAMPLE NBFC NCD", 120], ["5", 300], ["5,000.00", 450]]),
    ];
    const r = parseDepositoryCas(lines, { accountCurrency: "INR", account: { institution: "Sample", name: "Demat", type: "broker" } });
    expect(r.checkpoints.map((c) => c.instrumentRef?.isin)).toEqual(["INE000B07010"]);
    // the share table was skipped, so this is not every holding of the account that day
    expect(r.checkpoints.some((c) => c.instrumentRef?.isin === "INE000A01010") || r.completeHoldings === undefined).toBe(true);
  });
});
