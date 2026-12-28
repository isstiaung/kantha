// The picking rules of figures.ts, each on the readers' own synthetic fixtures, read through the real readers: a reader that
// moves a code, a topic or a table's prefix fails here, where the comparison would otherwise quietly lose the figure.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Dec } from "@/core/model/decimal";
import {
  INTEREST_TOPICS,
  ITR_ONLY,
  STATED_FIGURES,
  aisChallans,
  aisRefunds,
  aisReporters,
  aisTax,
  intimationEntries,
  intimationEntry,
  itrChallans,
  itrEntry,
  itrInterest,
  itrPresumptiveReceipts,
  itrTdsByGroup,
  tdsGroupOf,
  tdsGroupOfSection,
  tisEntry,
  tisInterest,
  tisReporters,
  type StatedFigureId,
} from "./figures";
import { taxDocReaderFor } from "./registry";
import type { TaxDoc } from "./types";

async function read(name: string): Promise<TaxDoc> {
  const input = { filename: name, bytes: new Uint8Array(readFileSync(join(process.cwd(), "fixtures", "tax", name))) };
  const reader = await taxDocReaderFor(input);
  if (!reader) throw new Error(`no reader for ${name}`);
  return reader.read(input);
}
const n = (d: Dec | null | undefined): string | null => (d === null || d === undefined ? null : d.toFixed());
const ids = Object.keys(STATED_FIGURES) as StatedFigureId[];
/** Every stated figure a return gives, by the comparison's name for it. */
const filed = (doc: TaxDoc) => Object.fromEntries(ids.map((id) => [id, n(itrEntry(doc, STATED_FIGURES[id].itr)?.amount)]));
/** Every stated figure an order gives: [as provided by the taxpayer, as computed]. */
const ordered = (doc: TaxDoc) => Object.fromEntries(ids.map((id) => [id, [n(intimationEntry(doc, STATED_FIGURES[id].topic, "filed")?.amount), n(intimationEntry(doc, STATED_FIGURES[id].topic, "computed")?.amount)]]));
const only = (doc: TaxDoc) => Object.fromEntries(Object.entries(ITR_ONLY).map(([id, code]) => [id, n(itrEntry(doc, code)?.amount)]));
const kinds = (f: { total: Dec; kinds: { topic: string; amount: Dec }[] } | null) => (f ? [f.total.toFixed(), ...f.kinds.map((k) => `${k.topic}=${k.amount.toFixed()}`)] : null);

