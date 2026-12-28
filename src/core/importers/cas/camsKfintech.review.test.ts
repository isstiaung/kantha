// Review of the registrar's statement in its current layout: inputs the reader gets wrong. Synthetic lines only.
import { describe, expect, it } from "vitest";
import type { CanonicalRow } from "../types";
import type { ParseResult } from "../bespoke/types";
import { parseLines } from "./camsKfintech";

const mk = (text: string, i: number) => ({ page: 1, y: i * 10, text, items: [] });
function read(body: string[]): ParseResult {
  const lines = ["Consolidated Account Statement", "01-Jan-2009 To 31-Aug-2024", ...body].map(mk);
  const result = { rows: [] as CanonicalRow[], warnings: [] as string[], checkpoints: [], instrumentsSeen: [] } as unknown as ParseResult;
  parseLines(lines, "INR", result);
  return result;
}
const CLOSE = (units: string) => `Closing Unit Balance: ${units} NAV on 30-Aug-2024: INR 100.0000 Total Cost Value: 0.00 Market Value on 30-Aug-2024: INR 0.00`;

describe("review: the V3 heading of a scheme held in demat, run over at another place than the ISIN's last characters", () => {
  // The fixture's longest heading runs over inside the ISIN. A name some twenty characters longer ("… (formerly known as …)")
  // runs over earlier: before "(Demat)", or inside "ISIN:". Either way the scheme is the demat account's and must be left out.
  const block = (head: string[]) => ["Folio No: 222 / 0 PAN: XXXXX0000X KYC: OK", ...head, "Opening Unit Balance: 0.000", "19-Nov-2018 Purchase 1,000.00 10.000 100.0000 10.000", CLOSE("10.000")];

  it("run over before (Demat): nothing of the scheme is read", () => {
    const r = read(block(["128ABCDG-Sample Harbour Income Fund - Regular Plan - Monthly IDCW (formerly known as Sample Lighthouse Savings Plan)", "(Demat) - ISIN: INF123A01AA2(Advisor: INZ000012345) Registrar : CAMS"]));
    expect(r.rows).toEqual([]);
    expect(r.checkpoints).toEqual([]);
  });

  it("run over inside 'ISIN:': nothing of the scheme is read", () => {
    const r = read(block(["128ABCDG-Sample Harbour Income Fund - Regular Plan - Monthly IDCW (formerly Sample Lighthouse Savings) (Demat) - ISIN:", "INF123A01AA2(Advisor: INZ000012345) Registrar : CAMS"]));
    expect(r.rows).toEqual([]);
    expect(r.checkpoints).toEqual([]);
  });

  it("a folio scheme whose heading runs over before (Non Demat) keeps its name", () => {
    const r = read(block(["128ABCDG-Sample Harbour Income Fund - Regular Plan - Monthly IDCW (formerly known as Sample Lighthouse Savings Plan)", "(Non Demat) - ISIN: INF123A01AA2(Advisor: ARN-0005) Registrar : CAMS"]));
    expect(r.rows.map((x) => x.type)).toEqual(["BUY"]);
    expect(r.rows[0]!.instrumentRef?.name).toMatch(/^Sample Harbour Income Fund/);
  });
});

describe("review: lines under a payout and under units that cost nothing", () => {
  const HEAD = ["Folio No: 333 / 0 PAN: XXXXX0000X KYC: OK", "DMFTSADD-DEMO INDIA EQUITY FUND - IDCW PLAN (Non Demat) - ISIN: INF789C01D40 - Payout(Advisor: ARN-0005) Registrar : CAMS", "Opening Unit Balance: 0.000"];

  it("tax deducted from a payout is not a charge the folio pays: the payout left for the bank's credit, so nothing of it stays here", () => {
    const r = read([...HEAD, "11-Sep-2012 Purchase 100,000.00 8,000.000 12.5000 8,000.000", "14-Feb-2023 ***IDCW Payout @ Rs.2.00000000 per unit*** 16,000.00", "14-Feb-2023 *** TDS on Above *** 1,600.00", CLOSE("8,000.000")]);
    expect(r.reportedIncome?.map((x) => x.amount.toFixed(2))).toEqual(["16000.00"]);
    // the folio holds no money: a TAX row here takes 1,600.00 out of an account that never had it, and the bank's
    // credit, matched net of 10%, books the same 1,600.00 as its taxes
    expect(r.rows.filter((x) => x.type === "TAX").map((x) => [x.tradeDate, x.amount.toFixed(2)])).toEqual([]);
  });

  it("a reinvested payout pays for all of its purchase, stamp duty included", () => {
    const head = HEAD.map((l) => l.replace(" - Payout", " - Reinvest"));
    const r = read([...head, "11-Sep-2012 Purchase 100,000.00 8,000.000 12.5000 8,000.000", "14-Feb-2023 IDCW Reinvestment @ Rs.2.00000000 per unit 15,999.20 399.980 40.0000 8,399.980", "14-Feb-2023 *** Stamp Duty *** 0.80", CLOSE("8,399.980")]);
    const payout = r.rows.find((x) => x.type === "DIVIDEND")!;
    const bought = r.rows.find((x) => x.type === "BUY" && x.raw.groupId === payout.raw.groupId)!;
    // else the purchase costs 0.80 more than the payout that paid it, and the folio is given the whole 16,000.00 again from outside
    expect(bought.amount.plus(bought.fees).plus(bought.taxes).toFixed(2)).toBe(payout.amount.minus(payout.taxes).toFixed(2));
  });

  it("units created with no amount (a segregated portfolio) are not a purchase of as many rupees", () => {
    const r = read(["Folio No: 444 / 0 PAN: XXXXX0000X KYC: OK", "DTF111-Demo Income Fund-Segregated Portfolio 1 (Non Demat) - ISIN: INF456B01BB9(Advisor: ARN-0005) Registrar : CAMS", "Opening Unit Balance: 0.000", "03-Jul-2019 Creation of units - Segregated Portfolio 500.000 500.000", CLOSE("500.000")]);
    const paid = r.rows.filter((x) => x.type === "BUY" && x.amount.gt(0)).map((x) => [x.amount.toFixed(3), x.quantity?.toFixed(3)]);
    expect(paid).toEqual([]);
  });
});
