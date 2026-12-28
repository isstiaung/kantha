import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Account, Instrument, Transaction } from "@/core/db/schema";
import { buildAnalytics } from "@/core/analytics/context";
import { buy, mkAccount, mkInstrument, mkTxn, sell } from "@/core/engine/testutil";
import { ZERO } from "@/core/model/decimal";
import { capitalGains } from "./gains";
import { SCHEDULE_112A_HEADERS, schedule112A, schedule112ACsv, schedule112ALayout, type Schedule112A, type Schedule112AOptions } from "./schedule112a";

const broker = mkAccount({ id: "broker", type: "broker" });
const folio = mkAccount({ id: "folio", type: "mf_folio_set" });
const ACCOUNTS: Account[] = [broker, folio];

const SHARE = mkInstrument({ id: "SHARE", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Sample Limited" });
const OTHER = mkInstrument({ id: "OTHER", kind: "equity", exchange: "BSE", isin: "INE000B01019", name: "Other & Co. (India) Ltd-2" });
const EQMF = mkInstrument({ id: "EQMF", kind: "mf", isin: "INF000A01AA1", name: "Sample Flexi Cap Fund - Direct Plan" });
const DEBTMF = mkInstrument({ id: "DEBTMF", kind: "mf", assetClass: "debt", subClass: "Debt fund", isin: "INF000A01AB9", name: "Sample Corporate Bond Fund" });
const NOISIN = mkInstrument({ id: "NOISIN", kind: "equity", exchange: "BSE", symbol: "SMPL", name: "Sample Old Limited" });
const LONGNAME = mkInstrument({ id: "LONGNAME", kind: "equity", exchange: "NSE", isin: "INE000D01015", name: "Ab ".repeat(100) });
const INSTRUMENTS: Instrument[] = [SHARE, OTHER, EQMF, DEBTMF, NOISIN, LONGNAME];

const FY = 2025;
/** The year's schedule from a ledger; every sale in these tests is in FY 2025-26 unless a test names another year. */
function schedule(transactions: Transaction[], fmv2018: Record<string, number | string> = {}, options: Schedule112AOptions = {}, fy = FY): Schedule112A {
  const a = buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices: [], fxRates: [], valuations: [] });
  const year = capitalGains(a, { fmv2018 }).years.find((y) => y.fy === fy)!;
  return schedule112A(year, a.ctx.instruments, options);
}
const cells = (s: Schedule112A) => s.rows.map((r) => r.cells.join(","));
const check = (s: Schedule112A) => [s.crossCheck.schedule.toFixed(), s.crossCheck.foundation.toFixed(), s.crossCheck.leftOut.toFixed(), s.crossCheck.difference.toFixed(), s.crossCheck.ok];

