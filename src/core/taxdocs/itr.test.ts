// A filed return as the e-filing portal gives it (JSON or XML). Fixtures are synthetic (scripts/fixtures/tax-itr.mjs): one
// return a form and a generation of its layout, each adding up as a real one does. The returns changed below are synthetic
// too: layouts and faults the fixtures do not hold.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ParseInput } from "@/core/importers/bespoke/types";
import { isUnreadNote } from "@/core/importers/folder";
import { D } from "@/core/model/decimal";
import { t } from "@/strings";
import { list, money } from "@/strings/format";
import { itrJson, itrXml, readItrTree, sectionOfCode, xmlReturnTree } from "./itr";
import { parseXml, xmlRootOf } from "./itrXml";
import { TAX_DOC_MIN_CONFIDENCE, taxDocReaderFor } from "./registry";
import type { TaxDoc, TaxDocEntry } from "./types";

const pathOf = (area: string, name: string) => join(process.cwd(), "fixtures", area, name);
const fixture = (name: string, area = "tax"): ParseInput => ({ filename: name, bytes: new Uint8Array(readFileSync(pathOf(area, name))) });
const textOf = (name: string) => readFileSync(pathOf("tax", name), "utf8");
const fileOf = (text: string, filename: string): ParseInput => ({ filename, bytes: new TextEncoder().encode(text) });
const rupees = (amount: number) => money(D(amount));

type Json = unknown;
const inside = (tree: Json, path: string): Json => (path === "" ? tree : path.split(".").reduce<Json>((n, key) => (n as Record<string, Json>)[key], tree));
/** Set (or with `undefined` remove) one field of a tree by its path; a row of a table is named by its place ("Rows.0.Amt"). */
function set(tree: Json, path: string, value: Json): void {
  const keys = path.split(".");
  const last = keys.pop()!;
  const holder = inside(tree, keys.join(".")) as Record<string, Json>;
  if (value === undefined) delete holder[last];
  else holder[last] = value;
}

/** A JSON fixture's form with fields changed: a return the portal could give and the fixtures do not hold. */
function changed(name: string, changes: Record<string, Json> | ((form: Json, tree: Json) => void)): ParseInput {
  const tree: Json = JSON.parse(textOf(name));
  const form = Object.values((tree as { ITR: Record<string, Json> }).ITR)[0];
  if (typeof changes === "function") changes(form, tree);
  else for (const [path, value] of Object.entries(changes)) set(form, path, value);
  return fileOf(JSON.stringify(tree), "changed.json");
}
/** An XML fixture with pieces of its text replaced. */
function changedXml(name: string, ...swaps: [from: string, to: string][]): ParseInput {
  let text = textOf(name);
  for (const [from, to] of swaps) {
    if (!text.includes(from)) throw new Error(`no "${from}" in ${name}`);
    text = text.replace(from, to);
  }
  return fileOf(text, "changed.xml");
}

async function read(input: ParseInput): Promise<TaxDoc> {
  const reader = await taxDocReaderFor(input);
  if (!reader) throw new Error(`no reader claims ${input.filename}`);
  return reader.read(input);
}
const checksOf = (input: ParseInput) => readItrTree(input.filename.endsWith(".xml") ? xmlReturnTree(input) : JSON.parse(new TextDecoder().decode(input.bytes))).checks;
const held = (doc: TaxDoc) => doc.warnings.filter(isUnreadNote);

const at = (doc: TaxDoc, code: string): TaxDocEntry[] => doc.entries.filter((e) => e.code === code);
const amounts = (doc: TaxDoc, code: string) => at(doc, code).map((e) => e.amount.toFixed());
/** The one figure at a code: its topic, level and amount. */
function figure(doc: TaxDoc, code: string): [string, string, string] {
  const found = at(doc, code);
  if (found.length !== 1) throw new Error(`${found.length} entries at ${code}`);
  return [found[0]!.topic, found[0]!.level, found[0]!.amount.toFixed()];
}

/** Who deducted TDS, in the fixtures whose table names them. */
const DEDUCTORS: Readonly<Record<string, string[]>> = {
  "itr_itr1_ay2017_revised.xml": ["EXAMPLE SOFTWARE PRIVATE LIMITED"],
  "itr_itr1_ay2019.xml": ["EXAMPLE TEXTILES LIMITED"],
  "itr_itr1_ay2023.json": ["EXAMPLE STATE PENSION OFFICE"],
  "itr_itr1_ay2025.json": ["EXAMPLE HOSPITALS LIMITED", "EXAMPLE DIAGNOSTICS LLP"],
  "itr_itr4_ay2017.xml": ["EXAMPLE CONSULTING LLP"],
  "itr_itr4_ay2018_belated.xml": ["EXAMPLE CONSULTING LLP"],
  "itr_itr4_ay2021.json": ["EXAMPLE CLINIC"],
  "itr_itr4_ay2024.json": ["EXAMPLE ARCHITECTS", "EXAMPLE STUDIO LLP"],
};
const FIXTURES = [
  // file, reader, FY, form, filing, regime, filed
  ["itr_itr1_ay2017_revised.xml", "itr_xml", 2016, "ITR-1", "revised", "old", "2017-10-23"],
  ["itr_itr4_ay2017.xml", "itr_xml", 2016, "ITR-4", "original", "old", "2017-07-14"],
  ["itr_itr4_ay2018_belated.xml", "itr_xml", 2017, "ITR-4", "belated", "old", "2018-12-17"],
  ["itr_itr1_ay2019.xml", "itr_xml", 2018, "ITR-1", "original", "old", "2019-08-02"],
  ["itr_itr2_ay2019.xml", "itr_xml", 2018, "ITR-2", "original", "old", "2019-07-16"],
  ["itr_itr3_ay2019.xml", "itr_xml", 2018, "ITR-3", "belated", "old", "2020-01-21"],
  ["itr_itr3_ay2020.xml", "itr_xml", 2019, "ITR-3", "original", "old", "2020-12-19"],
  ["itr_itr2_ay2021.json", "itr_json", 2020, "ITR-2", "original", "new", "2021-12-30"],
  ["itr_itr4_ay2021.json", "itr_json", 2020, "ITR-4", "original", "old", "2021-12-28"],
  ["itr_itr3_ay2022.json", "itr_json", 2021, "ITR-3", "original", "old", "2022-07-23"],
  ["itr_itr1_ay2023.json", "itr_json", 2022, "ITR-1", "belated", "old", "2023-11-04"],
  ["itr_itr2_ay2023.json", "itr_json", 2022, "ITR-2", "original", "old", "2023-07-18"],
  ["itr_itr2_ay2024_revised.json", "itr_json", 2023, "ITR-2", "revised", "new", "2024-12-17"],
  ["itr_itr3_ay2024.json", "itr_json", 2023, "ITR-3", "original", "old", "2024-07-30"],
  ["itr_itr4_ay2024.json", "itr_json", 2023, "ITR-4", "original", "new", "2024-07-29"],
  ["itr_itr1_ay2025.json", "itr_json", 2024, "ITR-1", "original", "new", "2025-09-09"],
  ["itr_itr2_ay2025_updated.json", "itr_json", 2024, "ITR-2", "updated", "new", "2026-05-19"],
  ["itr_itr3_ay2026.json", "itr_json", 2025, "ITR-3", "original", "old", "2026-07-08"],
] as const;

describe("a filed return: which file it is", () => {
  it.each(FIXTURES)("%s is claimed by %s alone and read whole", async (name, id, fy, form, filing, regime, filed) => {
    const input = fixture(name);
    expect(await itrJson.detect(input)).toBe(id === "itr_json" ? 0.95 : 0);
    expect(await itrXml.detect(input)).toBe(id === "itr_xml" ? 0.95 : 0);
    expect((await taxDocReaderFor(input))?.id).toBe(id);
    const doc = await read(input);
    expect([doc.kind, doc.fy, doc.form, doc.filing, doc.regime, doc.asOf]).toEqual(["itr", fy, form, filing, regime, filed]);
    expect(doc.warnings).toEqual([]);
    expect(doc.entries.every((e) => e.basis === "filed")).toBe(true);
    const checks = checksOf(input);
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks.map((c) => c.id)).toEqual(expect.arrayContaining(["heads add up", "gross total income less deductions is the total income", "taxes paid add up", "payable or refund follows", "every figure has a place"]));
  });

  it("is told by what the file holds, not by its name", async () => {
    expect((await taxDocReaderFor({ ...fixture("itr_itr3_ay2022.json"), filename: "notes.txt" }))?.id).toBe("itr_json");
    expect((await taxDocReaderFor({ ...fixture("itr_itr2_ay2019.xml"), filename: "download (3)" }))?.id).toBe("itr_xml");
    // a byte-order mark and blank lines before the first character
    expect(await itrJson.detect(fileOf(`\uFEFF\n  ${textOf("itr_itr2_ay2024_revised.json")}`, "a.json"))).toBe(0.95);
    expect(await itrXml.detect(fileOf(`\uFEFF${textOf("itr_itr1_ay2017_revised.xml")}`, "a.xml"))).toBe(0.95);
    // the department's XML with its root in "https"
    expect(await itrXml.detect(changedXml("itr_itr1_ay2017_revised.xml", ['xmlns:ITRETURN="http://incometaxindiaefiling.gov.in/main"', 'xmlns:ITRETURN="https://incometaxindiaefiling.gov.in/main"']))).toBe(0.95);
  });

  it("no other JSON or XML is a return, whatever it is called", async () => {
    const others: [string, string][] = [
      ["ITR3.json", '{"name":"kantha","version":"0.1.0","dependencies":{"decimal.js":"^10"}}'],
      ["itr.json", '{"ITR":"ITR3"}'],
      ["itr.json", '{"ITR":{"ITR3":"filed"}}'],
      ["itr.json", '{"ITR":{"Form":{"AssessmentYear":"2024"}}}'],
      ["itr.json", '{"ITR":{"ITR3":{"Amount":5}}}'],
      ["itr.json", '{"data":{"ITR":{"ITR3":{"CreationInfo":{}}}}}'],
      ["itr.json", '[{"ITR":{"ITR3":{"CreationInfo":{}}}}]'],
      ["itr.json", '{"ITR":{"ITR3":{"CreationInfo":{}'], // cut short
      ["ITR-3.xml", '<?xml version="1.0"?><ITR><ITR3><CreationInfo/></ITR3></ITR>'],
      ["ITR-3.xml", '<?xml version="1.0"?><r:ITR xmlns:r="http://example.com/main"><r:ITR3/></r:ITR>'],
      ["ITR-3.xml", '<?xml version="1.0"?><ITRETURN:Other xmlns:ITRETURN="http://incometaxindiaefiling.gov.in/main"/>'],
      ["statement.xml", '<?xml version="1.0" encoding="UTF-8"?><Statement xmlns="http://incometaxindiaefiling.gov.in/main"><Row>1</Row></Statement>'],
      ["page.xml", "<html><body>ITR</body></html>"],
      ["empty.json", ""],
    ];
    for (const [name, text] of others) {
      const input = fileOf(text, name);
      expect([name, text, await itrJson.detect(input), await itrXml.detect(input)]).toEqual([name, text, 0, 0]);
      expect(await taxDocReaderFor(input)).toBeNull();
    }
    // a statement, another tax document, a table: files of the app's other readers
    for (const other of [fixture("itr3-ay2026-27-v1.4-CSV_112A_and_115AD.csv"), fixture("tis_2021_like.pdf"), fixture("ais_2022_like.pdf")]) {
      expect(await itrJson.detect(other)).toBe(0);
      expect(await itrXml.detect(other)).toBe(0);
    }
    await expect(itrJson.read(fileOf('{"a":1}', "a.json"))).rejects.toThrow(t("imports.taxDocs.itr.notReturn"));
    await expect(itrXml.read(fileOf("<a/>", "a.xml"))).rejects.toThrow(t("imports.taxDocs.itr.notReturn"));
    expect(0.95).toBeGreaterThanOrEqual(TAX_DOC_MIN_CONFIDENCE);
  });

  it("a return with no assessment year is not read at all", async () => {
    await expect(read(changed("itr_itr3_ay2022.json", { "Form_ITR3.AssessmentYear": undefined }))).rejects.toThrow(t("imports.taxDocs.itr.noYear"));
    await expect(read(changed("itr_itr3_ay2022.json", { "Form_ITR3.AssessmentYear": "next" }))).rejects.toThrow(t("imports.taxDocs.itr.noYear"));
  });
});

