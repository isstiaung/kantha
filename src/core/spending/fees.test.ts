import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { feeKindOf, feeKinds, type FeeLine } from "./fees";

let seq = 0;
const line = (narration: string, amount: string, o: Partial<FeeLine> = {}): FeeLine => ({ id: `f${++seq}`, accountId: "card", date: "2025-05-20", amount: D(amount), credit: false, narration, ...o });
const kinds = (lines: FeeLine[]) => {
  const k = feeKinds(lines);
  return lines.map((l) => k.get(l.id));
};

describe("what kind of charge a fee line is, by its own words", () => {
  it("reads the words every bank and card prints", () => {
    const cases: [string, ReturnType<typeof feeKindOf>][] = [
      ["ANNUAL FEE", "membership"],
      ["MEMBERSHIP FEE", "membership"],
      ["FIRST YEAR MEMBERSHIP FEE (Ref# 000000000001)", "membership"],
      ["RENEWAL MEMBERSHIP FEE", "membership"],
      ["JOINING FEE", "membership"],
      ["DEBIT CARD ANNUAL CHARGES", "membership"],
      ["DEBITCARD ANNUAL CHRGS-NOV-25", "membership"],
      ["DEMAT AMC CHARGES", "membership"],
      ["FOREX MARKUP", "forex"],
      ["CONSOLIDATED FCY MARKUP FEE (Ref# AB000000000001)", "forex"],
      ["FOREIGN CURRENCY TRANSACTION FEE", "forex"],
      ["DCC MARKUP", "forex"],
      ["1% ON ALL DCC TRANSACTION", "forex"],
      ["ISSUER MARKUP ASSESSMENT", "forex"],
      ["000000000001-CROSS BORDER CONVERSION FEE", "forex"],
      ["FINANCE CHARGES", "interest"],
      ["INTEREST CHARGED", "interest"],
      ["MER EMI ,INT NBR:01,000000000001", "interest"],
      ["LATE PAYMENT FEE", "interest"],
      ["DELAYED PAYMENT CHARGES", "interest"],
      ["OVERLIMIT FEE", "interest"],
      ["PENAL CHARGES", "interest"],
      ["SC SB MIN BAL", "interest"],
      ["CHARGES FOR NON-MAINTENANCE OF BALANCE", "interest"],
      ["SMS ALERT CHARGES", "other"],
      ["ATM. FEE", "other"],
      ["CASH ADVANCE FEE", "other"],
      ["CARD REISSUE FEES", "other"],
      ["REDEMPTION PROC FEE", "other"],
      ["1% CONVENIENCE FEE ON FUEL", "other"],
      ["MER EMI ,PROCNG FEE,000000000001", "other"],
      ["FUEL SURCHARGE WAIVER EXCL TAX", "other"],
      // a charge that says its GST is in it is that charge
      ["INST-ALERT CHG INC GST APR-JUN", "other"],
      ["NEFT CHGS INCL ST & CESS 000000000001", "other"],
      // a tax line that names its fee is that fee's kind
      ["GST ON ANNUAL FEE", "membership"],
      ["IGST ON LATE PAYMENT FEE", "interest"],
      ["GST ON SMS CHARGES", "other"],
      // a tax line that names none
      ["GST", "tax"],
      ["GST/IGST@18%", "tax"],
      ["IGST DB @ 18.00%", "tax"],
      ["CGST-VPS000000000001-RATE 9.0 -33 (Ref# AB000000000001)", "tax"],
      ["SERVICE TAX", "tax"],
    ];
    for (const [text, kind] of cases) expect([text, feeKindOf(text)]).toEqual([text, kind]);
    expect(feeKindOf(null)).toBe("other");
  });
});