describe("the header rows are the department's own", () => {
  it("ITR-2: the template inside ITR2_AY_26-27_V1.5, byte for byte, with its line breaks and double spaces", () => {
    const h = SCHEDULE_112A_HEADERS["ITR-2"];
    expect([h.assessmentYear, h.utility, h.template]).toEqual(["2026-27", "ITR2_AY_26-27_V1.5", "112A & 115AD/CSV_112A.csv"]);
    expect(h.header + "\r\n").toBe(readFileSync("fixtures/tax/itr2-ay2026-27-v1.5-CSV_112A.csv", "latin1"));
    // pinned here too, so that an edit to the fixture cannot move it
    expect(h.header).toBe(
      '"Share/Unit acquired (On or before / after 31st Jan 2018)\n(Col 1a)","ISIN Code\n(Col 2)","Name of the Share/Unit \n(Col 3)","No. of Shares/Units \n(Col 4)","Sale-price per Share/Unit \n(Col 5)","Full Value of Consideration\nIf shares/units are acquired on or before 31st January, 2018 (Total Sale Value) (4*5) or  If  shares/units are acquired after 31st January, 2018 - Please enter Full Value of Consideration\n(Col 6)","Cost of acquisition without indexation (higher of 8 or 9 )\n(Col 7)","Cost of acquisition\n(Col 8)","If the long term capital asset was acquired before 01.02.2018, Lower of 6 & 11\n(Col 9)","Fair Market Value per share/unit as on 31st January,2018\n(Col 10)","Total Fair Market Value as on 31st January, 2018 of capital asset as per section 55(2)(ac)- (4*10)\n(Col 11)","Expenditure wholly and exclusively in connection with transfer\n(Col 12)","Total deductions (7+12)\n(Col 13)","Balance (6-13)  Item 7(a) of LTCG Schedule of ITR2\n(Col 14)"',
    );
    expect(h.header.split('","')).toHaveLength(14);
  });

  it("ITR-3: the template inside ITR3_AY_26-27_V1.4, one line, only column 10 quoted", () => {
    const h = SCHEDULE_112A_HEADERS["ITR-3"];
    expect([h.assessmentYear, h.utility, h.template]).toEqual(["2026-27", "ITR3_AY_26-27_V1.4", "112A & 115AD/CSV_112A and 115AD.csv"]);
    expect(h.header + "\r\n").toBe(readFileSync("fixtures/tax/itr3-ay2026-27-v1.4-CSV_112A_and_115AD.csv", "latin1"));
    expect(h.header).toBe(
      'Share/Unit acquired(1a),ISIN Code(2),Name of the Share/Unit(3),No. of Shares/Units(4),Sale-price per Share/Unit(5),Full Value of Consideration(Total Sale Value)(6) = 4 * 5,Cost of acquisition without indexation(7),Cost of acquisition(8),If the long term capital asset was acquired before 01.02.2018(9),"Fair Market Value per share/unit as on 31st January,2018(10)",Total Fair Market Value of capital asset as per section 55(2)(ac)(11) = 4 * 10,Expenditure wholly and exclusively in connection with transfer(12),Total deductions(13) = 7 + 12,Balance(14) = 6 - 13',
    );
  });
});

describe("a lot bought on or before 31 Jan 2018: scrip-wise, code BE", () => {
  const lot = (cost: number, sold: number, fmv: number) => schedule([buy("broker", "SHARE", "2017-01-10", 10, cost), sell("broker", "SHARE", "2025-06-01", 10, sold, { fees: 20, taxes: 10 })], { INE000A01011: fmv });

  it("6 = 4 × 5; 11 = 4 × 10; 9 = lower of 6 and 11; 7 = higher of 8 and 9; 13 = 7 + 12; 14 = 6 − 13", () => {
    // the value on 31 Jan 2018 between the cost and the sale price: the value is the cost
    const s = lot(100, 300, 150);
    expect(cells(s)).toEqual(["BE,INE000A01011,SampleLimited,10,300,3000,1500,1000,1500,150,1500,30,1530,1470"]);
    const r = s.rows[0]!;
    expect([r.acquired, r.isin, r.name, r.units!.toFixed(), r.salePrice!.toFixed(), r.saleValue.toFixed(), r.costForTax.toFixed(), r.cost.toFixed(), r.lowerOfSaleAndFmv.toFixed(), r.fmvPerUnit!.toFixed(), r.fmvTotal.toFixed(), r.expenses.toFixed(), r.deductions.toFixed(), r.balance.toFixed()]).toEqual(r.cells);
    expect([r.instrumentKey, r.instrumentId, r.lines, r.gainForTax.toFixed()]).toEqual(["INE000A01011", "SHARE", 1, "1470"]);
    expect(check(s)).toEqual(["1470", "1470", "0", "0", true]);
  });

  it("the value above the sale price: 9 is the sale value, and the row is a loss of the expenses alone", () => {
    const s = lot(100, 300, 400);
    expect(cells(s)).toEqual(["BE,INE000A01011,SampleLimited,10,300,3000,3000,1000,3000,400,4000,30,3030,-30"]);
    expect(check(s)).toEqual(["-30", "-30", "0", "0", true]);
  });

  it("the cost above both: 7 is the actual cost", () => {
    const s = lot(500, 300, 150);
    expect(cells(s)).toEqual(["BE,INE000A01011,SampleLimited,10,300,3000,5000,5000,1500,150,1500,30,5030,-2030"]);
    expect(check(s)).toEqual(["-2030", "-2030", "0", "0", true]);
  });

  it("bought on 31 Jan 2018 itself is BE; a day later is AE", () => {
    const s = schedule([buy("broker", "SHARE", "2018-01-31", 10, 100), buy("broker", "OTHER", "2018-02-01", 10, 100), sell("broker", "SHARE", "2025-06-01", 10, 300), sell("broker", "OTHER", "2025-06-01", 10, 300)], { INE000A01011: 150, INE000B01019: 150 });
    expect(s.rows.map((r) => [r.acquired, r.isin])).toEqual([["BE", "INE000A01011"], ["AE", "INNOTREQUIRD"]]);
  });
});