describe("a return's figures, by code", () => {
  it("picks every figure of the computation from a return with schedules (JSON)", async () => {
    const doc = await read("itr_itr3_ay2022.json");
    expect(filed(doc)).toEqual({
      salary: "0",
      houseProperty: "159600",
      businessIncome: "1500000",
      gainsTotal: "161300",
      otherSources: "106760",
      grossTotalIncome: "1927660",
      deductions: "232000",
      totalIncome: "1695660",
      taxOnIncome: "327457",
      rebate: "0",
      surcharge: "0",
      cess: "13098",
      relief: "0",
      liability: "340555",
      interestAndFees: "2100",
      tds: "158240",
      tcs: "0",
      advanceTax: "350000",
      selfAssessmentTax: "80000",
      refund: "245590",
      taxPayable: "0",
    });
    expect(only(doc)).toEqual({ interest: "96660", dividends: "10100", gainsShort: "83600", gainsLong: "77700", gainsShortBeforeSetOff: "83600", gainsLongBeforeSetOff: "77700", paidWithUpdatedReturn: null });
  });

  it("picks the same figures from the older XML of a return with schedules", async () => {
    const itr2 = await read("itr_itr2_ay2019.xml");
    expect(filed(itr2)).toMatchObject({ houseProperty: "154000", businessIncome: null, gainsTotal: "32600", otherSources: "70620", grossTotalIncome: "257220", deductions: "147120", totalIncome: "110100", taxOnIncome: "20390", cess: "816", liability: "21206", tds: "6150", refund: "0", taxPayable: "15060" });
    expect(only(itr2)).toMatchObject({ interest: "70620", dividends: "0", gainsShort: "32600", gainsLong: "0" });
    const itr3 = await read("itr_itr3_ay2020.xml");
    expect(filed(itr3)).toMatchObject({ businessIncome: "1200000", gainsTotal: "48000", otherSources: "61160", grossTotalIncome: "1456160", totalIncome: "1290160", liability: "268353", tds: "120000", taxPayable: "148350" });
  });

  it("gives no interest, dividend or capital-gains figure for a form that has no such schedule", async () => {
    const itr1 = await read("itr_itr1_ay2017_revised.xml");
    expect(filed(itr1)).toMatchObject({ salary: "684000", businessIncome: null, gainsTotal: null, otherSources: "5236", grossTotalIncome: "689236", deductions: "175236", totalIncome: "514000", liability: "52942", tds: "58900", refund: "5960" });
    expect(only(itr1)).toEqual({ interest: null, dividends: null, gainsShort: null, gainsLong: null, gainsShortBeforeSetOff: null, gainsLongBeforeSetOff: null, paidWithUpdatedReturn: null });
    expect(itrInterest(itr1)).toBeNull();
    const itr4 = await read("itr_itr4_ay2017.xml");
    expect(filed(itr4)).toMatchObject({ businessIncome: "620000", gainsTotal: null, otherSources: "8412", totalIncome: "470000", tds: "124000", refund: "75590" });
    // a figure the form's year did not print is absent, not nil
    expect(filed(await read("itr_itr4_ay2018_belated.xml"))).toMatchObject({ interestAndFees: null, taxPayable: "20180", totalIncome: "1021130" });
  });

  it("takes total income from Part B-TI even where an updated return states it again", async () => {
    const doc = await read("itr_itr2_ay2025_updated.json");
    expect(doc.entries.filter((e) => e.topic === "income.total" && e.level === "total").length).toBeGreaterThan(1);
    expect(filed(doc)).toMatchObject({ totalIncome: "571880", gainsTotal: "165100", selfAssessmentTax: "15000", refund: "0", taxPayable: "5030" });
    expect(only(doc)).toMatchObject({ gainsShort: "62100", gainsLong: "103000", paidWithUpdatedReturn: "6288" });
  });

  it("is a return's rule only: another document has no such code", async () => {
    expect(itrEntry(await read("tis_2021_like.pdf"), STATED_FIGURES.totalIncome.itr)).toBeNull();
    expect(itrEntry(null, STATED_FIGURES.totalIncome.itr)).toBeNull();
  });

  it("gives interest as Schedule OS adds it up, with its kinds", async () => {
    expect(kinds(itrInterest(await read("itr_itr3_ay2022.json")))).toEqual(["96660", "interest.savings=14260", "interest.deposit=82400"]);
    expect(kinds(itrInterest(await read("itr_itr3_ay2020.xml")))).toEqual(["61160", "interest.savings=11240", "interest.deposit=46800", "interest.other=3120"]);
    expect(kinds(itrInterest(await read("itr_itr2_ay2023.json")))).toEqual(["139560", "interest.savings=16120", "interest.deposit=121300", "interest.refund=2140"]);
    expect(itrInterest(await read("itr_itr3_ay2022.json"))?.entry.code).toBe(ITR_ONLY.interest);
  });

  it("gives presumptive receipts as the section's whole gross figure, not the part that came through a bank", async () => {
    const receipts = itrPresumptiveReceipts(await read("itr_itr3_ay2026.json"));
    expect(receipts?.total.toFixed()).toBe("5400000");
    expect(receipts?.sections.map((s) => [s.section, s.amount.toFixed(), s.code])).toEqual([["44ADA", "5400000", "ScheduleBP.PersumptiveInc44ADA.GrsReceipt"]]);
    expect(itrPresumptiveReceipts(await read("itr_itr4_ay2017.xml"))?.total.toFixed()).toBe("1240000");
    expect(itrPresumptiveReceipts(await read("itr_itr2_ay2019.xml"))).toBeNull();
  });

  it("groups a return's TDS rows by the section each names", async () => {
    const byGroup = async (name: string) => {
      const r = itrTdsByGroup(await read(name));
      return r && { interest: n(r.byGroup.interest), dividend: n(r.byGroup.dividend), business: n(r.byGroup.business), other: n(r.byGroup.other), unsplit: n(r.unsplit) };
    };
    expect(await byGroup("itr_itr2_ay2025_updated.json")).toEqual({ interest: "16890", dividend: "1900", business: "0", other: "0", unsplit: "0" });
    expect(await byGroup("itr_itr3_ay2026.json")).toEqual({ interest: "19040", dividend: "0", business: "320000", other: "0", unsplit: "0" });
    // rows that name no section: the head settles business; what was on interest and what on dividends is not known
    expect(await byGroup("itr_itr3_ay2022.json")).toEqual({ interest: "0", dividend: "0", business: "150000", other: "8240", unsplit: "8240" });
    expect(await byGroup("itr_itr2_ay2024_revised.json")).toEqual({ interest: "0", dividend: "0", business: "0", other: "15690", unsplit: "15690" });
    // the salary table is salary, whatever it names
    expect(n(itrTdsByGroup(await read("itr_itr1_ay2017_revised.xml"))?.byGroup.salary)).toBe("58900");
  });

  it("reads a section as the utility writes it", () => {
    expect(["94A", "194A", "193", "194", "94K", "94J-A", "194J", "94C", "192", "194B", undefined].map((s) => tdsGroupOfSection(s, undefined))).toEqual(["interest", "interest", "interest", "dividend", "dividend", "business", "business", "business", "salary", "other", "other"]);
    expect([tdsGroupOfSection(undefined, "BP"), tdsGroupOfSection(undefined, "OS"), tdsGroupOfSection("94A", "BP")]).toEqual(["business", "other", "interest"]);
  });

  it("lists a return's own tax payments, those paid with an updated return too", async () => {
    const view = (doc: TaxDoc) => itrChallans(doc).map((c) => `${c.fy} ${c.topic} ${c.date} ${c.amount.toFixed()}`);
    expect(view(await read("itr_itr3_ay2022.json"))).toEqual(["2021 tax.advance 2021-12-10 150000", "2021 tax.advance 2022-03-08 200000", "2021 tax.selfAssessment 2022-07-21 80000"]);
    expect(view(await read("itr_itr2_ay2025_updated.json"))).toEqual(["2024 tax.selfAssessment 2026-07-20 6288", "2024 tax.advance 2024-09-11 40000", "2024 tax.advance 2025-03-05 35000", "2024 tax.selfAssessment 2025-08-20 15000"]);
    expect(view(await read("itr_itr2_ay2019.xml"))).toEqual([]);
  });
});