describe("a filed return: the filing, the regime, the day", () => {
  const filingOf = async (status: Record<string, Json>) => (await read(changed("itr_itr3_ay2022.json", (form) => set(form, "PartA_GEN1.FilingStatus", status)))).filing;

  it("the section the return is filed under says which filing it is", async () => {
    expect(await filingOf({ ReturnFileSec: 11 })).toBe("original");
    expect(await filingOf({ ReturnFileSec: "12" })).toBe("belated");
    expect(await filingOf({ ReturnFileSec: 17 })).toBe("revised");
    expect(await filingOf({ ReturnFileSec: 21 })).toBe("updated");
    // in answer to a notice or an order
    for (const sec of [13, 14, 15, 16, 18, 19, 20]) expect(await filingOf({ ReturnFileSec: sec })).toBe("other");
    expect(await filingOf({ ReturnType: "R" })).toBe("revised");
    expect(await filingOf({ ReturnType: "O" })).toBe("original");
    expect(await filingOf({})).toBeUndefined();
  });

  it("the regime follows from what the filing status says, and is left unsaid where it does not say", async () => {
    const regimeOf = async (name: string, status: Record<string, Json>) => (await read(changed(name, (form) => set(form, "PartA_GEN1.FilingStatus", { ReturnFileSec: 11, ...status })))).regime;
    // the new regime as a choice (assessment years 2021-22 to 2023-24)
    expect(await regimeOf("itr_itr3_ay2022.json", { NewTaxRegime: "Y" })).toBe("new");
    expect(await regimeOf("itr_itr3_ay2022.json", { NewTaxRegime: "N" })).toBe("old");
    expect(await regimeOf("itr_itr3_ay2022.json", { NewTaxRegime: "N", OptingNewTaxRegime: 2 })).toBe("old");
    // the new regime as the rule: opted out of, or not
    expect(await regimeOf("itr_itr2_ay2024_revised.json", { OptOutNewTaxRegime: "Y" })).toBe("old");
    expect(await regimeOf("itr_itr2_ay2024_revised.json", { OptOutNewTaxRegime: "N" })).toBe("new");
    // a business's return asks after Form 10-IEA as well, in words of its own for assessment year 2025-26
    const of2025 = async (status: Record<string, Json>) =>
      (await read(changed("itr_itr3_ay2026.json", { "Form_ITR3.AssessmentYear": "2025", "PartA_GEN1.FilingStatus": { ReturnFileSec: 11, OptOutNewTaxRegime_Method: "NOT_OPTED_OUT", ...status } }))).regime;
    expect(await of2025({ OptOutNewTaxRegime_Form10IEA_AY24_25: "N", No_OptOutNewTaxReg: "Y" })).toBe("old");
    expect(await of2025({ OptOutNewTaxRegime_Form10IEA_AY24_25: "N", No_OptOutNewTaxReg: "N" })).toBe("new");
    expect(await regimeOf("itr_itr3_ay2026.json", { Form10IEAEarlierAYOldRegime: "N", F10IEACurrAYOldRegime: "N" })).toBe("new");
    // opted out in an earlier year: whether that goes on is not among the answers the app knows
    expect(await of2025({ OptOutNewTaxRegime_Form10IEA_AY24_25: "Y" })).toBeUndefined();
    expect(await regimeOf("itr_itr3_ay2026.json", { Form10IEAEarlierAYOldRegime: "Y", F10IEACurrAYOldRegime: "N" })).toBeUndefined();
    // nothing said: one regime only before financial year 2020-21, unsaid after
    expect(await regimeOf("itr_itr2_ay2024_revised.json", {})).toBeUndefined();
    expect((await read(fixture("itr_itr2_ay2019.xml"))).regime).toBe("old");
  });

  it("the day filed is the verification's, else the day the file was made", async () => {
    expect((await read(changed("itr_itr3_ay2022.json", { "Verification.Date": "2022-07-26" }))).asOf).toBe("2022-07-26");
    expect((await read(fixture("itr_itr3_ay2022.json"))).asOf).toBe("2022-07-23");
    expect((await read(changed("itr_itr3_ay2022.json", { "CreationInfo.JSONCreationDate": undefined }))).asOf).toBeNull();
  });
});