describe("several lots and several sales of one ISIN in the year", () => {
  it("one row: units, sale value, cost and 31 Jan 2018 value summed, the per-unit columns their averages", () => {
    const s = schedule(
      [buy("broker", "SHARE", "2016-03-01", 10, 100), buy("broker", "SHARE", "2017-03-01", 10, 120), sell("broker", "SHARE", "2025-06-01", 12, 300, { fees: 6 }), sell("broker", "SHARE", "2025-09-01", 8, 320, { taxes: 4 })],
      { INE000A01011: 150 },
    );
    // 12 × 300 + 8 × 320 = 6160 over 20 units = 308; cost 1000 + 1200; value 20 × 150
    expect(cells(s)).toEqual(["BE,INE000A01011,SampleLimited,20,308,6160,3000,2200,3000,150,3000,10,3010,3150"]);
    expect([s.rows[0]!.lines, s.reasons, ...check(s)]).toEqual([3, [], "3150", "3150", "0", "0", true]);
  });

  it("lots on different sides of the law's comparison: a row per side, because one combined row would state a lower cost", () => {
    // lot 1 cost 100 a share (below the value of 150), lot 2 cost 200 (above it): the law gives 1500 + 2000, one row would give 3000
    const s = schedule([buy("broker", "SHARE", "2016-03-01", 10, 100), buy("broker", "SHARE", "2017-03-01", 10, 200), sell("broker", "SHARE", "2025-06-01", 20, 300)], { INE000A01011: 150 });
    expect(cells(s)).toEqual(["BE,INE000A01011,SampleLimited,10,300,3000,2000,2000,1500,150,1500,0,2000,1000", "BE,INE000A01011,SampleLimited,10,300,3000,1500,1000,1500,150,1500,0,1500,1500"]);
    expect([s.reasons, ...check(s)]).toEqual([["isin_split_into_rows"], "2500", "2500", "0", "0", true]);
  });

  it("two sales, one above the 31 Jan 2018 value and one below it: a row each", () => {
    const s = schedule([buy("broker", "SHARE", "2016-03-01", 20, 100), sell("broker", "SHARE", "2025-06-01", 10, 300), sell("broker", "SHARE", "2025-09-01", 10, 120)], { INE000A01011: 150 });
    // sold at 120: the lower of 1500 and 1200 is the sale value, so no gain and no loss
    expect(cells(s)).toEqual(["BE,INE000A01011,SampleLimited,10,120,1200,1200,1000,1200,150,1500,0,1200,0", "BE,INE000A01011,SampleLimited,10,300,3000,1500,1000,1500,150,1500,0,1500,1500"]);
    expect(check(s)).toEqual(["1500", "1500", "0", "0", true]);
  });

  it("lots on different sides whose combined row still gives the law's cost stay one row", () => {
    // a lot that cost exactly the 31 Jan 2018 value, and one that cost less: 1500 + 1500 either way
    const s = schedule([buy("broker", "SHARE", "2016-03-01", 10, 150), buy("broker", "SHARE", "2017-03-01", 10, 100), sell("broker", "SHARE", "2025-06-01", 20, 300)], { INE000A01011: 150 });
    expect(cells(s)).toEqual(["BE,INE000A01011,SampleLimited,20,300,6000,3000,2500,3000,150,3000,0,3000,3000"]);
    expect([s.reasons, ...check(s)]).toEqual([[], "3000", "3000", "0", "0", true]);
  });

  it("a split after 31 Jan 2018: column 10 is the value per unit as sold, so that 4 × 10 is the lot's value that day", () => {
    const split = mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "SPLIT", tradeDate: "2019-05-01", quantity: 90, amount: 0 });
    const s = schedule([buy("broker", "SHARE", "2017-01-10", 10, 1000), split, sell("broker", "SHARE", "2025-06-01", 100, 300)], { INE000A01011: 1500 });
    expect(cells(s)).toEqual(["BE,INE000A01011,SampleLimited,100,300,30000,15000,10000,15000,150,15000,0,15000,15000"]);
    expect(check(s)).toEqual(["15000", "15000", "0", "0", true]);
  });
});