describe("a TIS's figures, by topic and basis", () => {
  it("adds up the categories of interest, each once", async () => {
    expect(kinds(tisInterest(await read("tis_2021_like.pdf")))).toEqual(["51390", "interest.savings=21725", "interest.deposit=29665"]);
    expect(kinds(tisInterest(await read("tis_2025_like.pdf")))).toEqual(["142867", "interest.savings=10562", "interest.deposit=79275", "interest.other=53030"]);
    expect(kinds(tisInterest(await read("tis_2025_like.pdf"), "accepted"))).toEqual(["142867", "interest.savings=10562", "interest.deposit=79275", "interest.other=53030"]);
    expect(tisInterest(await read("itr_itr3_ay2022.json"))).toBeNull();
  });

  it("picks a category's one total, processed or accepted", async () => {
    const doc = await read("tis_2023_like.pdf");
    expect((["dividend", "gains.sale", "business", "salary"] as const).map((t) => n(tisEntry(doc, t)?.amount))).toEqual(["10195", "39640", "420000", null]);
    const misread = await read("tis_misread_like.pdf");
    expect([n(tisEntry(misread, "dividend")?.amount), n(tisEntry(misread, "dividend", "accepted")?.amount)]).toEqual(["809", "709"]);
  });

  it("lists who reported a topic from the lines as processed, the names as printed", async () => {
    const doc = await read("tis_2021_like.pdf");
    expect(tisReporters(doc, INTEREST_TOPICS).map((r) => `${r.party} | ${r.code} | ${r.amount.toFixed()}`)).toEqual(["EXAMPLE BANK LIMITED | SFT-016 | 33015", "BETA EXAMPLE BANK LTD | SFT-016 | 16545", "THIRD EXAMPLE BANK | Section 194A | 1830"]);
    // the lines as processed come to the category's figure
    const sum = (rows: { amount: Dec }[]) => rows.reduce((acc, r) => acc + Number(r.amount.toFixed()), 0);
    expect(sum(tisReporters(doc, INTEREST_TOPICS))).toBe(51390);
    expect(sum(tisReporters(doc, ["dividend"]))).toBe(709);
    expect(tisReporters(doc, ["business"]).map((r) => [r.party, r.code, r.amount.toFixed()])).toEqual([["EXAMPLE VENTURES PRIVATE LIMITED", "Section 194J", "410000"]]);
  });
});