describe("a filed return: ITR-3 and ITR-2 as JSON", () => {
  it("the computation: heads, gross total income, deductions, total income", async () => {
    const doc = await read(fixture("itr_itr3_ay2022.json"));
    expect(figure(doc, "PartB-TI.Salaries")).toEqual(["salary", "total", "0"]);
    expect(figure(doc, "PartB-TI.IncomeFromHP")).toEqual(["houseProperty", "total", "159600"]);
    expect(figure(doc, "PartB-TI.TotProfBusGain")).toEqual(["business", "total", "1500000"]);
    expect(figure(doc, "PartB-TI.TotalShortTerm")).toEqual(["gains.shortTerm", "total", "83600"]);
    expect(figure(doc, "PartB-TI.TotalLongTerm")).toEqual(["gains.longTerm", "total", "77700"]);
    expect(figure(doc, "PartB-TI.TotalCapGains")).toEqual(["gains.total", "total", "161300"]);
    expect(figure(doc, "PartB-TI.TotIncFromOS")).toEqual(["otherSources", "total", "106760"]);
    expect(figure(doc, "PartB-TI.TotalTI")).toEqual(["other", "total", "1927660"]);
    expect(figure(doc, "PartB-TI.CurrentYearLoss")).toEqual(["losses.setOff", "total", "0"]);
    expect(figure(doc, "PartB-TI.GrossTotalIncome")).toEqual(["income.gross", "total", "1927660"]);
    expect(figure(doc, "PartB-TI.TotDeductUndSchVIA")).toEqual(["deductions", "total", "232000"]);
    expect(figure(doc, "PartB-TI.TotalIncome")).toEqual(["income.total", "total", "1695660"]);
    expect(figure(doc, "PartB-TI.IncChargeableTaxSplRates")).toEqual(["income.special", "total", "155800"]);
    expect(figure(doc, "PartB-TI.AggregateIncome")).toEqual(["income.slab", "total", "1539860"]);
    // by the rate a gain is taxed at
    expect(at(doc, "PartB-TI.ShortTerm15Per").map((e) => [e.level, e.amount.toFixed(), e.detail])).toEqual([["item", "78100", { rate: "15%" }]]);
    expect(at(doc, "PartB-TI.ShortTermAppRate").map((e) => [e.amount.toFixed(), e.detail])).toEqual([["5500", { rate: "slab" }]]);
    expect(at(doc, "PartB-TI.LongTerm10Per").map((e) => [e.amount.toFixed(), e.detail])).toEqual([["77700", { rate: "10%" }]]);
    // a rate with nothing under it is not a line
    expect(at(doc, "PartB-TI.ShortTerm30Per")).toEqual([]);
  });

  it("the tax: on income, cess, interest by section, taxes paid, the refund", async () => {
    const doc = await read(fixture("itr_itr3_ay2022.json"));
    expect(figure(doc, "PartB-TTI.TaxAtNormalRatesOnAggrInc")).toEqual(["tax.onIncome", "item", "307972"]);
    expect(figure(doc, "PartB-TTI.TaxAtSpecialRates")).toEqual(["tax.onIncome", "item", "19485"]);
    expect(figure(doc, "PartB-TTI.TaxPayableOnTotInc")).toEqual(["tax.onIncome", "total", "327457"]);
    expect(figure(doc, "PartB-TTI.Rebate87A")).toEqual(["tax.rebate", "total", "0"]);
    expect(figure(doc, "PartB-TTI.TotalSurcharge")).toEqual(["tax.surcharge", "total", "0"]);
    expect(figure(doc, "PartB-TTI.EducationCess")).toEqual(["tax.cess", "total", "13098"]);
    expect(figure(doc, "PartB-TTI.TotTaxRelief")).toEqual(["tax.relief", "total", "0"]);
    expect(figure(doc, "PartB-TTI.NetTaxLiability")).toEqual(["tax.liability", "total", "340555"]);
    expect(at(doc, "PartB-TTI.IntrstPayUs234B").map((e) => [e.topic, e.level, e.amount.toFixed(), e.detail])).toEqual([["tax.interest", "item", "1240", { section: "234B" }]]);
    expect(at(doc, "PartB-TTI.IntrstPayUs234C").map((e) => [e.amount.toFixed(), e.detail])).toEqual([["860", { section: "234C" }]]);
    expect(at(doc, "PartB-TTI.IntrstPayUs234A")).toEqual([]);
    expect(figure(doc, "PartB-TTI.TotalIntrstPay")).toEqual(["tax.interest", "total", "2100"]);
    expect(figure(doc, "PartB-TTI.AggregateTaxInterestLiability")).toEqual(["other", "total", "342655"]);
    expect(figure(doc, "PartB-TTI.AdvanceTax")).toEqual(["tax.advance", "total", "350000"]);
    expect(figure(doc, "PartB-TTI.TDS")).toEqual(["tax.tds", "total", "158240"]);
    expect(figure(doc, "PartB-TTI.TCS")).toEqual(["tax.tcs", "total", "0"]);
    expect(figure(doc, "PartB-TTI.SelfAssessmentTax")).toEqual(["tax.selfAssessment", "total", "80000"]);
    expect(figure(doc, "PartB-TTI.TotalTaxesPaid")).toEqual(["tax.paid", "total", "588240"]);
    expect(figure(doc, "PartB-TTI.BalTaxPayable")).toEqual(["tax.demand", "total", "0"]);
    expect(figure(doc, "PartB-TTI.RefundDue")).toEqual(["tax.refund", "total", "245590"]);
  });

  it("each TDS row with its income and tax and no TAN; each tax payment with its day, advance tax up to 31 Mar", async () => {
    const doc = await read(fixture("itr_itr3_ay2022.json"));
    expect(at(doc, "ScheduleTDS2.TDSOthThanSalaryDtls").map((e) => [e.topic, e.level, e.party, e.amount.toFixed(), e.tax?.toFixed(), e.detail])).toEqual([
      ["tax.tds", "item", undefined, "82400", "8240", { claimed: "8240", head: "OS" }],
      ["tax.tds", "item", undefined, "1500000", "150000", { claimed: "150000", head: "BP" }],
    ]);
    expect(figure(doc, "ScheduleTDS2.TotalTDSonOthThanSals")).toEqual(["tax.tds", "total", "158240"]);
    expect(figure(doc, "ScheduleTDS3.TotalTDS3OnOthThanSal")).toEqual(["tax.tds", "total", "0"]);
    expect(figure(doc, "ScheduleTCS.TotalSchTCS")).toEqual(["tax.tcs", "total", "0"]);
    expect(at(doc, "ScheduleIT.TaxPayment").map((e) => [e.topic, e.level, e.date, e.amount.toFixed(), e.detail])).toEqual([
      ["tax.advance", "item", "2021-12-10", "150000", undefined],
      ["tax.advance", "item", "2022-03-08", "200000", undefined],
      ["tax.selfAssessment", "item", "2022-07-21", "80000", undefined],
    ]);
    expect(figure(doc, "ScheduleIT.TotalTaxPayments")).toEqual(["tax.paid", "total", "430000"]);
    // a payment on 31 Mar is the year's advance tax; one with no day is a tax payment and no more
    const edge = await read(changed("itr_itr3_ay2022.json", { "ScheduleIT.TaxPayment.1.DateDep": "2022-03-31", "ScheduleIT.TaxPayment.2.DateDep": "" }));
    expect(at(edge, "ScheduleIT.TaxPayment").map((e) => [e.topic, e.date])).toEqual([
      ["tax.advance", "2021-12-10"],
      ["tax.advance", "2022-03-31"],
      ["tax.paid", undefined],
    ]);
  });

  it("a TDS row on a property's sale or rent is read without the other side's PAN", async () => {
    const doc = await read(
      changed("itr_itr3_ay2022.json", {
        ScheduleTDS3: { TDS3Details: [{ TDSCreditName: "S", PANofTenant: "ABCDE1234F", TaxDeductCreditDtls: { TaxDeductedOwnHands: 5000, TaxClaimedOwnHands: 5000 }, GrossAmount: 500000, HeadOfIncome: "CG", AmtCarriedFwd: 0 }], TotalTDS3OnOthThanSal: 5000 },
        "PartB_TTI.TaxPaid.TaxesPaid.TDS": 163240,
        "PartB_TTI.TaxPaid.TaxesPaid.TotalTaxesPaid": 593240,
        "PartB_TTI.Refund.RefundDue": 250590,
      }),
    );
    expect(doc.warnings).toEqual([]);
    expect(at(doc, "ScheduleTDS3.TDS3Details").map((e) => [e.amount.toFixed(), e.tax?.toFixed(), e.party, e.detail])).toEqual([["500000", "5000", undefined, { claimed: "5000", head: "CG" }]]);
    expect(JSON.stringify(doc)).not.toContain("ABCDE1234F");
  });

  it("house property, business and other sources: the schedule's total and its lines", async () => {
    const doc = await read(fixture("itr_itr3_ay2022.json"));
    expect(at(doc, "ScheduleHP.IncomeOfHP").map((e) => [e.topic, e.level, e.amount.toFixed(), e.detail])).toEqual([["houseProperty", "item", "159600", { property: "1", letOut: "Y", share: "100", annualValue: "240000", localTaxes: "12000" }]]);
    expect(at(doc, "ScheduleHP.AnnualLetableValue").map((e) => [e.topic, e.amount.toFixed()])).toEqual([["rent", "240000"]]);
    expect(figure(doc, "ScheduleHP.TotalIncomeChargeableUnHP")).toEqual(["houseProperty", "total", "159600"]);
    expect(figure(doc, "ScheduleBP.IncChrgUnHdProftGain")).toEqual(["business", "total", "1500000"]);
    expect(at(doc, "ScheduleBP.PersumptiveInc44ADA.GrsReceipt").map((e) => [e.level, e.amount.toFixed(), e.detail])).toEqual([["item", "3000000", { section: "44ADA" }]]);
    expect(at(doc, "ScheduleBP.PersumptiveInc44ADA.TotPersumptiveInc44ADA").map((e) => [e.level, e.amount.toFixed()])).toEqual([["total", "1500000"]]);
    // interest by its kind; what the kinds add up to is a line of the head
    expect(figure(doc, "ScheduleOS.IntrstFrmSavingBank")).toEqual(["interest.savings", "item", "14260"]);
    expect(figure(doc, "ScheduleOS.IntrstFrmTermDeposit")).toEqual(["interest.deposit", "item", "82400"]);
    expect(at(doc, "ScheduleOS.IntrstFrmIncmTaxRefund")).toEqual([]);
    expect(figure(doc, "ScheduleOS.InterestGross")).toEqual(["otherSources", "item", "96660"]);
    expect(figure(doc, "ScheduleOS.DividendGross")).toEqual(["dividend", "total", "10100"]);
    expect(at(doc, "ScheduleOS.DividendIncUs115BBDA").map((e) => [e.topic, e.level, e.amount.toFixed(), e.detail])).toEqual([
      ["dividend", "item", "3200", { period: "1" }],
      ["dividend", "item", "5100", { period: "3" }],
      ["dividend", "item", "1800", { period: "5" }],
    ]);
    expect(figure(doc, "ScheduleOS.GrossIncChrgblTaxAtAppRate")).toEqual(["otherSources", "total", "106760"]);
    expect(figure(doc, "ScheduleOS.IncChargeable")).toEqual(["otherSources", "total", "106760"]);
    // a let-out property alone has rent: a self-occupied one states an annual value of nil
    const own = await read(changed("itr_itr3_ay2022.json", { "ScheduleHP.PropertyDetails.0.ifLetOut": "N" }));
    expect(at(own, "ScheduleHP.AnnualLetableValue")).toEqual([]);
  });

  it("capital gains: each block of Schedule CG by its section, and Schedule 112A row by row", async () => {
    const doc = await read(fixture("itr_itr3_ay2022.json"));
    expect(at(doc, "ScheduleCG.ShortTerm.EquityMFonSTT").map((e) => [e.topic, e.level, e.amount.toFixed(), e.detail])).toEqual([["gains.shortTerm", "item", "78100", { part: "EquityMFonSTT", section: "111A", sectionCode: "1A", saleValue: "520000", deductions: "441900" }]]);
    expect(at(doc, "ScheduleCG.ShortTerm.SaleOnOtherAssets").map((e) => [e.amount.toFixed(), e.detail])).toEqual([["5500", { part: "SaleOnOtherAssets", saleValue: "96000", deductions: "90500" }]]);
    expect(at(doc, "ScheduleCG.LongTerm.SaleOfEquityShareUs112A").map((e) => [e.topic, e.amount.toFixed(), e.detail])).toEqual([["gains.longTerm", "77700", { part: "SaleOfEquityShareUs112A", section: "112A" }]]);
    expect(figure(doc, "ScheduleCG.TotalSTCG")).toEqual(["gains.shortTerm", "total", "83600"]);
    expect(figure(doc, "ScheduleCG.TotalLTCG")).toEqual(["gains.longTerm", "total", "77700"]);
    expect(figure(doc, "ScheduleCG.TotScheduleCGFor23")).toEqual(["gains.total", "total", "161300"]);
    expect(at(doc, "ScheduleCG.AccruOrRecOfCG.ShortTermUnder15Per").map((e) => [e.amount.toFixed(), e.detail])).toEqual([
      ["39050", { rate: "15%", period: "2" }],
      ["39050", { rate: "15%", period: "4" }],
    ]);
    expect(at(doc, "Schedule112A.Balance").map((e) => [e.topic, e.level, e.amount.toFixed(), e.detail])).toEqual([
      ["gains.longTerm", "item", "70000", { section: "112A", isin: "INE000A01001", security: "EXAMPLE INDUSTRIES LIMITED", acquired: "AE", saleValue: "250000", cost: "180000", costTaken: "180000", deductions: "180000" }],
      // bought before 1 Feb 2018: the cost taken is the 31 Jan 2018 value, where that is higher than the cost and lower than the sale value
      ["gains.longTerm", "item", "19700", { section: "112A", isin: "INE000B01002", security: "EXAMPLE BANK LIMITED", acquired: "BE", saleValue: "140000", cost: "90000.5", costTaken: "120000", lowerOfFmvAndSale: "120000", fmv31Jan2018: "120000", expenses: "300", deductions: "120300" }],
      ["gains.longTerm", "item", "-12000", { section: "112A", isin: "INF000C01003", security: "EXAMPLE EQUITY FUND - DIRECT GROWTH", acquired: "AE", saleValue: "60000", cost: "72000", costTaken: "72000", deductions: "72000" }],
    ]);
    expect(at(doc, "Schedule112A.Balance112A").map((e) => [e.level, e.amount.toFixed(), e.detail?.saleValue, e.detail?.cost])).toEqual([["total", "77700", "450000", "342000.5"]]);
    expect(figure(doc, "Schedule115AD.Balance115AD")).toEqual(["gains.longTerm", "total", "0"]);
    // a row with its quantity and price
    const y2024 = await read(fixture("itr_itr2_ay2024_revised.json"));
    expect(at(y2024, "Schedule112A.Balance")[0]!.detail).toMatchObject({ quantity: "100", salePrice: "3100", saleValue: "310000", expenses: "520" });
  });

  it("deductions by section as the return allows them, with what was claimed where that differs; income at special rates by section", async () => {
    const doc = await read(fixture("itr_itr3_ay2022.json"));
    expect(doc.entries.filter((e) => e.code.startsWith("ScheduleVIA.")).map((e) => [e.code, e.level, e.amount.toFixed(), e.detail])).toEqual([
      ["ScheduleVIA.Section80C", "item", "150000", { section: "80C" }],
      ["ScheduleVIA.Section80CCD1B", "item", "50000", { section: "80CCD1B" }],
      ["ScheduleVIA.Section80D", "item", "22000", { section: "80D" }],
      ["ScheduleVIA.Section80TTA", "item", "10000", { section: "80TTA", claimed: "14260" }],
      ["ScheduleVIA.TotPartBchapterVIA", "total", "232000", undefined],
      ["ScheduleVIA.TotalChapVIADeductions", "total", "232000", undefined],
    ]);
    expect(at(doc, "ScheduleSI.SplRateInc").map((e) => [e.topic, e.amount.toFixed(), e.detail])).toEqual([
      ["income.special", "78100", { section: "111A", sectionCode: "1A", rate: "15%", taxOnIt: "11715" }],
      ["income.special", "77700", { section: "112A", sectionCode: "2A", rate: "10%", taxOnIt: "7770" }],
    ]);
    expect(figure(doc, "ScheduleSI.TotSplRateInc")).toEqual(["income.special", "total", "155800"]);
    expect(figure(doc, "ScheduleSI.TotSplRateIncTax")).toEqual(["tax.onIncome", "total", "19485"]);
    // the latest returns list the sections only as claimed
    const y2026 = await read(fixture("itr_itr3_ay2026.json"));
    expect(y2026.entries.filter((e) => e.code.startsWith("ScheduleVIA.")).map((e) => [e.code, e.level, e.amount.toFixed(), e.detail])).toEqual([
      ["ScheduleVIA.Section80C", "item", "150000", { section: "80C", figure: "claimed" }],
      ["ScheduleVIA.Section80D", "item", "25000", { section: "80D", figure: "claimed" }],
      ["ScheduleVIA.Section80TTA", "item", "24100", { section: "80TTA", figure: "claimed" }],
      ["ScheduleVIA.TotPartBchapterVIA", "total", "185000", undefined],
      ["ScheduleVIA.TotalChapVIADeductions", "total", "185000", undefined],
    ]);
  });

  it("a schedule the app has no name for: kept as other, under the form's own names", async () => {
    const doc = await read(
      changed("itr_itr3_ay2026.json", {
        ScheduleSample: {
          SampleDtls: [
            { NameOfHolder: "FIRST SAMPLE", AsOnFirstDay: 412000, Added: 36000, AsOnLastDay: 448000 },
            { NameOfHolder: "SECOND SAMPLE", AsOnFirstDay: 95000, Added: 0, AsOnLastDay: 95000 },
          ],
          TotalAsOnLastDay: 543000,
        },
      }),
    );
    expect(at(doc, "ScheduleSample.AsOnLastDay").map((e) => [e.topic, e.level, e.label, e.amount.toFixed(), e.detail])).toEqual([
      ["other", "item", "AsOnLastDay", "448000", { AsOnFirstDay: "412000", Added: "36000" }],
      ["other", "item", "AsOnLastDay", "95000", { AsOnFirstDay: "95000" }],
    ]);
    expect(figure(doc, "ScheduleSample.TotalAsOnLastDay")).toEqual(["other", "total", "543000"]);
  });

  it("a row the app has no name for under a head of income: kept as other and counted in the head's total", async () => {
    for (const [head, part, total] of [
      ["ProfBusGain", "ProfGainNoSpecBus", "TotProfBusGain"],
      ["CapGain", "ShortTermLongTermTotal", "TotalCapGains"],
      ["IncFromOS", "OtherSrcThanOwnRaceHorse", "TotIncFromOS"],
    ] as const) {
      const one = Number(figure(await read(fixture("itr_itr3_ay2024.json")), `PartB-TI.${total}`)[2]);
      const doc = await read(changed("itr_itr3_ay2024.json", { [`PartB-TI.${head}.${part}`]: one - 4000, [`PartB-TI.${head}.SampleRow`]: 4000 }));
      expect([head, doc.warnings]).toEqual([head, []]);
      expect(at(doc, "PartB-TI.SampleRow").map((e) => [e.topic, e.level, e.amount.toFixed(), e.detail])).toEqual([["other", "total", "4000", { head }]]);
    }
  });

  it("a refund's interest is its own kind, and a row of Schedule TCS that states no amount is no line", async () => {
    const doc = await read(fixture("itr_itr2_ay2023.json"));
    expect(figure(doc, "ScheduleOS.IntrstFrmIncmTaxRefund")).toEqual(["interest.refund", "item", "2140"]);
    expect(at(doc, "ScheduleTCS.TCS")).toEqual([]);
  });

  it("an updated return: the total income before and after, what was payable, the additional tax and the payment made with it", async () => {
    const doc = await read(fixture("itr_itr2_ay2025_updated.json"));
    // what the return leaves payable is what Part B-ATI starts from
    expect(figure(doc, "PartB-TTI.BalTaxPayable")).toEqual(["tax.demand", "total", "5030"]);
    expect(doc.entries.filter((e) => e.code.startsWith("PartB-ATI.")).map((e) => [e.code, e.topic, e.level, e.amount.toFixed(), e.date])).toEqual([
      ["PartB-ATI.LatestTotInc", "income.total", "total", "541380", undefined],
      ["PartB-ATI.UpdatedTotInc", "income.total", "total", "571880", undefined],
      ["PartB-ATI.ScheduleIT1.TaxPayment", "tax.selfAssessment", "item", "6288", "2026-07-20"],
      ["PartB-ATI.ScheduleIT1.Total", "tax.selfAssessment", "total", "6288", undefined],
      ["PartB-ATI.AmtPayable", "other", "total", "5030", undefined],
      ["PartB-ATI.AggrLiabilityNoRefund", "other", "total", "5030", undefined],
      ["PartB-ATI.AddtnlIncTax", "other", "total", "1258", undefined],
      ["PartB-ATI.NetPayable", "other", "total", "6288", undefined],
      ["PartB-ATI.TaxUS140B", "other", "total", "6288", undefined],
    ]);
  });

  it("a loss of the year carried forward, and trading done without books", async () => {
    const doc = await read(fixture("itr_itr3_ay2022.json"));
    expect(figure(doc, "PartB-TI.LossesOfCurrentYearCarriedFwd")).toEqual(["losses.carried", "total", "71400"]);
    expect(doc.entries.filter((e) => e.code.startsWith("PartA-PL.")).map((e) => [e.code, e.topic, e.amount.toFixed()])).toEqual([
      ["PartA-PL.TurnverFrmSpecActivity", "business", "184000"],
      ["PartA-PL.GrossProfit", "business", "-62000"],
      ["PartA-PL.Expenditure", "business", "9400"],
      ["PartA-PL.NetIncomeFrmSpecActivity", "business", "-71400"],
    ]);
    expect(doc.entries.filter((e) => e.code.startsWith("ScheduleCFL.")).map((e) => [e.code, e.topic, e.level, e.amount.toFixed(), e.detail])).toEqual([
      ["ScheduleCFL.CurrentAYloss.LossFrmSpecBusCF", "losses.carried", "total", "71400", { row: "CurrentAYloss" }],
      ["ScheduleCFL.TotalLossCFSummary.LossFrmSpecBusCF", "losses.carried", "total", "71400", { row: "TotalLossCFSummary" }],
    ]);
    // a later year: the loss brought forward, a year a row
    const next = await read(fixture("itr_itr3_ay2026.json"));
    expect(next.entries.filter((e) => e.code.startsWith("ScheduleCFL.")).map((e) => [e.code, e.level, e.amount.toFixed(), e.detail])).toEqual([
      ["ScheduleCFL.LossCFCurrentAssmntYear2022.LossFrmSpecBusCF", "item", "71400", { row: "LossCFCurrentAssmntYear2022", filedOn: "2022-07-23" }],
      ["ScheduleCFL.TotalOfBFLossesEarlierYrs.LossFrmSpecBusCF", "total", "71400", { row: "TotalOfBFLossesEarlierYrs" }],
      ["ScheduleCFL.TotalLossCFSummary.LossFrmSpecBusCF", "total", "71400", { row: "TotalLossCFSummary" }],
    ]);
  });

  it("exempt income: the schedule's total and its lines", async () => {
    const doc = await read(fixture("itr_itr2_ay2024_revised.json"));
    expect(figure(doc, "ScheduleEI.TotalExemptInc")).toEqual(["exempt", "total", "12400"]);
    expect(figure(doc, "ScheduleEI.InterestInc")).toEqual(["exempt", "item", "12400"]);
  });

  it("sales split at 23 Jul 2024: a block's own total is read, never its two parts beside it", async () => {
    const doc = await read(fixture("itr_itr2_ay2025_updated.json"));
    expect(at(doc, "ScheduleCG.ShortTerm.EquityMFonSTT").map((e) => [e.label, e.amount.toFixed(), e.detail])).toEqual([["TotalCapGainonassets", "62100", { part: "EquityMFonSTT", section: "111A", sectionCode: "1A" }]]);
    expect(at(doc, "PartB-TI.ShortTerm20Per").map((e) => [e.amount.toFixed(), e.detail])).toEqual([["62100", { rate: "20%" }]]);
    expect(at(doc, "PartB-TI.LongTerm12_5Per").map((e) => [e.amount.toFixed(), e.detail])).toEqual([["103000", { rate: "12.5%" }]]);
    expect(at(doc, "ScheduleCG.AccruOrRecOfCG.LongTermUnder12_5Per").map((e) => e.detail)).toEqual([
      { rate: "12.5%", period: "2" },
      { rate: "12.5%", period: "4" },
    ]);
    expect(at(doc, "Schedule112A.Balance").map((e) => [e.amount.toFixed(), e.detail?.acquired, e.detail?.transferred])).toEqual([
      ["90000", "AE", "BE"],
      ["25000", "AE", "AE"],
      ["-12000", "AE", "AE"],
    ]);
    expect(at(doc, "Schedule112A.Balance112A")[0]!.detail).toMatchObject({ gainBefore23Jul2024: "90000", gainAfter23Jul2024: "13000", gainOfBoth: "103000" });
    expect(at(doc, "ScheduleTDS2.TDSOthThanSalaryDtls").map((e) => e.detail?.section)).toEqual(["94A", "194"]);
    // a row of other income: its amount, not what was typed as its nature
    expect(at(doc, "ScheduleOS.OthersInc.OthAmount").map((e) => [e.topic, e.amount.toFixed(), e.detail])).toEqual([["otherSources", "4200", undefined]]);
    expect(JSON.stringify(doc)).not.toContain("society");
  });

  it("Schedule TCS in its latest shape; Schedule FA only as value figures and a count of rows", async () => {
    const doc = await read(fixture("itr_itr3_ay2026.json"));
    expect(at(doc, "ScheduleTCS.TCS").map((e) => [e.topic, e.level, e.amount.toFixed(), e.tax?.toFixed(), e.detail])).toEqual([
      ["tax.tcs", "item", "0", "5000", { claimed: "5000" }],
      ["tax.tcs", "item", "0", "2400", { claimed: "2400" }],
    ]);
    expect(figure(doc, "ScheduleTCS.TotalSchTCS")).toEqual(["tax.tcs", "total", "7400"]);
    expect(doc.entries.filter((e) => e.code.startsWith("ScheduleFA.")).map((e) => [e.topic, e.level, e.code, e.amount.toFixed(), e.detail])).toEqual([
      ["other", "item", "ScheduleFA.DtlsForeignEquityDebtInterest.InitialValOfInvstmnt", "210000", { schedule: "FA", table: "DtlsForeignEquityDebtInterest", row: "1", rows: "2" }],
      ["other", "item", "ScheduleFA.DtlsForeignEquityDebtInterest.PeakBalanceDuringPeriod", "286000", { schedule: "FA", table: "DtlsForeignEquityDebtInterest", row: "1", rows: "2" }],
      ["other", "item", "ScheduleFA.DtlsForeignEquityDebtInterest.ClosingBalance", "274000", { schedule: "FA", table: "DtlsForeignEquityDebtInterest", row: "1", rows: "2" }],
      ["other", "item", "ScheduleFA.DtlsForeignEquityDebtInterest.TotGrossAmtPaidCredited", "1800", { schedule: "FA", table: "DtlsForeignEquityDebtInterest", row: "1", rows: "2" }],
      ["other", "item", "ScheduleFA.DtlsForeignEquityDebtInterest.InitialValOfInvstmnt", "96000", { schedule: "FA", table: "DtlsForeignEquityDebtInterest", row: "2", rows: "2" }],
      ["other", "item", "ScheduleFA.DtlsForeignEquityDebtInterest.PeakBalanceDuringPeriod", "118000", { schedule: "FA", table: "DtlsForeignEquityDebtInterest", row: "2", rows: "2" }],
      ["other", "item", "ScheduleFA.DtlsForeignEquityDebtInterest.TotGrossProceeds", "112000", { schedule: "FA", table: "DtlsForeignEquityDebtInterest", row: "2", rows: "2" }],
      ["other", "item", "ScheduleFA.DetailsOfAccntsHvngSigningAuth.PeakBalanceOrInvestment", "702000", { schedule: "FA", table: "DetailsOfAccntsHvngSigningAuth", row: "1", rows: "1" }],
    ]);
  });

  it("an amount written as text reads as the same amount", async () => {
    const doc = await read(changed("itr_itr3_ay2022.json", { "PartB-TI.GrossTotalIncome": "1927660", "PartB-TI.TotalIncome": "1695660.00", "ScheduleTDS2.TDSOthThanSalaryDtls.0.GrossAmount": " 82400 " }));
    expect(doc.warnings).toEqual([]);
    expect(figure(doc, "PartB-TI.GrossTotalIncome")).toEqual(["income.gross", "total", "1927660"]);
    expect(figure(doc, "PartB-TI.TotalIncome")).toEqual(["income.total", "total", "1695660"]);
    expect(amounts(doc, "ScheduleTDS2.TDSOthThanSalaryDtls")).toEqual(["82400", "1500000"]);
  });
});