describe("lots bought after 31 Jan 2018: code AE", () => {
  const ledger = [
    buy("broker", "SHARE", "2019-01-10", 10, 100),
    buy("broker", "OTHER", "2020-01-10", 5, 200),
    buy("folio", "EQMF", "2021-01-18", 100, 20),
    sell("broker", "SHARE", "2025-06-01", 10, 300, { fees: 20, taxes: 10 }),
    sell("broker", "OTHER", "2025-07-01", 5, 150),
    sell("folio", "EQMF", "2025-08-01", 100, 35),
  ];

  it("one combined row: INNOTREQUIRD, CONSOLIDATED, units, sale price and 31 Jan 2018 value blank, 9 and 11 nil", () => {
    const s = schedule(ledger);
    // sale value 3000 + 750 + 3500; cost 1000 + 1000 + 2000
    expect(cells(s)).toEqual(["AE,INNOTREQUIRD,CONSOLIDATED,,,7250,4000,4000,0,,0,30,4030,3220"]);
    const r = s.rows[0]!;
    expect([r.units, r.salePrice, r.fmvPerUnit, r.instrumentKey, r.lines, s.after2018, s.reasons, ...check(s)]).toEqual([null, null, null, null, 3, "consolidated", [], "3220", "3220", "0", "0", true]);
  });

  it("or scrip-wise for whoever prefers it: a row per ISIN, by name, with a code saying the utility's help does not describe it", () => {
    const s = schedule(ledger, {}, { after2018: "scripwise" });
    expect(cells(s)).toEqual([
      "AE,INE000B01019,OtherCoIndiaLtd2,5,150,750,1000,1000,0,,0,0,1000,-250",
      "AE,INF000A01AA1,SampleFlexiCapFundDirectPlan,100,35,3500,2000,2000,0,,0,0,2000,1500",
      "AE,INE000A01011,SampleLimited,10,300,3000,1000,1000,0,,0,30,1030,1970",
    ]);
    expect([s.after2018, s.reasons, ...check(s)]).toEqual(["scripwise", ["after2018_scripwise_not_in_help"], "3220", "3220", "0", "0", true]);
  });

  it("lots of both kinds of one share: the earlier lot scrip-wise, the later in the combined row", () => {
    const s = schedule([buy("broker", "SHARE", "2017-01-10", 10, 100), buy("broker", "SHARE", "2019-01-10", 10, 200), sell("broker", "SHARE", "2025-06-01", 20, 300)], { INE000A01011: 150 });
    expect(cells(s)).toEqual(["BE,INE000A01011,SampleLimited,10,300,3000,1500,1000,1500,150,1500,0,1500,1500", "AE,INNOTREQUIRD,CONSOLIDATED,,,3000,2000,2000,0,,0,0,2000,1000"]);
  });
});

