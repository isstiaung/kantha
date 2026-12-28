// The line layouts of Zerodha's funds statement (every amount, date and
// reference synthetic). Fund-trade cash legs are skipped (the fund tradebook carries them), a bond order is a purchase the
// reconstruction books (a T-bill one is bought and matures here), an overnight fund's return is interest, charges hash with the Tax
// P&L's identical lines, and no row carries the running balance.
import { describe, expect, it } from "vitest";
import { ZERODHA_ACCOUNT_LINES, hashRows } from "../hash";
import type { CanonicalRow } from "../types";
import { tbillMaturity, zerodhaLedger } from "./ledger";

const HEAD = ["Client ID,XX0000", "Ledger for Equity from 2023-04-01 to 2024-03-31", "Particulars,Posting Date,Cost Center,Voucher Type,Debit,Credit,Net Balance", "Opening Balance,,,,,,0.0000"];
const line = (p: string, date: string, cc: string, vt: string, debit: string, credit: string, bal: string) => `"${p}",${date},${cc},${vt},${debit},${credit},${bal}`;
const parse = (lines: string[]) => zerodhaLedger.parse({ filename: "ledger-XX0000-23-24.csv", bytes: new TextEncoder().encode([...HEAD, ...lines, "Closing Balance,,,,,,0"].join("\n")) }, { accountCurrency: "INR" });

describe("Zerodha's funds statement: its line layouts", () => {
  it("skips the cash legs of fund trades: purchases, investments and redemptions", async () => {
    const r = await parse([
      line("Funds added using UPI from XX0000 with reference number 0000000001", "2023-04-03", "NSE-EQ - Z", "Bank Receipts", "0", "50000", "50000"),
      line("MF purchase by XX0000 on 0000000002", "2023-04-05", "STARMF - Z", "Journal Entry", "5000", "0", "45000"),
      line("AMCMF purchase by XX0000 on 0000000003", "2023-04-10", "STARMF - Z", "Book Voucher", "1000", "0", "44000"),
      line("Investment in Sample MidCap 150DP with settlement no: 0000000004", "2023-04-12", "STARMF - Z", "Book Voucher", "500", "0", "43500"),
      line("MF Redemption for XX0000 STT-NO: 0000000005", "2023-04-20", "STARMF - Z", "Book Voucher", "0", "8412.60", "51912.60"),
      line("Net settlement for Equity with settlement number: 0000000006", "2023-04-21", "NSE-EQ - Z", "Book Voucher", "3000", "0", "48912.60"),
      line("Net settlement  for  NSE-Equity with settlement number: 0000000007", "2023-04-24", "NSE-EQ - Z", "Book Voucher", "0", "1186.35", "50098.95"),
    ]);
    expect(r.rows.map((x) => x.type)).toEqual(["DEPOSIT"]);
    expect(r.warnings).toEqual([]);
    // the period it prints above its table is what it covers
    expect(r.period).toEqual({ from: "2023-04-01", to: "2024-03-31", scope: "equity" });
    expect(r.rows[0]!.balance).toBeUndefined();
  });

  it("a G-sec or SGB order is an order (its cost: blocked less returned); a T-bill order is also bought", async () => {
    const r = await parse([
      line("Funds blocked for Government Securities order- 718GS33S23", "2023-09-07", "BSE-EQ - Z", "Book Voucher", "48215", "0", "-48215"),
      line("Difference in Government securities purchase price reversed- 718GS33S23", "2023-09-11", "BSE-EQ - Z", "Reversal Voucher", "0", "2061.35", "-46153.65"),
      line("Brokerage charges for  Government Securities", "2023-09-11", "BSE-EQ - Z", "Process Voucher", "32.6768", "0", "-46186.33"),
      line("Funds blocked for T-Bills order - 91T150224", "2023-11-14", "NSE-EQ - Z", "Book Voucher", "60000", "0", "-106186.33"),
      line("Difference in T-bills purchase price reversed - 91T150224", "2023-11-16", "NSE-EQ - Z", "Reversal Voucher", "0", "1031.4", "-105154.93"),
      line("Funds blocked for SGB order SGB232404", "2024-02-21", "NSE-EQ - Z", "Book Voucher", "31000", "0", "-136154.93"),
    ]);
    expect(r.orders!.map((o) => [o.code, o.kind, o.date, o.amount.toFixed()])).toEqual([
      ["718GS33S23", "gsec", "2023-09-11", "46153.65"],
      ["91T150224", "tbill", "2023-11-16", "58968.6"],
      ["SGB232404", "sgb", "2024-02-21", "31000"],
    ]);
    // a T-bill's units are its face ÷ 100: a purchase here; it matures after the import (matureTreasuryBills)
    const tbill = r.rows.filter((x) => x.instrumentRef?.symbol === "91T150224");
    expect(tbill.map((x) => [x.type, x.tradeDate, x.quantity?.toFixed() ?? null, x.amount.toFixed()])).toEqual([["BUY", "2023-11-16", "600", "58968.6"]]);
    expect(r.instrumentsSeen.find((i) => i.symbol === "91T150224")).toMatchObject({ kind: "bond", terms: { faceValue: "100", couponRate: "0", maturityDate: "2024-02-15" } });
    // the brokerage on the orders is in the Tax P&L's year of brokerage and GST: not again here
    expect(r.rows.filter((x) => x.type === "FEE")).toEqual([]);
  });

  it("reads a T-bill's maturity from its code", () => {
    expect(tbillMaturity("91T150224")).toBe("2024-02-15");
    expect(tbillMaturity("91T060624")).toBe("2024-06-06");
    expect(tbillMaturity("91T310224")).toBeNull();
  });

  it("an overnight liquid fund's return is interest", async () => {
    const r = await parse([
      line("Overnight Liquid Fund Investment- 0000000008", "2024-02-06", "STARMF - Z", "Journal Entry", "37000", "0", "-37000"),
      line("Overnight Liquid Fund Redemption- 0000000009", "2024-02-07", "STARMF - Z", "Journal Entry", "0", "37006.84", "6.84"),
    ]);
    expect(r.rows.map((x) => [x.type, x.tradeDate, x.amount.toFixed()])).toEqual([["INTEREST", "2024-02-07", "6.84"]]);
  });

  it("a charge hashes like the Tax P&L's identical line, so either file adds it once", async () => {
    const r = await parse([line("DP Charges for Sale of SAMPLE on 17/10/2023", "2023-10-17", "NSE-EQ - Z", "Journal Entry", "15.93", "0", "-15.93")]);
    const fee = r.rows[0]!;
    expect(fee.dedupeAs).toBe(ZERODHA_ACCOUNT_LINES);
    const fromTaxPnl: CanonicalRow = { tradeDate: "2023-10-17", type: "FEE", amount: fee.amount, fees: fee.fees, taxes: fee.taxes, currency: "INR", narration: "DP Charges for Sale of SAMPLE on 17/10/2023", rowIndex: 7, raw: {}, dedupeAs: ZERODHA_ACCOUNT_LINES };
    expect(await hashRows("zerodha_ledger", "acc", [fee])).toEqual(await hashRows("zerodha_taxpnl", "acc", [fromTaxPnl]));
  });
});