describe("a filed return: the older forms and XML", () => {
  it("ITR-3 as XML: a table's one row is one element; Schedule FA's bank account as its three value figures", async () => {
    const doc = await read(fixture("itr_itr3_ay2020.xml"));
    // Schedule 112A with no row in it
    expect(figure(doc, "Schedule112A.Balance112A")).toEqual(["gains.longTerm", "total", "0"]);
    expect(figure(doc, "PartB-TI.GrossTotalIncome")).toEqual(["income.gross", "total", "1456160"]);
    expect(figure(doc, "PartB-TI.TotDeductUndSchVIA")).toEqual(["deductions", "total", "166000"]);
    expect(figure(doc, "PartB-TI.TotalIncome")).toEqual(["income.total", "total", "1290160"]);
    expect(at(doc, "ScheduleHP.IncomeOfHP").map((e) => [e.amount.toFixed(), e.detail?.property])).toEqual([["147000", "1"]]);
    expect(at(doc, "ScheduleTDS2.TDSOthThanSalaryDtls").map((e) => [e.amount.toFixed(), e.tax?.toFixed(), e.party, e.detail])).toEqual([["1200000", "120000", undefined, { claimed: "120000", head: "BP" }]]);
    expect(figure(doc, "ScheduleOS.IntrstFrmOthers")).toEqual(["interest.other", "item", "3120"]);
    expect(doc.entries.filter((e) => e.code.startsWith("ScheduleFA.")).map((e) => [e.code, e.amount.toFixed(), e.detail])).toEqual([
      ["ScheduleFA.DetailsForiegnBank.PeakBalanceDuringYear", "412000", { schedule: "FA", table: "DetailsForiegnBank", row: "1", rows: "1" }],
      ["ScheduleFA.DetailsForiegnBank.ClosingBalance", "388000", { schedule: "FA", table: "DetailsForiegnBank", row: "1", rows: "1" }],
      ["ScheduleFA.DetailsForiegnBank.IntrstAccured", "24", { schedule: "FA", table: "DetailsForiegnBank", row: "1", rows: "1" }],
    ]);
  });

  it("ITR-2: deductions and the tax computation under their older names give the same codes", async () => {
    const doc = await read(fixture("itr_itr2_ay2019.xml"));
    expect(at(doc, "PartB-TI.TotDeductUndSchVIA").map((e) => [e.label, e.level, e.amount.toFixed()])).toEqual([["DeductionsUnderScheduleVIA", "total", "147120"]]);
    expect(figure(doc, "PartB-TI.GrossTotalIncome")).toEqual(["income.gross", "total", "257220"]);
    expect(figure(doc, "PartB-TI.TotalIncome")).toEqual(["income.total", "total", "110100"]);
    expect(at(doc, "PartB-TI.TotProfBusGain")).toEqual([]); // the form has no business head
    expect(figure(doc, "PartB-TTI.TaxPayableOnTotInc")).toEqual(["tax.onIncome", "total", "20390"]);
    expect(figure(doc, "PartB-TTI.Rebate87A")).toEqual(["tax.rebate", "total", "0"]);
    expect(figure(doc, "PartB-TTI.EducationCess")).toEqual(["tax.cess", "total", "816"]);
    expect(figure(doc, "PartB-TTI.GrossTaxLiability")).toEqual(["other", "total", "21206"]);
    expect(figure(doc, "PartB-TTI.BalTaxPayable")).toEqual(["tax.demand", "total", "15060"]);
    expect(at(doc, "ScheduleCG.ShortTerm.EquityMFonSTT").map((e) => [e.amount.toFixed(), e.detail?.section])).toEqual([["32600", "111A"]]);
    // the second quarter under its other name
    expect(at(doc, "ScheduleCG.AccruOrRecOfCG.ShortTermUnder15Per").map((e) => e.detail?.period)).toEqual(["2", "4"]);
    expect(figure(doc, "ScheduleEI.TotalExemptInc")).toEqual(["exempt", "total", "4200"]);
  });

  it("ITR-4: the flat layout under the computation's codes, the deductor's name on a TDS row", async () => {
    const doc = await read(fixture("itr_itr4_ay2018_belated.xml"));
    expect(doc.entries.map((e) => [e.code, e.label, e.topic, e.level, e.amount.toFixed()])).toEqual([
      ["PartB-TI.Salaries", "IncomeFromSal", "salary", "total", "0"],
      ["PartB-TI.IncomeFromHP", "TotalIncomeOfHP", "houseProperty", "total", "121800"],
      ["ScheduleHP.GrossRentReceived", "GrossRentReceived", "rent", "item", "180000"],
      ["ScheduleHP.TaxPaidlocalAuth", "TaxPaidlocalAuth", "houseProperty", "item", "6000"],
      ["ScheduleHP.AnnualValue", "AnnualValue", "houseProperty", "item", "174000"],
      ["ScheduleHP.AnnualValue30Percent", "AnnualValue30Percent", "houseProperty", "item", "52200"],
      ["PartB-TI.TotProfBusGain", "IncomeFromBusinessProf", "business", "total", "1050000"],
      ["PartB-TI.TotIncFromOS", "IncomeOthSrc", "otherSources", "total", "14326"],
      ["PartB-TI.GrossTotalIncome", "GrossTotIncome", "income.gross", "total", "1186126"],
      ["PartB-TI.TotalIncome", "TotalIncome", "income.total", "total", "1021130"],
      ["ScheduleVIA.Section80C", "Section80C", "deductions", "item", "150000"],
      ["ScheduleVIA.Section80G", "Section80G", "deductions", "item", "5000"],
      ["ScheduleVIA.Section80TTA", "Section80TTA", "deductions", "item", "10000"],
      ["PartB-TI.TotDeductUndSchVIA", "TotalChapVIADeductions", "deductions", "total", "165000"],
      ["PartB-TTI.TaxPayableOnTotInc", "TotalTaxPayable", "tax.onIncome", "total", "102113"],
      ["PartB-TTI.Rebate87A", "Rebate87A", "tax.rebate", "total", "0"],
      ["PartB-TTI.TaxPayableOnRebate", "TaxPayableOnRebate", "other", "total", "102113"],
      ["PartB-TTI.TotalSurcharge", "SurchargeOnAboveCrore", "tax.surcharge", "total", "0"],
      ["PartB-TTI.EducationCess", "EducationCess", "tax.cess", "total", "3063"],
      ["PartB-TTI.GrossTaxLiability", "GrossTaxLiability", "other", "total", "105176"],
      ["PartB-TTI.TotTaxRelief", "Section89", "tax.relief", "total", "0"],
      ["PartB-TTI.NetTaxLiability", "NetTaxLiability", "tax.liability", "total", "105176"],
      ["PartB-TTI.LateFilingFee234F", "LateFilingFee234F", "tax.interest", "item", "5000"],
      ["PartB-TTI.AggregateTaxInterestLiability", "TotTaxPlusIntrstPay", "other", "total", "110176"],
      ["PartB-TTI.AdvanceTax", "AdvanceTax", "tax.advance", "total", "0"],
      ["PartB-TTI.TDS", "TDS", "tax.tds", "total", "90000"],
      ["PartB-TTI.TCS", "TCS", "tax.tcs", "total", "0"],
      ["PartB-TTI.SelfAssessmentTax", "SelfAssessmentTax", "tax.selfAssessment", "total", "0"],
      ["PartB-TTI.TotalTaxesPaid", "TotalTaxesPaid", "tax.paid", "total", "90000"],
      ["PartB-TTI.BalTaxPayable", "BalTaxPayable", "tax.demand", "total", "20180"],
      ["PartB-TTI.RefundDue", "RefundDue", "tax.refund", "total", "0"],
      ["ScheduleBP.PersumptiveInc44ADA.GrsReceipt", "GrsReceipt", "business", "item", "2100000"],
      ["ScheduleBP.PersumptiveInc44ADA.TotPersumptiveInc44ADA", "TotPersumptiveInc44ADA", "business", "total", "1050000"],
      ["ScheduleBP.IncChargeableUnderBus", "IncChargeableUnderBus", "business", "total", "1050000"],
      ["ScheduleTDS2.TDSOthThanSalaryDtls", "TDSOthThanSalaryDtls", "tax.tds", "item", "900000"],
      ["ScheduleTDS2.TotalTDSonOthThanSals", "TotalTDSonOthThanSals", "tax.tds", "total", "90000"],
    ]);
    expect(at(doc, "ScheduleTDS2.TDSOthThanSalaryDtls").map((e) => [e.party, e.tax?.toFixed(), e.detail])).toEqual([["EXAMPLE CONSULTING LLP", "90000", { claimed: "90000", deductedIn: "2017" }]]);
    expect(at(doc, "ScheduleVIA.Section80G")[0]!.detail).toEqual({ section: "80G", claimed: "10000" });
    // the year before: the TDS row states its tax under other names
    const y2017 = await read(fixture("itr_itr4_ay2017.xml"));
    expect(at(y2017, "ScheduleTDS2.TDSOthThanSalaryDtls").map((e) => [e.party, e.amount.toFixed(), e.tax?.toFixed(), e.detail])).toEqual([["EXAMPLE CONSULTING LLP", "1240000", "124000", { claimed: "124000", deductedIn: "2016" }]]);
    expect(figure(y2017, "PartB-TTI.TotalIntrstPay")).toEqual(["tax.interest", "total", "0"]);
    expect(figure(y2017, "ScheduleEI.InterestInc")).toEqual(["exempt", "item", "2200"]);
    expect(figure(y2017, "PartB-TTI.RefundDue")).toEqual(["tax.refund", "total", "75590"]);
  });

  it("ITR-1: salary, the employer's name and TDS, exempt interest from the form's own namespace", async () => {
    const doc = await read(fixture("itr_itr1_ay2017_revised.xml"));
    expect(figure(doc, "PartB-TI.Salaries")).toEqual(["salary", "total", "684000"]);
    expect(figure(doc, "PartB-TI.GrossTotalIncome")).toEqual(["income.gross", "total", "689236"]);
    expect(figure(doc, "PartB-TI.TotDeductUndSchVIA")).toEqual(["deductions", "total", "175236"]);
    expect(figure(doc, "PartB-TI.TotalIncome")).toEqual(["income.total", "total", "514000"]);
    expect(figure(doc, "PartB-TTI.NetTaxLiability")).toEqual(["tax.liability", "total", "52942"]);
    expect(figure(doc, "PartB-TTI.RefundDue")).toEqual(["tax.refund", "total", "5960"]);
    expect(at(doc, "ScheduleTDS1.TDSonSalary").map((e) => [e.topic, e.level, e.party, e.amount.toFixed(), e.tax?.toFixed(), e.detail])).toEqual([["tax.tds", "item", "EXAMPLE SOFTWARE PRIVATE LIMITED", "684000", "58900", { claimed: "58900" }]]);
    expect(figure(doc, "ScheduleTDS1.TotalTDSonSalaries")).toEqual(["tax.tds", "total", "58900"]);
    expect(figure(doc, "ScheduleEI.InterestInc")).toEqual(["exempt", "item", "1830"]);
  });

  it("a name with an ampersand, and a table of two rows, read from XML as they would from JSON", async () => {
    const row = textOf("itr_itr4_ay2017.xml").match(/ {4}<ITRForm:TDSonOthThanSal>[\s\S]*?<\/ITRForm:TDSonOthThanSal>\n/)![0];
    const second = row.replace("EXAMPLE CONSULTING LLP", "EXAMPLE &amp; SONS &#x26; CO").replace(">1240000<", ">5000<").replace(/>124000</g, ">0<");
    const doc = await read(changedXml("itr_itr4_ay2017.xml", [row, row + second]));
    expect(doc.warnings).toEqual([]);
    expect(at(doc, "ScheduleTDS2.TDSOthThanSalaryDtls").map((e) => [e.party, e.amount.toFixed(), e.tax?.toFixed()])).toEqual([
      ["EXAMPLE CONSULTING LLP", "1240000", "124000"],
      ["EXAMPLE & SONS & CO", "5000", "0"],
    ]);
  });

  it("the same figure has the same code in every form, layout and year", async () => {
    const everywhere = ["PartB-TI.Salaries", "PartB-TI.IncomeFromHP", "PartB-TI.TotIncFromOS", "PartB-TI.GrossTotalIncome", "PartB-TI.TotDeductUndSchVIA", "PartB-TI.TotalIncome", "PartB-TTI.TaxPayableOnTotInc", "PartB-TTI.Rebate87A", "PartB-TTI.TotalSurcharge", "PartB-TTI.EducationCess", "PartB-TTI.TotTaxRelief", "PartB-TTI.NetTaxLiability", "PartB-TTI.AggregateTaxInterestLiability", "PartB-TTI.AdvanceTax", "PartB-TTI.TDS", "PartB-TTI.TCS", "PartB-TTI.SelfAssessmentTax", "PartB-TTI.TotalTaxesPaid", "PartB-TTI.BalTaxPayable", "PartB-TTI.RefundDue"];
    const topics = new Map<string, string>();
    for (const [name] of FIXTURES) {
      const doc = await read(fixture(name));
      for (const code of everywhere) {
        const [topic, level] = figure(doc, code);
        expect([name, code, level]).toEqual([name, code, "total"]);
        expect([name, code, topics.get(code) ?? topic]).toEqual([name, code, topic]);
        topics.set(code, topic);
      }
    }
  });
});