describe("codes, names and numbers as the utility takes them", () => {
  it("no ISIN: INNOTAVAILAB; a name is letters and digits only, at most 125", () => {
    const s = schedule(
      [buy("broker", "NOISIN", "2017-01-10", 10, 100), buy("broker", "OTHER", "2017-01-10", 10, 100), buy("broker", "LONGNAME", "2017-01-10", 10, 100), sell("broker", "NOISIN", "2025-06-01", 10, 300), sell("broker", "OTHER", "2025-06-01", 10, 300), sell("broker", "LONGNAME", "2025-06-01", 10, 300)],
      { "symbol:SMPL": 150, INE000B01019: 150, INE000D01015: 150 },
    );
    expect(s.rows.map((r) => [r.isin, r.name.length <= 40 ? r.name : r.name.length])).toEqual([["INE000D01015", 125], ["INE000B01019", "OtherCoIndiaLtd2"], ["INNOTAVAILAB", "SampleOldLimited"]]);
    expect(s.rows.every((r) => /^[A-Za-z0-9]{1,125}$/.test(r.name) && /^IN[0-9A-Z]{10}$/.test(r.isin))).toBe(true);
  });

  it("columns 4, 5, 8, 10 and 12 keep up to four decimals; 6, 7, 9, 11, 13 and 14 are whole rupees, a half rounded up", () => {
    const s = schedule(
      [buy("folio", "EQMF", "2017-01-10", "10.123456", "98.7654321", { fees: "0.00004" }), sell("folio", "EQMF", "2025-06-01", "10.123456", "33.33335", { fees: "1.23456" })],
      { INF000A01AA1: "14.81486" },
    );
    const r = s.rows[0]!;
    // units 10.1235; price 337.43186…/10.123456 = 33.33335 → 33.3334 (a half up); 6 = ROUND(10.1235 × 33.3334)
    expect(r.cells).toEqual(["BE", "INF000A01AA1", "SampleFlexiCapFundDirectPlan", "10.1235", "33.3334", "337", "1000", "999.8475", "150", "14.8149", "150", "1.2346", "1001", "-664"]);
    for (const at of [3, 4, 7, 9, 11]) expect(r.cells[at]).toMatch(/^\d+(\.\d{1,4})?$/);
    for (const at of [5, 6, 8, 10, 12, 13]) expect(r.cells[at]).toMatch(/^-?\d+$/);
    // the file's rounding is all that separates it from the foundation, and the bound says so
    expect(s.crossCheck.difference.abs().gt(0)).toBe(true);
    expect([s.crossCheck.ok, s.crossCheck.tolerance.toFixed()]).toEqual([true, "3.00101235"]);
  });

  it("the rounding is the sheet's ROUND: 100.5 is 101", () => {
    const s = schedule([buy("broker", "SHARE", "2019-01-10", 1, "50.5"), sell("broker", "SHARE", "2025-06-01", 1, "100.5")], {}, { after2018: "scripwise" });
    expect(cells(s)).toEqual(["AE,INE000A01011,SampleLimited,1,100.5,101,51,50.5,0,,0,0,51,50"]);
  });
});

