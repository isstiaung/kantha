import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { createGoldSource, indiaGoldImportDuty } from "./gold";
import { fetchIbjaRates, ibjaDate, ibjaPdfUrl, parseIbjaHome, parseIbjaPdfLines, saneIbjaDay } from "./ibja";
import { fakeHttp } from "../testutil";
import type { Instrument } from "@/core/db/schema";

// IBJA's published rates are public market data; these lines are copied from its 30-day PDF as pdftotext lays them out
const PDF_LINES = [
  "Opening & Closing Rates for Gold and Silver",
  "29-Oct-26    142144                  141575                 130204               106608                  83154            190497",
  "28-Oct-26    142300       142707     141730     142136      130347    130720     106725        107030    83246   83484    194000       193442",
  "27-Oct-26    141082       141431     140517     140865      129231    129551     105812        106073    82533   82737    192037       192499",
  "25-Oct-26     SUN",
  "20-Oct-26",
];

describe("IBJA's published rates", () => {
  it("reads the 30-day PDF: the closing rate per gram, the opening rate for today before the close, nothing for holidays", () => {
    const r = parseIbjaPdfLines(PDF_LINES);
    expect([...r.keys()]).toEqual(["2026-10-29", "2026-10-28", "2026-10-27"]);
    expect(r.get("2026-10-28")!["999"]!.toFixed()).toBe("14270.7");
    expect(r.get("2026-10-28")!["916"]!.toFixed()).toBe("13072");
    expect(r.get("2026-10-29")!["999"]!.toFixed()).toBe("14214.4");
  });

  it("reads the home page's cards and recent table, and finds the PDF", () => {
    const html = `<div>999 Purity <b>14214</b> (1 Gram)</div><div>916 Purity 13020 (1 Gram)</div>
      <a href="../UploadedFiles/30DaysPdf/Pdf_8515_20261029073803747_Daily Opening and Closing Market Rate.pdf">Previous 30 Days</a>
      <tr><td>28/10/2026</td><td>142300</td><td>141730</td><td>130347</td><td>106725</td><td>83246</td><td>194000</td><td>56167</td></tr>`;
    const r = parseIbjaHome(html.replace(/<b>|<\/b>/g, ""), "2026-10-29");
    expect(r.get("2026-10-29")!["999"]!.toFixed()).toBe("14214");
    expect(r.get("2026-10-28")!["916"]!.toFixed()).toBe("13034.7");
    expect(ibjaPdfUrl(html)).toBe("https://ibjarates.com/UploadedFiles/30DaysPdf/Pdf_8515_20261029073803747_Daily%20Opening%20and%20Closing%20Market%20Rate.pdf");
    expect(ibjaDate("29-Oct-26")).toBe("2026-10-29");
  });

  it("India's import duty: the duty the day's closing price carried, a Budget's change from the speech day", () => {
    expect(indiaGoldImportDuty("2023-04-17").toFixed()).toBe("0.15");
    expect(indiaGoldImportDuty("2024-11-20").toFixed()).toBe("0.06");
    expect(indiaGoldImportDuty("2026-10-29").toFixed()).toBe("0.15");
    // each change, the day before and the day of
    const at = (d: string) => indiaGoldImportDuty(d).toFixed();
    expect([at("2019-07-04"), at("2019-07-05")]).toEqual(["0.1", "0.125"]); // Budget 5 Jul 2019
    expect([at("2021-01-29"), at("2021-02-01")]).toEqual(["0.125", "0.1075"]); // Budget 1 Feb 2021: MCX closed down that day
    expect([at("2022-06-30"), at("2022-07-01")]).toEqual(["0.1075", "0.15"]); // notified 30 Jun, priced from 1 Jul
    expect([at("2024-07-22"), at("2024-07-23")]).toEqual(["0.15", "0.06"]); // Budget 23 Jul 2024: MCX fell 6% that day
    expect([at("2026-05-12"), at("2026-05-13")]).toEqual(["0.06", "0.15"]);
  });

  it("the gold source takes IBJA's rate where it is published and the landed international price elsewhere, at each purity", async () => {
    const src = createGoldSource({
      usdInr: () => D(88),
      fetchGcf: async () => [
        { date: "2026-10-27", price: D(4380), currency: "USD" },
        { date: "2026-10-28", price: D(4390), currency: "USD" },
      ],
      fetchIbja: async () => ({ rates: parseIbjaPdfLines(PDF_LINES.slice(0, 3)), skipped: [] }),
    });
    const mk = (gold: string) => ({ id: gold, kind: "gold_physical", name: gold, identifiers: { gold }, manualValued: false }) as unknown as Instrument;
    const r24 = await src.fetchDaily(mk("24k"), "2026-10-27", "2026-10-29", fakeHttp([]));
    const r22 = await src.fetchDaily(mk("22k"), "2026-10-27", "2026-10-29", fakeHttp([]));
    const at = (r: typeof r24, d: string) => r.points.find((p) => p.date === d)!.price.toFixed();
    // 27 October is not in the IBJA lines given: the landed price (4380 × 88 ÷ 31.1034768 × 0.999 × 1.15)
    expect(at(r24, "2026-10-27")).toBe(D(4380).times(88).div("31.1034768").times("0.999").toDecimalPlaces(2).times("1.15").toDecimalPlaces(2).toFixed());
    // 28 October is: IBJA's closing rate, at the instrument's purity
    expect([at(r24, "2026-10-28"), at(r22, "2026-10-28")]).toEqual(["14270.7", "13072"]);
    // today before the close: the opening rate
    expect(at(r24, "2026-10-29")).toBe("14214.4");
  });
});