describe("a filed return: nothing that says who the person is", () => {
  it.each(FIXTURES)("%s", async (name) => {
    const doc = await read(fixture(name));
    const kept = JSON.stringify(doc);
    for (const personal of [
      "SAMPLE", // the holder, the father, the name on an account
      "ABCDE1234F", // PAN
      "900000000001", // Aadhaar
      "EXAMPLE ROAD",
      "EXAMPLE AREA",
      "EXAMPLE CITY",
      "100001", // PIN code
      "9000000001", // phone
      "sample@example.com",
      "1980-01-01", // date of birth
      "EXMP", // a TAN, an IFSC
      "10000000000", // bank account, acknowledgement number
      "TENANT",
      "EXAMPLE RELIEF FUND", // a donee
      "AAATE1234F",
      "EXAMPLE OVERSEAS BANK", // Schedule FA: the institution, its address, the account
      "EXAMPLE GLOBAL",
      "EXAMPLE STREET",
      "EXAMPLE AVENUE",
      "EXAMPLELAND",
      "100003",
      "0999", // a bank's BSR code
      "77001", // a challan's serial number
      "77101",
      "SW00000001",
    ]) {
      expect([name, personal, kept.includes(personal)]).toEqual([name, personal, false]);
    }
    // only a table that names its deductor gives a party
    const parties = [...new Set(doc.entries.flatMap((e) => (e.party ? [e.party] : [])))];
    expect(parties).toEqual(DEDUCTORS[name] ?? []);
  });

  it("an employer's row of Schedule S gives the employer's name and the gross salary, nothing else of it", async () => {
    const doc = await read(
      changed("itr_itr3_ay2022.json", {
        "ScheduleS.Salaries": [{ NameOfEmployer: "EXAMPLE SOFTWARE PRIVATE LIMITED", NatureOfEmployment: "OTH", TANofEmployer: "EXMP50001E", AddressDetail: { AddrDetail: "9 EXAMPLE PARK", CityOrTownOrDistrict: "EXAMPLE CITY", StateCode: "07", PinCode: 100009 }, Salarys: { GrossSalary: 600000, Salary: 600000 } }],
      }),
    );
    expect(doc.warnings).toEqual([]);
    expect(JSON.stringify(doc)).not.toContain("EXAMPLE PARK");
    expect(JSON.stringify(doc)).not.toContain("100009");
    expect(at(doc, "ScheduleS.Salaries.GrossSalary").map((e) => [e.topic, e.party, e.amount.toFixed()])).toEqual([["salary", "EXAMPLE SOFTWARE PRIVATE LIMITED", "600000"]]);
  });
});