describe("a tax line that names no fee joins the fee the statement shows it is on", () => {
  it("by the reference both print, whatever the day and the sum", () => {
    expect(
      kinds([
        line("CONSOLIDATED FCY MARKUP FEE (Ref# AB000000000001)", "21.07"),
        line("CGST-VPS000000000009-RATE 9.0 -33 (Ref# AB000000000001)", "1.95", { date: "2025-05-22" }),
        line("SGST-VPS000000000009-RATE 9.0 -33 (Ref# AB000000000001)", "1.95", { date: "2025-05-22" }),
        line("FIRST YEAR MEMBERSHIP FEE (Ref# 000000000777)", "3000"),
        line("IGST-VPS000000000010-RATE 18.0 -33 (Ref# 000000000777)", "540"),
        // a reference no fee line prints, and no fee of the day it is the rate of
        line("IGST-VPS000000000011-RATE 18.0 -33 (Ref# AB000000000555)", "7.31"),
      ]),
    ).toEqual(["forex", "forex", "forex", "membership", "membership", "tax"]);
  });
  it("else by the same account and day and the rate to the paisa: 18% in one line, 9% and 9% in two, the rate the line prints", () => {
    expect(
      kinds([
        line("MEMBERSHIP FEE", "66000"),
        line("GST/IGST@18%", "11880"),
        line("FOREX MARKUP", "742.50"),
        line("GST/IGST@18%", "133.65"),
        line("DEBIT CARD ANNUAL FEE", "500", { accountId: "bank" }),
        line("ANNUAL FEE CGST", "45", { accountId: "bank" }),
        line("ANNUAL FEE SGST", "45", { accountId: "bank" }),
        line("CGST", "45", { accountId: "bank" }),
        line("SGST", "45", { accountId: "bank" }),
        line("CARD REPLACEMENT FEE", "200", { date: "2025-07-01" }),
        line("IGST-CI@18%", "36", { date: "2025-07-01" }),
        line("LATE PAYMENT FEE", "1000", { date: "2025-08-01" }),
        line("GST @ 28%", "280", { date: "2025-08-01" }),
      ]),
    ).toEqual(["membership", "membership", "forex", "forex", "membership", "membership", "membership", "membership", "membership", "other", "other", "interest", "interest"]);
  });
  it("service tax at a rate of its years, where the line says service tax", () => {
    expect(kinds([line("ANNUAL FEE", "500", { date: "2016-07-01" }), line("SERVICE TAX", "75", { date: "2016-07-01" }), line("ANNUAL FEE", "500", { date: "2014-07-01" }), line("SERVICE TAX", "61.80", { date: "2014-07-01" })])).toEqual(["membership", "membership", "membership", "membership"]);
    // GST is never at a service-tax rate
    expect(kinds([line("ANNUAL FEE", "500"), line("GST", "75")])).toEqual(["membership", "tax"]);
  });
  it("never by guess: another day, another account, a sum that is not the rate, or fees of two kinds that both fit", () => {
    expect(kinds([line("ANNUAL FEE", "1500"), line("GST", "270", { date: "2025-05-21" })])).toEqual(["membership", "tax"]);
    expect(kinds([line("ANNUAL FEE", "1500"), line("GST", "270", { accountId: "other" })])).toEqual(["membership", "tax"]);
    expect(kinds([line("ANNUAL FEE", "1500"), line("GST", "269")])).toEqual(["membership", "tax"]);
    expect(kinds([line("ANNUAL FEE", "500"), line("LATE PAYMENT FEE", "500"), line("GST", "90")])).toEqual(["membership", "interest", "tax"]);
    // two fees of one kind that both fit are one kind all the same
    expect(kinds([line("FOREX MARKUP", "100"), line("FOREX MARKUP", "100"), line("GST", "18")])).toEqual(["forex", "forex", "forex"]);
    // one reference on fees of two kinds shows nothing
    expect(kinds([line("ANNUAL FEE (Ref# 000000000001)", "500"), line("LATE PAYMENT FEE (Ref# 000000000001)", "100"), line("IGST (Ref# 000000000001)", "90")])).toEqual(["membership", "interest", "tax"]);
  });
  it("a tax given back goes with the fee given back, never with a fee charged", () => {
    expect(
      kinds([
        line("ANNUAL FEE", "1500"),
        line("ANNUAL FEE REVERSAL", "1500", { credit: true }),
        line("GST REVERSAL", "270", { credit: true }),
        line("LATE PAYMENT FEE REVERSAL", "100", { credit: true, date: "2025-06-01" }),
        line("IGST", "18", { date: "2025-06-01" }),
      ]),
    ).toEqual(["membership", "membership", "membership", "interest", "tax"]);
  });
});