describe("only long-term gains under s.112A are in the schedule", () => {
  it("a short-term sale and a debt fund are not; the schedule's total is the foundation's net 112A figure before set-off and the exemption", () => {
    const transactions = [
      buy("broker", "SHARE", "2016-03-01", 30, 100, { fees: 3 }),
      buy("broker", "SHARE", "2025-01-10", 10, 250),
      buy("broker", "OTHER", "2021-06-01", 40, 500),
      buy("folio", "EQMF", "2017-06-01", 200, 20),
      buy("folio", "EQMF", "2022-06-01", 100, 45),
      buy("folio", "DEBTMF", "2020-06-01", 100, 10),
      sell("broker", "SHARE", "2025-06-01", 35, 260, { fees: 9, taxes: 11 }), // 30 long-term BE, 5 short-term
      sell("broker", "OTHER", "2025-07-01", 40, 380, { fees: 5 }), // a long-term loss, AE
      sell("folio", "EQMF", "2025-08-01", 250, 60), // 200 BE, 50 AE
      sell("folio", "DEBTMF", "2025-08-01", 100, 14),
    ];
    const a = buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices: [], fxRates: [], valuations: [] });
    const year = capitalGains(a, { fmv2018: { INE000A01011: 180, INF000A01AA1: 30 } }).years.find((y) => y.fy === FY)!;
    const s = schedule112A(year, a.ctx.instruments);
    expect(s.rows.map((r) => [r.acquired, r.isin, r.lines])).toEqual([["BE", "INF000A01AA1", 1], ["BE", "INE000A01011", 1], ["AE", "INNOTREQUIRD", 2]]);
    const own = year.lines.filter((l) => l.charge === "112A" && l.term === "long");
    expect(own.length).toBe(4);
    expect(year.lines.length).toBeGreaterThan(own.length);
    // column 14 summed = the year's net long-term 112A gain for tax, lot by lot, with a loss in it, before any set-off
    const net = own.reduce((acc, l) => acc.plus(l.gainForTax), ZERO);
    const bucket = year.buckets.filter((b) => b.charge === "112A" && b.term === "long").reduce((acc, b) => acc.plus(b.net), ZERO);
    expect(s.totals.balance.toFixed()).toBe(net.toDecimalPlaces(0).toFixed());
    expect([s.crossCheck.foundation.eq(bucket), s.crossCheck.foundation.eq(net), s.crossCheck.ok, s.crossCheck.difference.abs().lte(s.crossCheck.tolerance)]).toEqual([true, true, true, true]);
    // and each total is its column summed
    expect([s.totals.saleValue.toFixed(), s.totals.deductions.toFixed(), s.totals.balance.toFixed()]).toEqual([
      s.rows.reduce((acc, r) => acc.plus(r.saleValue), ZERO).toFixed(),
      s.rows.reduce((acc, r) => acc.plus(r.deductions), ZERO).toFixed(),
      s.rows.reduce((acc, r) => acc.plus(r.balance), ZERO).toFixed(),
    ]);
    expect(s.totals.saleValue.minus(s.totals.deductions).eq(s.totals.balance)).toBe(true);
  });

  it("a year with no such sale: no rows, said so", () => {
    const s = schedule([buy("folio", "DEBTMF", "2020-06-01", 100, 10), sell("folio", "DEBTMF", "2025-08-01", 100, 14)]);
    expect([s.rows, s.reasons, s.complete, ...check(s)]).toEqual([[], ["no_rows"], true, "0", "0", "0", "0", true]);
  });
});

describe("a 31 Jan 2018 value that is missing is never guessed", () => {
  it("the lot is left out of the rows and listed; the schedule and the file are incomplete", () => {
    const s = schedule(
      [buy("broker", "SHARE", "2017-01-10", 10, 100), buy("broker", "OTHER", "2017-01-10", 10, 100), buy("broker", "OTHER", "2017-02-10", 5, 100), sell("broker", "SHARE", "2025-06-01", 10, 300), sell("broker", "OTHER", "2025-06-01", 15, 300)],
      { INE000A01011: 150 },
    );
    expect(cells(s)).toEqual(["BE,INE000A01011,SampleLimited,10,300,3000,1500,1000,1500,150,1500,0,1500,1500"]);
    expect(s.missing.map((m) => [m.instrumentKey, m.instrumentId, m.kind, m.lots, m.units.toFixed(), m.gainForTax.toFixed()])).toEqual([["INE000B01019", "OTHER", "fmv_2018", 2, "15", "3000"]]);
    // the foundation meanwhile took the actual cost for those lots: that part is named, and the rest agrees
    expect([s.complete, ...check(s)]).toEqual([false, "1500", "4500", "3000", "0", true]);
    const file = schedule112ACsv(s, "ITR-2");
    expect([file.complete, file.rows, file.missing.length, file.text!.includes("INE000B01019")]).toEqual([false, 1, 1, false]);
  });

  it("units that came out of another holding after that day are listed as such, whatever value is given", () => {
    const demerger = mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "CORP_ACTION", tradeDate: "2019-05-01", quantity: 0, amount: 0, raw: { costFraction: "0.25" } });
    const s = schedule([buy("broker", "SHARE", "2017-01-10", 10, 100), demerger, sell("broker", "SHARE", "2025-06-01", 10, 300)], { INE000A01011: 150 });
    expect([s.rows, s.missing.map((m) => [m.kind, m.lots]), s.complete]).toEqual([[], [["fmv_2018_restructured", 1]], false]);
  });
});