describe("a filed return that does not agree with itself is held", () => {
  const SCHEDULE = {
    tds1: t("imports.taxDocs.itr.schedule.tds1"),
    tds2: t("imports.taxDocs.itr.schedule.tds2"),
    tds3: t("imports.taxDocs.itr.schedule.tds3"),
    tcs: t("imports.taxDocs.itr.schedule.tcs"),
    it: t("imports.taxDocs.itr.schedule.it"),
    updated: t("imports.taxDocs.itr.schedule.updated"),
    s112A: t("imports.taxDocs.itr.schedule.s112A"),
    gains: t("imports.taxDocs.itr.schedule.gains"),
    si: t("imports.taxDocs.itr.schedule.si"),
    hp: t("imports.taxDocs.itr.schedule.hp"),
    osInterest: t("imports.taxDocs.itr.schedule.osInterest"),
    otherSources: t("imports.taxDocs.itr.schedule.otherSources"),
    cgShort: t("imports.taxDocs.itr.schedule.cgShort"),
    cgLong: t("imports.taxDocs.itr.schedule.cgLong"),
  };
  const rowsDiffer = (schedule: string, sum: number, total: number) => t("imports.taxDocs.itr.rowsDiffer", { schedule, sum: rupees(sum), total: rupees(total) });
  const partsDiffer = (schedule: string, sum: number, total: number) => t("imports.taxDocs.itr.partsDiffer", { schedule, sum: rupees(sum), total: rupees(total) });
  const Y22 = "itr_itr3_ay2022.json";

  const CASES: [what: string, file: string, changes: Record<string, Json>, note: string][] = [
    ["the heads do not add up", Y22, { "PartB-TI.Salaries": 1000 }, t("imports.taxDocs.itr.headsDiffer", { sum: rupees(1928660), total: rupees(1927660) })],
    ["the heads less losses are not the gross total income", Y22, { "PartB-TI.CurrentYearLoss": 500 }, t("imports.taxDocs.itr.grossDiffers", { sum: rupees(1927160), total: rupees(1927660) })],
    ["gross total income less deductions is not the total income", Y22, { "PartB-TI.TotalIncome": 1695760 }, t("imports.taxDocs.itr.totalIncomeDiffers", { sum: rupees(1695660), total: rupees(1695760) })],
    ["total income is off by more than rounding", Y22, { "PartB-TI.TotalIncome": 1695666 }, t("imports.taxDocs.itr.totalIncomeDiffers", { sum: rupees(1695660), total: rupees(1695666) })],
    ["the taxes paid do not add up", Y22, { "PartB_TTI.TaxPaid.TaxesPaid.TotalTaxesPaid": 588000, "PartB_TTI.Refund.RefundDue": 245350 }, t("imports.taxDocs.itr.paidDiffers", { sum: rupees(588240), total: rupees(588000) })],
    ["the refund does not follow", Y22, { "PartB_TTI.Refund.RefundDue": 245000 }, t("imports.taxDocs.itr.balanceDiffers", { liability: rupees(342655), paid: rupees(588240), sum: rupees(-245585), payable: rupees(0), refund: rupees(245000) })],
    ["an amount payable where a refund follows", Y22, { "PartB_TTI.Refund.RefundDue": 0, "PartB_TTI.TaxPaid.BalTaxPayable": 245590 }, t("imports.taxDocs.itr.balanceDiffers", { liability: rupees(342655), paid: rupees(588240), sum: rupees(-245585), payable: rupees(245590), refund: rupees(0) })],
    ["a TDS row is not in the table's total", Y22, { "ScheduleTDS2.TDSOthThanSalaryDtls.0.TaxDeductCreditDtls.TaxClaimedOwnHands": 8000 }, rowsDiffer(SCHEDULE.tds2, 158000, 158240)],
    ["the TDS tables are not the TDS counted", Y22, { "ScheduleTDS2.TDSOthThanSalaryDtls.0.TaxDeductCreditDtls.TaxClaimedOwnHands": 8000, "ScheduleTDS2.TotalTDSonOthThanSals": 158000 }, t("imports.taxDocs.itr.tdsCarried", { total: rupees(158000), stated: rupees(158240) })],
    ["a tax payment is not in the table's total", Y22, { "ScheduleIT.TaxPayment.2.Amt": 70000 }, rowsDiffer(SCHEDULE.it, 420000, 430000)],
    ["the tax payments are not the advance and self-assessment tax counted", Y22, { "ScheduleIT.TaxPayment.2.Amt": 70000, "ScheduleIT.TotalTaxPayments": 420000 }, t("imports.taxDocs.itr.paymentsCarried", { total: rupees(420000), stated: rupees(430000) })],
    ["a row of Schedule 112A is not in its total gain", Y22, { "Schedule112A.Schedule112ADtls.0.Balance": 60000 }, rowsDiffer(SCHEDULE.s112A, 67700, 77700)],
    ["a row of Schedule 112A is not in its total sale value", Y22, { "Schedule112A.Schedule112ADtls.0.TotSaleValue": 240000 }, rowsDiffer(SCHEDULE.s112A, 440000, 450000)],
    ["a row of Schedule SI is not in its total income", Y22, { "ScheduleSI.SplCodeRateTax.0.SplRateInc": 70000 }, rowsDiffer(SCHEDULE.si, 147700, 155800)],
    ["a row of Schedule SI is not in its total tax", Y22, { "ScheduleSI.SplCodeRateTax.1.SplRateIncTax": 7000 }, rowsDiffer(SCHEDULE.si, 18715, 19485)],
    ["the properties are not the head's total", Y22, { "ScheduleHP.TotalIncomeChargeableUnHP": 150000 }, partsDiffer(SCHEDULE.hp, 159600, 150000)],
    ["the short-term blocks are not their total", Y22, { "ScheduleCGFor23.ShortTermCapGainFor23.TotalSTCG": 80000 }, partsDiffer(SCHEDULE.cgShort, 83600, 80000)],
    ["the long-term blocks are not their total", Y22, { "ScheduleCGFor23.LongTermCapGain23.TotalLTCG": 70000 }, partsDiffer(SCHEDULE.cgLong, 77700, 70000)],
    ["the kinds of interest are not the interest", Y22, { "ScheduleOS.IncOthThanOwnRaceHorse.IntrstFrmSavingBank": 10000 }, partsDiffer(SCHEDULE.osInterest, 92400, 96660)],
    ["a row without a name is not in the head's total", Y22, { "PartB-TI.IncFromOS.SampleRow": 4000 }, partsDiffer(SCHEDULE.otherSources, 110760, 106760)],
    ["a payment with the updated return is not in its total", "itr_itr2_ay2025_updated.json", { "PartB-ATI.ScheduleIT1.Total": 12000 }, rowsDiffer(SCHEDULE.updated, 6288, 12000)],
    ["a TCS row is not in the table's total", "itr_itr3_ay2026.json", { "ScheduleTCS.TCS.0.TCSClaimedThisYearDtls.TCSAmtCollOwnHand": 4000 }, rowsDiffer(SCHEDULE.tcs, 6400, 7400)],
    ["the TCS table is not the TCS counted", "itr_itr3_ay2026.json", { "ScheduleTCS.TCS.0.TCSClaimedThisYearDtls.TCSAmtCollOwnHand": 4000, "ScheduleTCS.TotalSchTCS": 6400 }, t("imports.taxDocs.itr.tcsCarried", { total: rupees(6400), stated: rupees(7400) })],
  ];

  it.each(CASES)("%s", async (_what, file, changes, note) => {
    const doc = await read(changed(file, changes));
    expect(doc.warnings).toEqual([note]);
    expect(isUnreadNote(note)).toBe(true);
    // the figures are still given, for a person to look at beside the note
    expect(doc.entries.length).toBeGreaterThan(50);
  });

  it("total income within rounding to ten rupees of gross total income less deductions is no fault", async () => {
    for (const total of [1695655, 1695660, 1695665]) expect((await read(changed(Y22, { "PartB-TI.TotalIncome": total }))).warnings).toEqual([]);
  });

  it("the flat layout is checked the same way", async () => {
    const heads = await read(changedXml("itr_itr4_ay2018_belated.xml", ["<IncomeOthSrc>14326</IncomeOthSrc>", "<IncomeOthSrc>15326</IncomeOthSrc>"]));
    expect(heads.warnings).toEqual([t("imports.taxDocs.itr.headsDiffer", { sum: rupees(1187126), total: rupees(1186126) })]);
    const rows = await read(changedXml("itr_itr1_ay2017_revised.xml", ["<ITRForm:TotalTDSSal>58900</ITRForm:TotalTDSSal>", "<ITRForm:TotalTDSSal>58000</ITRForm:TotalTDSSal>"]));
    expect(rows.warnings).toEqual([rowsDiffer(SCHEDULE.tds1, 58000, 58900)]);
    const payable = await read(changedXml("itr_itr4_ay2018_belated.xml", ["<BalTaxPayable>20180</BalTaxPayable>", "<BalTaxPayable>2018</BalTaxPayable>"]));
    expect(payable.warnings).toEqual([t("imports.taxDocs.itr.balanceDiffers", { liability: rupees(110176), paid: rupees(90000), sum: rupees(20176), payable: rupees(2018), refund: rupees(0) })]);
    const total = await read(changedXml("itr_itr1_ay2017_revised.xml", ["<ITRForm:TotalIncome>514000</ITRForm:TotalIncome>", "<ITRForm:TotalIncome>541000</ITRForm:TotalIncome>"]));
    expect(total.warnings).toEqual([t("imports.taxDocs.itr.totalIncomeDiffers", { sum: rupees(514000), total: rupees(541000) })]);
    for (const doc of [heads, rows, payable, total]) expect(held(doc)).toHaveLength(1);
  });
});