describe("IBJA rows the reader does not trust", () => {
  const PAIRS_NO_SILVER = "28-Oct-26 121000 121500 120515 121013 110836 111294 90750 91125 70785 71078";

  it("reads a full day printed without the silver pair as AM / PM pairs, not as an opening row with the columns shifted", () => {
    const day = parseIbjaPdfLines([PAIRS_NO_SILVER]).get("2026-10-28")!;
    expect([day["999"]!.toFixed(), day["995"]!.toFixed(), day["916"]!.toFixed(), day["750"]!.toFixed(), day["585"]!.toFixed()]).toEqual(["12150", "12101.3", "11129.4", "9112.5", "7107.8"]);
  });

  it("skips, and says, a row with a count of figures it does not know (a partial row, an added platinum pair)", () => {
    const skipped: string[] = [];
    const r = parseIbjaPdfLines(["28-Oct-26 121000 121500 120515 121013 110836 111294 90750 91125 70785", "27-Oct-26 " + "142300 ".repeat(14).trim()], skipped);
    expect(r.size).toBe(0);
    expect(skipped).toEqual(["28 Oct 2026: 9 figures, a layout not known", "27 Oct 2026: 14 figures, a layout not known"]);
  });

  it("skips a day whose rates are not in the order of their purities, or whose close is far from its opening", () => {
    const skipped: string[] = [];
    // 916 and 750 swapped in an opening row
    const r = parseIbjaPdfLines(["29-Oct-26 142144 141575 106608 130204 83154 190497", "28-Oct-26 142300 162707 141730 142136 130347 130720 106725 107030 83246 83484"], skipped);
    expect(r.size).toBe(0);
    expect(skipped[0]).toBe("29 Oct 2026: 916 at ₹10,660.80 is not 916/999 of 999's ₹14,214.40");
    expect(skipped[1]).toBe("28 Oct 2026: opening and closing prices more than 12% apart");
    expect(saneIbjaDay({ "999": D("14270.7"), "916": D("13072") })).toBeNull();
  });

  it("the home page's cards and table are checked the same way", () => {
    const skipped: string[] = [];
    const r = parseIbjaHome("<div>999 Purity 14214 (1 Gram)</div><div>916 Purity 14100 (1 Gram)</div>", "2026-10-29", skipped);
    expect(r.size).toBe(0);
    expect(skipped[0]).toMatch(/^29 Oct 2026: 916 at ₹14,100 is not 916\/999 of 999's ₹14,214$/);
  });

  it("a day the page's table could not be trusted for and the PDF then read is not listed as skipped; one the PDF lacks still is, known by its day and not by reading the line", async () => {
    // the page's table prints 28 and 27 October with 916 and 750 swapped; the PDF carries 28 October in full
    const html = `<a href="../UploadedFiles/30DaysPdf/Pdf_1.pdf">Previous 30 Days</a>
      <tr><td>28/10/2026</td><td>142300</td><td>141730</td><td>106725</td><td>130347</td><td>83246</td></tr>
      <tr><td>27/10/2026</td><td>141082</td><td>140517</td><td>105812</td><td>129231</td><td>82533</td></tr>`;
    const http = fakeHttp([
      { match: "30DaysPdf", respond: () => ({ status: 200, text: async () => "", bytes: async () => new Uint8Array() }) },
      { match: "ibjarates.com", respond: () => ({ status: 200, text: async () => html }) },
    ]);
    const r = await fetchIbjaRates(http, "2026-10-29", async () => ["28-Oct-26 142300 142707 141730 142136 130347 130720 106725 107030 83246 83484"]);
    expect([...r.rates.keys()]).toEqual(["2026-10-28"]);
    expect(r.skipped).toEqual(["27 Oct 2026: 916 at ₹10,581.20 is not 916/999 of 999's ₹14,108.20"]);
    expect(r.pdfProblem).toBeUndefined();
  });

  const mk = (gold: string) => ({ id: gold, kind: "gold_physical", name: gold, identifiers: { gold }, manualValued: false }) as unknown as Instrument;
  // COMEX at which 999 landed with 15% duty is about IBJA's ₹12,150 a gram (the rows below)
  const gcf = async () => [
    { date: "2026-10-28", price: D(3740), currency: "USD" as const },
    { date: "2026-10-29", price: D(3740), currency: "USD" as const },
  ];

  it("writes every day IBJA still carries, before the window asked for too: a day estimated during an outage is corrected", async () => {
    const src = createGoldSource({
      usdInr: () => D(88),
      fetchGcf: gcf,
      fetchIbja: async () => ({ rates: parseIbjaPdfLines([PAIRS_NO_SILVER, "05-Sep-26 100000 100100 99600 99700 91600 91700 75000 75100 58500 58600"]), skipped: [] }),
    });
    // a refresh resuming from the latest stored date (29 October) still rewrites 28 October from IBJA; 5 September is past its 30 days
    const r = await src.fetchDaily(mk("24k"), "2026-10-29", "2026-10-29", fakeHttp([]));
    expect(r.points.map((p) => p.date)).toEqual(["2026-10-28", "2026-10-29"]);
    expect(r.points[0]!.price.toFixed()).toBe("12150");
    expect(r.notes).toBeUndefined();
  });

  it("says when IBJA could not be read, and which rows were skipped; the estimate stands for those days", async () => {
    const down = createGoldSource({ usdInr: () => D(88), fetchGcf: gcf, fetchIbja: async () => Promise.reject(new Error("IBJA: HTTP 503")) });
    const r1 = await down.fetchDaily(mk("24k"), "2026-10-29", "2026-10-29", fakeHttp([]));
    expect(r1.points).toHaveLength(1);
    expect(r1.notes).toEqual(["IBJA's prices could not be read (IBJA: HTTP 503): gold is at the estimate (international price with import duty) until a refresh reads them"]);
    const partial = createGoldSource({ usdInr: () => D(88), fetchGcf: gcf, fetchIbja: async () => ({ rates: new Map(), skipped: ["2026-10-28: 9 figures, a layout not known"] }) });
    const r2 = await partial.fetchDaily(mk("24k"), "2026-10-29", "2026-10-29", fakeHttp([]));
    expect(r2.notes).toEqual(["IBJA rows not read, so those days keep the estimate: 2026-10-28: 9 figures, a layout not known"]);
  });

  it("skips, and says, an IBJA day far from the international price landed with duty: a page printed per gram is not read as per 10 g", async () => {
    const perGram = "28-Oct-26 12100 12150 12051 12101 11084 11129 9075 9113 7079 7108";
    const src = createGoldSource({ usdInr: () => D(88), fetchGcf: gcf, fetchIbja: async () => ({ rates: parseIbjaPdfLines([perGram]), skipped: [] }) });
    const r = await src.fetchDaily(mk("24k"), "2026-10-28", "2026-10-29", fakeHttp([]));
    // 28 October keeps the estimate (about ₹12,157), not ₹1,215
    expect(r.points.find((p) => p.date === "2026-10-28")!.price.gt(12000)).toBe(true);
    expect(r.notes![0]).toBe("IBJA rows not read, so those days keep the estimate: 28 Oct 2026: 999 at ₹1,215 a gram is not within 15% of the international price landed with duty (₹12,156.50)");
  });

  it("says when an IBJA day could not be checked against the international price (no USD/INR rate stored for it)", async () => {
    const src = createGoldSource({ usdInr: (d) => (d >= "2026-10-29" ? D(88) : null), fetchGcf: gcf, fetchIbja: async () => ({ rates: parseIbjaPdfLines([PAIRS_NO_SILVER]), skipped: [] }) });
    const r = await src.fetchDaily(mk("24k"), "2026-10-29", "2026-10-29", fakeHttp([]));
    expect(r.points.map((p) => [p.date, p.price.toFixed()])).toContainEqual(["2026-10-28", "12150"]);
    expect(r.notes).toEqual(["IBJA's price for 1 day was taken without the check against the international price (no USD/INR exchange rate stored for it yet)"]);
  });
});