describe("an AIS's figures", () => {
  it("adds up the tax on the Active lines of Part B1, tax collected apart", async () => {
    const view = (t: ReturnType<typeof aisTax>) => t && { tds: n(t.tds), tcs: n(t.tcs), lines: t.lines, ...Object.fromEntries(Object.entries(t.byGroup).filter(([, v]) => !v.isZero()).map(([k, v]) => [k, n(v)])) };
    // an Inactive line of each kind is left out; the TCS on a remittance is not TDS
    expect(view(aisTax(await read("ais_2022_like.pdf")))).toEqual({ tds: "300", tcs: "2500", lines: 4, interest: "300" });
    expect(view(aisTax(await read("ais_2024_like.pdf")))).toEqual({ tds: "72700.1", tcs: "0", lines: 7, interest: "500.1", business: "65400", other: "6800" });
    expect(view(aisTax(await read("ais_empty_like.pdf")))).toEqual({ tds: "0", tcs: "0", lines: 0 });
    expect(aisTax(await read("tis_2021_like.pdf"))).toBeNull();
  });

  it("puts a line's tax under what its topic says it was deducted on", () => {
    expect((["interest.deposit", "interest.securities", "dividend", "business", "salary", "gains.sale", "other"] as const).map(tdsGroupOf)).toEqual(["interest", "interest", "dividend", "business", "salary", "other", "other"]);
  });

  it("lists every challan under the year it was paid for, whichever year's statement lists it", async () => {
    expect(aisChallans(await read("ais_2024_like.pdf")).map((c) => `${c.fy} ${c.topic} ${c.date} ${c.amount.toFixed()} ${c.label}`)).toEqual([
      "2024 tax.advance 2024-12-13 30000 Advance Tax",
      "2023 tax.selfAssessment 2024-07-18 12500 Self Assessment",
      "2021 tax.paid 2025-02-06 980 Outstanding Demand (Regular Assessment Tax) / TDS/ TCS Regular Assessment",
    ]);
    expect(aisChallans(await read("ais_2022_like.pdf"))).toEqual([]);
  });

  it("lists a refund under the year it was for", async () => {
    expect(aisRefunds(await read("ais_2022_like.pdf")).map((r) => `${r.fy} ${r.date} ${r.amount.toFixed()}`)).toEqual(["2021 2022-09-26 1230"]);
    expect(aisRefunds(await read("ais_2024_like.pdf"))).toEqual([]);
  });

  it("lists a topic's blocks with the tax on their Active lines, never added up", async () => {
    expect(aisReporters(await read("ais_2022_like.pdf"), INTEREST_TOPICS).map((r) => `${r.party} | ${r.code} | ${r.amount.toFixed()} | ${n(r.tax) ?? "-"}`)).toEqual([
      "EXAMPLE BANK LIMITED | SFT-016(TD) | 12000 | -",
      "EXAMPLE BANK LIMITED | TDS-194A | 3000 | 300",
      "EXAMPLE BANK LIMITED | SFT-016(SB) | 2345 | -",
      "EXAMPLE BANK LIMITED | SFT-016(RD) | 810 | -",
    ]);
  });
});

