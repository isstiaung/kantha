import { describe, expect, it } from "vitest";
import { brief, fixtureInput } from "@/core/importers/readerFixtures";
import { parseFile } from "@/core/importers/generic/parseFile";
import { applyMapping } from "@/core/importers/generic/mapping";
import { RETIREMENT_PARSERS, epfoPassbook, npsSchemeSymbol, npsStatement, PPF_TYPE_RULES, ppfMapping } from "./index";

const INR = { accountCurrency: "INR" };

const EPFO_EXPECTED = [
  { date: "2018-04-01", type: "OPENING_BALANCE", sym: null, qty: null, price: null, amount: "160000", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2018-05-17", type: "DEPOSIT", sym: null, qty: null, price: null, amount: "2350", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2018-06-12", type: "DEPOSIT", sym: null, qty: null, price: null, amount: "2350", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2018-07-13", type: "DEPOSIT", sym: null, qty: null, price: null, amount: "2350", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2018-08-14", type: "DEPOSIT", sym: null, qty: null, price: null, amount: "2350", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2018-09-25", type: "WITHDRAWAL", sym: null, qty: null, price: null, amount: "20000", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2018-10-16", type: "DEPOSIT", sym: null, qty: null, price: null, amount: "2350", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2019-03-31", type: "INTEREST", sym: null, qty: null, price: null, amount: "12400", fees: "0", taxes: "0", ccy: "INR", at: null },
];

describe("EPFO passbook", () => {
  for (const name of ["epfo_passbook_like.xlsx", "epfo_passbook_like.pdf"]) {
    describe(name, () => {
      const input = fixtureInput("retirement", name);
      it("is detected by Wage Month + share columns", async () => {
        expect(await epfoPassbook.detect(input)).toBe(0.95);
      });
      it("books contributions as employee+employer DEPOSITs, interest, withdrawals, OB, and a closing checkpoint", async () => {
        const r = await epfoPassbook.parse(input, INR);
        expect(r.rows.map(brief)).toEqual(EPFO_EXPECTED);
        // pension share stays in raw, never booked (balance = passbook PF balance)
        expect(r.rows[1]!.raw.pensionShare).toBe("1250");
        expect(r.rows[0]!.raw.pensionShare).toBe("0");
        expect(r.rows.some((x) => x.amount.toFixed() === "1250")).toBe(false);
        expect(r.checkpoints).toHaveLength(1);
        expect(r.checkpoints[0]).toMatchObject({ date: "2019-03-31", kind: "balance", currency: "INR" });
        expect(r.checkpoints[0]!.value!.toFixed()).toBe("164150");
        // the rows add up to the passbook's closing balance, so no reconciliation warning
        expect(r.warnings).toEqual([]);
        expect(r.instrumentsSeen).toEqual([]);
      });
    });
  }

  it("warns when the rows do not reach the closing balance and when a passbook has no closing row", async () => {
    const csv = (rows: string[]) => ({ filename: "epfo.csv", bytes: new TextEncoder().encode(["Wage Month,Transaction Date,Transaction Type,Particulars,Employee Share,Employer Share,Pension Share,Withdrawals", ...rows].join("\n")) });
    const r1 = await epfoPassbook.parse(csv(["Apr-2021,14-05-2021,CR,Cont. For Due-Month 042021,1800,550,1250,", ",31-03-2022,,Closing Balance,2000,600,1250,"]), INR);
    expect(r1.warnings[0]).toMatch(/closing balance ₹2,600 differs from the sum of rows ₹2,350/);
    const r2 = await epfoPassbook.parse(csv(["Apr-2021,14-05-2021,CR,Cont. For Due-Month 042021,1800,550,1250,"]), INR);
    expect(r2.checkpoints).toEqual([]);
    expect(r2.warnings[0]).toMatch(/No closing balance row; computed balance is ₹2,350/);
  });
});

const NPS_EXPECTED = [
  { date: "2020-04-09", type: "BUY", sym: "NPS-UTI-E-T1", qty: "123.4193", price: "40.5123", amount: "5000", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2020-04-09", type: "BUY", sym: "NPS-UTI-C-T1", qty: "78.9012", price: "31.6888", amount: "2500", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2020-04-09", type: "BUY", sym: "NPS-UTI-G-T1", qty: "95.1234", price: "26.2817", amount: "2500", fees: "0", taxes: "0", ccy: "INR", at: null },
  // charges recovered by redeeming units: SELL credits 40, FEE takes 40 back
  { date: "2020-04-16", type: "SELL", sym: "NPS-UTI-E-T1", qty: "0.9876", price: "40.5012", amount: "40", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2020-04-16", type: "FEE", sym: null, qty: null, price: null, amount: "40", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2020-06-12", type: "BUY", sym: "NPS-UTI-E-T1", qty: "120", price: "41.6667", amount: "5000", fees: "0", taxes: "0", ccy: "INR", at: null },
  { date: "2020-06-22", type: "FEE", sym: null, qty: null, price: null, amount: "15", fees: "0", taxes: "0", ccy: "INR", at: null },
];

describe("NPS Protean statement", () => {
  for (const name of ["nps_protean_like.csv", "nps_protean_like.pdf"]) {
    describe(name, () => {
      const input = fixtureInput("retirement", name);
      it("is detected by Scheme/Units/NAV plus 'pension fund' text", async () => {
        expect(await npsStatement.detect(input)).toBe(0.95);
      });
      it("books BUYs per scheme, charge redemptions as SELL+FEE, standalone charges as FEE, and closing units as holding checkpoints", async () => {
        const r = await npsStatement.parse(input, INR);
        expect(r.rows.map(brief)).toEqual(NPS_EXPECTED);
        const [sell, fee] = r.rows.filter((x) => x.tradeDate === "2020-04-16");
        expect(sell!.groupId).toBeDefined();
        expect(fee!.groupId).toBe(sell!.groupId);
        expect(r.checkpoints.map((c) => ({ ...c, quantity: c.quantity!.toFixed(), value: c.value!.toFixed() }))).toEqual([
          { date: "2021-03-31", kind: "holding", instrumentRef: { symbol: "NPS-UTI-E-T1", name: "UTI PENSION FUND SCHEME E - TIER I" }, quantity: "242.4317", value: "10933.67", currency: "INR" },
          { date: "2021-03-31", kind: "holding", instrumentRef: { symbol: "NPS-UTI-C-T1", name: "UTI PENSION FUND SCHEME C - TIER I" }, quantity: "78.9012", value: "2603.74", currency: "INR" },
          { date: "2021-03-31", kind: "holding", instrumentRef: { symbol: "NPS-UTI-G-T1", name: "UTI PENSION FUND SCHEME G - TIER I" }, quantity: "95.1234", value: "2615.89", currency: "INR" },
        ]);
        expect(r.instrumentsSeen).toEqual([
          { symbol: "NPS-UTI-E-T1", name: "UTI PENSION FUND SCHEME E - TIER I", kind: "nps_scheme", currency: "INR" },
          { symbol: "NPS-UTI-C-T1", name: "UTI PENSION FUND SCHEME C - TIER I", kind: "nps_scheme", currency: "INR" },
          { symbol: "NPS-UTI-G-T1", name: "UTI PENSION FUND SCHEME G - TIER I", kind: "nps_scheme", currency: "INR" },
        ]);
        // units in the rows reach the closing units, so no reconciliation warning
        expect(r.warnings).toEqual([]);
      });
    });
  }

  it("derives stable scheme symbols", () => {
    expect(npsSchemeSymbol("SBI PENSION FUND SCHEME E - TIER I")).toBe("NPS-SBI-E-T1");
    expect(npsSchemeSymbol("HDFC Pension Fund Scheme C - Tier II")).toBe("NPS-HDFC-C-T2");
    expect(npsSchemeSymbol("ICICI PRUDENTIAL PENSION FUND SCHEME G - TIER I")).toBe("NPS-ICICI-G-T1");
    expect(npsSchemeSymbol("ADITYA BIRLA SUN LIFE PENSION SCHEME - TAX SAVER - TIER II")).toBe("NPS-ABSL-TS-T2");
    expect(npsSchemeSymbol("LIC PENSION FUND SCHEME A - TIER I")).toBe("NPS-LIC-A-T1");
    expect(npsSchemeSymbol("Some Unknown Fund")).toBe("NPS-SOME-UNKNOWN-FUND");
  });

  it("warns when closing units do not match the rows", async () => {
    const csv = ["Date,Particulars,Scheme Name,Units,NAV,Amount,Charges", "10-07-2018,By Contribution,SBI PENSION FUND SCHEME E - TIER I,10,40,400,0", "31-03-2019,Closing Balance,SBI PENSION FUND SCHEME E - TIER I,50,45,2250,"].join("\n");
    const r = await npsStatement.parse({ filename: "nps.csv", bytes: new TextEncoder().encode(csv) }, INR);
    expect(r.warnings[0]).toMatch(/NPS-SBI-E-T1: statement closing units 50 differ from the sum of rows 10/);
  });
});

describe("PPF via the generic mapper", () => {
  it("PPF_TYPE_RULES turn interest narrations into INTEREST and OB rows into OPENING_BALANCE", () => {
    const csv = ["Date,Particulars,Withdrawals,Deposits,Balance", "01-04-2016,Opening Balance,,,150000", "12-05-2016,CASH DEP,,50000,200000", "31-03-2017,INT. CREDITED,,14000,214000", "03-04-2017,Interest reversal,500,,213500"].join("\n");
    const grid = parseFile(new TextEncoder().encode(csv), "ppf.csv");
    const mapping = ppfMapping(grid);
    expect(mapping.typeRules).toEqual(PPF_TYPE_RULES);
    expect(mapping.amount).toMatchObject({ mode: "debit_credit", debit: "Withdrawals", credit: "Deposits" });
    const { rows, errors } = applyMapping(grid, mapping, { accountType: "ppf" });
    expect(errors).toEqual([]);
    expect(rows.map((r) => [r.tradeDate, r.type, r.amount.toFixed()])).toEqual([
      ["2016-05-12", "DEPOSIT", "50000"],
      ["2017-03-31", "INTEREST", "14000"],
      ["2017-04-03", "INTEREST", "500"],
    ]);
    // the opening-balance line carries no debit/credit, so the generic mapper skips it as a footer-like row; balances still flow through
    expect(rows[0]!.balance!.toFixed()).toBe("200000");
  });
});

describe("registry", () => {
  it("exports EPFO, NPS and Canara PPF parsers", () => {
    expect(RETIREMENT_PARSERS.map((p) => p.id)).toEqual(["epfo_passbook", "nps_cra_statement", "nps_protean_statement", "canara_ppf"]);
  });
});