describe("a filed return with something the app does not know is held, never half-read in silence", () => {
  const Y22 = "itr_itr3_ay2022.json";
  const unplaced = (...fields: string[]) => t("imports.taxDocs.itr.unplaced", { count: fields.length, fields: list(fields) });

  it("a figure in a part, a field, a block or a period the mapping does not know names where it stands", async () => {
    const part = await read(changed(Y22, { ScheduleXYZ: { Amount: 5, Note: "typed", Flag: "Y", Nil: 0 } }));
    expect(part.warnings).toEqual([unplaced("ScheduleXYZ.Amount")]);
    expect(held(part)).toHaveLength(1);
    const field = await read(changed(Y22, { "PartB-TI.IncomeFromNewHead": 100 }));
    expect(field.warnings).toEqual([unplaced("PartB-TI.IncomeFromNewHead")]);
    const block = await read(changed(Y22, { "ScheduleCGFor23.LongTermCapGain23.SaleOfNewAsset": { FullConsideration: 900, GainOnIt: 500 } }));
    expect(block.warnings).toEqual([unplaced("ScheduleCGFor23.LongTermCapGain23.SaleOfNewAsset.FullConsideration", "ScheduleCGFor23.LongTermCapGain23.SaleOfNewAsset.GainOnIt")]);
    const period = await read(changed(Y22, { "ScheduleOS.DividendIncUs115BBDA.DateRange.Upto30Of4": 40 }));
    expect(period.warnings).toEqual([unplaced("ScheduleOS.DividendIncUs115BBDA.DateRange.Upto30Of4")]);
    const row = await read(changed(Y22, { "Schedule112A.Schedule112ADtls.1": { ISINCode: "INE000B01002", GainOnSale: 19700 } }));
    expect(row.warnings[0]).toBe(unplaced("Schedule112A.Schedule112ADtls.GainOnSale"));
    expect(held(row).length).toBe(row.warnings.length);
    // a part that is there and holds no figure, or only zeros, is no fault
    expect((await read(changed(Y22, { ScheduleXYZ: { Amount: 0, Note: "typed", Rows: [{ Flag: "N", Amt: "0" }] } }))).warnings).toEqual([]);
  });

  it("many unknown figures: how many, and the first few by name", async () => {
    const doc = await read(changed(Y22, { ScheduleXYZ: { H: 8, G: 7, F: 6, E: 5, D: 4, C: 3, B: 2, A: 1 } }));
    expect(doc.warnings).toEqual([t("imports.taxDocs.itr.unplacedMany", { count: 8, fields: list(["A", "B", "C", "D", "E", "F"].map((k) => `ScheduleXYZ.${k}`)) })]);
    expect(held(doc)).toHaveLength(1);
  });

  it("a form the app does not read gives its year and filing and no figure", async () => {
    const itr5 = changed(Y22, (_form, tree) => {
      const root = (tree as { ITR: Record<string, Json> }).ITR;
      root.ITR5 = root.ITR3;
      delete root.ITR3;
    });
    expect((await taxDocReaderFor(itr5))?.id).toBe("itr_json");
    const doc = await read(itr5);
    expect([doc.fy, doc.form, doc.filing, doc.asOf, doc.entries.length]).toEqual([2021, "ITR-5", "original", "2022-07-23", 0]);
    expect(doc.warnings).toEqual([t("imports.taxDocs.itr.formNotRead", { form: "ITR-5" })]);
    expect(held(doc)).toHaveLength(1);
  });

  it("a form the app reads in a layout it has not seen is held with the fields it could not place", async () => {
    // an ITR-3 with no computation at all
    const bare = await read(changed(Y22, { "PartB-TI": undefined }));
    expect(bare.warnings).toEqual([t("imports.taxDocs.itr.layoutNotRead", { form: "ITR-3" })]);
    expect(bare.entries).toEqual([]);
    expect(held(bare)).toHaveLength(1);
    // an ITR-1 of a later year as JSON: the parts the app knows are read, the new fields named
    const flat = xmlReturnTree(fixture("itr_itr1_ay2017_revised.xml")) as { ITR: { ITR1: Record<string, Json> } };
    set(flat.ITR.ITR1, "ITR1_IncomeDeductions.GrossSalary", "734000");
    set(flat.ITR.ITR1, "ITR1_IncomeDeductions.DeductionUs16ia", "50000");
    const later = await read(fileOf(JSON.stringify(flat), "itr1.json"));
    expect(later.form).toBe("ITR-1");
    expect(later.warnings).toEqual([unplaced("ITR1_IncomeDeductions.DeductionUs16ia", "ITR1_IncomeDeductions.GrossSalary")]);
    expect(figure(later, "PartB-TI.Salaries")).toEqual(["salary", "total", "684000"]);
  });

  it("a return without its taxes paid where a return states them is held", async () => {
    const noTax = await read(changed(Y22, { PartB_TTI: undefined }));
    expect(noTax.warnings[0]).toBe(t("imports.taxDocs.itr.noTaxesPaid"));
    expect(held(noTax).length).toBe(noTax.warnings.length);
    const noPaid = await read(changed(Y22, { "PartB_TTI.TaxPaid": undefined }));
    expect(noPaid.warnings).toEqual([t("imports.taxDocs.itr.noTaxesPaid")]);
    expect(figure(noPaid, "PartB-TTI.NetTaxLiability")).toEqual(["tax.liability", "total", "340555"]);
    const flat = await read(changedXml("itr_itr1_ay2017_revised.xml", ["<ITRForm:TaxesPaid>", "<ITRForm:TaxesPaidNow>"], ["</ITRForm:TaxesPaid>", "</ITRForm:TaxesPaidNow>"]));
    // the part under its new name is named too, as any figure the app has no place for
    expect(flat.warnings).toEqual([t("imports.taxDocs.itr.unplaced", { count: 2, fields: list(["TaxPaid.TaxesPaidNow.TDS", "TaxPaid.TaxesPaidNow.TotalTaxesPaid"]) }), t("imports.taxDocs.itr.noTaxesPaid")]);
    expect(held(flat)).toHaveLength(2);
  });

  it("an ITR-2 as JSON is read by its parts, as the XML is", async () => {
    const tree = xmlReturnTree(fixture("itr_itr2_ay2019.xml"));
    const doc = await read(fileOf(JSON.stringify(tree), "itr2.json"));
    expect((await taxDocReaderFor(fileOf(JSON.stringify(tree), "itr2.json")))?.id).toBe("itr_json");
    expect(doc.warnings).toEqual([]);
    expect(doc.entries).toEqual((await read(fixture("itr_itr2_ay2019.xml"))).entries);
  });
});