describe("the file", () => {
  const ledger = [buy("broker", "SHARE", "2017-01-10", 10, 100), buy("broker", "OTHER", "2020-01-10", 5, 200), sell("broker", "SHARE", "2025-06-01", 10, 300, { fees: 20, taxes: 10 }), sell("broker", "OTHER", "2025-07-01", 5, 150)];
  const ROWS = "BE,INE000A01011,SampleLimited,10,300,3000,1500,1000,1500,150,1500,30,1530,1470\r\nAE,INNOTREQUIRD,CONSOLIDATED,,,750,1000,1000,0,,0,0,1000,-250\r\n";

  it("the template's header row, then a row of 14 cells per entry, CRLF line ends, for either form", () => {
    const s = schedule(ledger, { INE000A01011: 150 });
    const itr2 = schedule112ACsv(s, "ITR-2");
    expect(itr2.text).toBe(readFileSync("fixtures/tax/itr2-ay2026-27-v1.5-CSV_112A.csv", "latin1") + ROWS);
    const itr3 = schedule112ACsv(s, "ITR-3");
    expect(itr3.text).toBe(readFileSync("fixtures/tax/itr3-ay2026-27-v1.4-CSV_112A_and_115AD.csv", "latin1") + ROWS);
    expect([itr2.layout, itr2.complete, itr2.rows, itr2.form, itr2.fy]).toEqual(["ok", true, 2, "ITR-2", 2025]);
    expect(s.rows.every((r) => r.cells.length === 14)).toBe(true);
  });

  it("comes as a name and bytes, the shape the app's export path saves", () => {
    const file = schedule112ACsv(schedule(ledger, { INE000A01011: 150 }), "ITR-3").file!;
    expect(file.name).toBe("schedule-112a-itr3-fy2025-26.csv");
    expect(new TextDecoder().decode(file.bytes)).toBe(SCHEDULE_112A_HEADERS["ITR-3"].header + "\r\n" + ROWS);
    expect(schedule112ACsv(schedule(ledger, { INE000A01011: 150 }), "ITR-2").file!.name).toBe("schedule-112a-itr2-fy2025-26.csv");
  });

  it("a year whose form is not out yet is written in the same layout, with a code saying so", () => {
    const later = [buy("broker", "SHARE", "2017-01-10", 10, 100), sell("broker", "SHARE", "2026-06-01", 10, 300)];
    const s = schedule(later, { INE000A01011: 150 }, {}, 2026);
    const file = schedule112ACsv(s, "ITR-2");
    expect([s.layout, file.layout, file.file!.name]).toEqual(["form_not_published", "form_not_published", "schedule-112a-itr2-fy2026-27.csv"]);
    expect(file.text).toBe(SCHEDULE_112A_HEADERS["ITR-2"].header + "\r\nBE,INE000A01011,SampleLimited,10,300,3000,1500,1000,1500,150,1500,0,1500,1500\r\n");
  });

  it("FY 2024-25's form had one more field and its CSV layout is not confirmed: the rows, no file, and why; earlier years likewise", () => {
    const earlier = [buy("broker", "SHARE", "2017-01-10", 20, 100), sell("broker", "SHARE", "2024-08-01", 10, 300), sell("broker", "SHARE", "2023-08-01", 10, 300)];
    const y2024 = schedule(earlier, { INE000A01011: 150 }, {}, 2024);
    expect([y2024.rows.length, y2024.layout, ...check(y2024)]).toEqual([1, "extra_field_not_confirmed", "1500", "1500", "0", "0", true]);
    const file = schedule112ACsv(y2024, "ITR-2");
    expect([file.text, file.file, file.layout, file.rows]).toEqual([null, null, "extra_field_not_confirmed", 1]);
    expect(schedule112ACsv(schedule(earlier, { INE000A01011: 150 }, {}, 2023), "ITR-3")).toMatchObject({ text: null, file: null, layout: "layout_not_checked", rows: 1 });
  });

  it("which years get a file", () => {
    expect([2017, 2018, 2023, 2024, 2025, 2026, 2030].map((fy) => [fy, schedule112ALayout(fy).code, schedule112ALayout(fy).file])).toEqual([
      [2017, "before_section_112a", false],
      [2018, "layout_not_checked", false],
      [2023, "layout_not_checked", false],
      [2024, "extra_field_not_confirmed", false],
      [2025, "ok", true],
      [2026, "form_not_published", true],
      [2030, "form_not_published", true],
    ]);
  });
});