describe("an intimation's figures, by topic and place", () => {
  it("picks every figure of the computation whatever its row is numbered that year", async () => {
    const older = ordered(await read("intimation_2020_like.pdf"));
    expect(older).toMatchObject({ salary: ["350000", "350000"], houseProperty: ["84000", "84000"], businessIncome: [null, null], otherSources: ["12000", "12000"], grossTotalIncome: ["446000", "446000"], deductions: ["17500", "17500"], totalIncome: ["428500", "428500"], taxOnIncome: ["8925", "8925"], cess: ["357", "357"], liability: ["9282", "9282"], tds: ["9290", "9290"] });
    const newer = ordered(await read("intimation_2022_like.pdf"));
    expect(newer).toMatchObject({ businessIncome: ["640000", "640000"], gainsTotal: ["25000", "25000"], grossTotalIncome: ["816504", "816504"], deductions: ["50000", "50000"], totalIncome: ["766500", "781500"], taxOnIncome: ["64550", "66800"], cess: ["2582", "2672"], liability: ["67132", "69472"], interestAndFees: ["1210", "1150"], tds: ["64000", "64000"], advanceTax: ["20000", "20000"] });
    const latest = ordered(await read("intimation_2026_like.pdf"));
    expect(latest).toMatchObject({ salary: ["1800000", "1800000"], gainsTotal: ["60000", "60000"], totalIncome: ["1900000", "1900000"], taxOnIncome: ["219500", "219501"], liability: ["228280", "228281"], tds: ["250000", "250000"] });
  });

  it("takes the computation's own refund row over the short table at the head of an older order", async () => {
    const doc = await read("intimation_2020_like.pdf");
    expect(doc.entries.some((e) => e.code.startsWith("summary.") && e.topic === "tax.refund")).toBe(true);
    expect(intimationEntries(doc, "tax.refund", "computed").map((e) => [e.code.startsWith("summary."), e.amount.toFixed()])).toEqual([[false, "10"]]);
  });

  it("gives a refund's rows in the order printed: the first is before interest, the last is what is paid out", async () => {
    const doc = await read("intimation_2022_like.pdf");
    expect(intimationEntries(doc, "tax.refund", "computed").map((e) => e.amount.toFixed())).toEqual(["13378", "13645", "13650"]);
    expect([n(intimationEntry(doc, "tax.refund", "computed", "first")?.amount), n(intimationEntry(doc, "tax.refund", "computed")?.amount), n(intimationEntry(doc, "tax.refund", "filed")?.amount)]).toEqual(["13378", "13650", "15658"]);
    expect(n(intimationEntry(doc, "interest.refund", "computed")?.amount)).toBe("267");
    // an order on a revised return: a refund worked out, then adjusted away
    const revised = await read("intimation_revised_like.pdf");
    expect(intimationEntries(revised, "tax.refund", "computed").map((e) => e.amount.toFixed())).toEqual(["20", "20", "20", "0"]);
  });

  it("finds the tax payable of an order on an updated return in the table that order adds", async () => {
    const doc = await read("intimation_updated_like.pdf");
    expect(intimationEntries(doc, "tax.refund", "computed")).toEqual([]);
    expect(intimationEntries(doc, "tax.demand", "computed").map((e) => [e.code.startsWith("updated."), e.amount.toFixed()])).toEqual([[true, "425"], [true, "385"]]);
    expect(n(intimationEntry(doc, "tax.demand", "filed")?.amount)).toBe("0");
    // the computation's own rows are still the computation's
    expect(ordered(doc)).toMatchObject({ totalIncome: ["730000", "730000"], taxOnIncome: ["58500", "58498"], interestAndFees: ["2700", "3000"], selfAssessmentTax: ["45000", "45000"] });
  });

  it("gives nothing for another kind of document", async () => {
    expect(intimationEntry(await read("itr_itr3_ay2022.json"), "income.total", "computed")).toBeNull();
    expect(intimationEntries(null, "income.total", "computed")).toEqual([]);
  });
});