describe("a filed return: section codes and the XML reader", () => {
  it("a section code of the return names its section of the Act", () => {
    expect(sectionOfCode("1A")).toBe("111A");
    expect(sectionOfCode("2A")).toBe("112A");
    expect(sectionOfCode("2A_BE")).toBe("112A");
    expect(sectionOfCode("21")).toBe("112");
    expect(sectionOfCode("22")).toBe("112");
    expect(sectionOfCode("21ciii")).toBe("112");
    expect(sectionOfCode("5AD1biip")).toBe("115AD");
    expect(sectionOfCode("5ACA1b")).toBe("115ACA");
    expect(sectionOfCode("5BB")).toBe("115BB");
    expect(sectionOfCode("5A1ai_AE")).toBe("115A");
    // a code that names no one section: income under a treaty, the slab
    expect(sectionOfCode("DTAAOS")).toBeNull();
    expect(sectionOfCode("1")).toBeNull();
    expect(sectionOfCode("215")).toBeNull();
  });

  it("an XML's root and namespace are read from its head", () => {
    expect(xmlRootOf('<?xml version="1.0"?>\n<!-- a note -->\n<a:Root xmlns:a="urn:x" xmlns="urn:y">')).toEqual({ name: "Root", namespace: "urn:x" });
    expect(xmlRootOf('<Root xmlns="urn:y" xmlns:a="urn:x"/>')).toEqual({ name: "Root", namespace: "urn:y" });
    expect(xmlRootOf("<Root>")).toEqual({ name: "Root", namespace: null });
    expect(xmlRootOf('{"Root":1}')).toBeNull();
    expect(xmlRootOf("plain text")).toBeNull();
  });

  it("elements become an object, a repeated name a table, text its text; prefixes and attributes are dropped", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<r:Doc xmlns:r="urn:r" xmlns:m="urn:m">
  <!-- rows -->
  <m:Row id="1"><m:Amt>10</m:Amt><m:Name>A &amp; B &lt;C&gt; &#8377;</m:Name></m:Row>
  <m:Row><m:Amt> 20 </m:Amt><m:Name><![CDATA[<raw> & text]]></m:Name></m:Row>
  <m:Single><m:Empty></m:Empty><m:Closed/></m:Single>
</r:Doc>`;
    expect(parseXml(xml)).toEqual({
      name: "Doc",
      namespace: "urn:r",
      value: {
        Row: [
          { Amt: "10", Name: "A & B <C> ₹" },
          { Amt: "20", Name: "<raw> & text" },
        ],
        Single: { Empty: "", Closed: "" },
      },
    });
  });

  it("an XML that is not well formed is not read", async () => {
    expect(parseXml("<a><b></a></b>")).toBeNull();
    expect(parseXml("<a><b>")).toBeNull();
    expect(parseXml("<a></a><b></b>")).toBeNull();
    expect(parseXml("<a>text < more</a>")).toBeNull();
    expect(parseXml("")).toBeNull();
    // a return cut short is the department's document still, and reading it says it could not be read
    const cut = fileOf(textOf("itr_itr1_ay2017_revised.xml").slice(0, 3000), "cut.xml");
    expect(await itrXml.detect(cut)).toBe(0.95);
    await expect(itrXml.read(cut)).rejects.toThrow(t("imports.taxDocs.itr.notReturn"));
  });
});
