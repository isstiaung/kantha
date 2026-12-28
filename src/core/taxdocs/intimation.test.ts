// The income-tax department's intimation order ("Intimation u/s 143(1)"). Fixtures are synthetic
// (scripts/fixtures/tax-intimation-pdf.mjs): orders in the department's two printings, for an original, a revised and an
// updated return, and one that does not agree with itself. The orders changed below are synthetic too: faults and wordings
// the fixtures do not hold.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { primePdfPages } from "@/core/importers/bespoke/helpers";
import type { ParseInput } from "@/core/importers/bespoke/types";
import { isUnreadNote } from "@/core/importers/folder";
import { extractPdfPages, type PdfPage, type PdfTextItem } from "@/core/importers/pdf/extract";
import { D } from "@/core/model/decimal";
import { en, t } from "@/strings";
import { money } from "@/strings/format";
import { INTIMATION_ROUNDING, formulaChecks, intimationFormula, intimationPdf, intimationPlace, intimationRegime, readIntimationPages } from "./intimation";
import { TAX_DOC_READERS, taxDocReaderFor } from "./registry";
import type { TaxDoc } from "./types";

const fixture = (area: string, name: string): ParseInput => ({ filename: name, bytes: new Uint8Array(readFileSync(join(process.cwd(), "fixtures", area, name))) });
const order = (name: string) => fixture("tax", `intimation_${name}_like.pdf`);
const rupees = (amount: number) => money(D(amount));

/** A row's two figures side by side: [topic, level, as filed, as computed]; null where the order prints none. */
function at(doc: TaxDoc, code: string): [string, string, string | null, string | null] | null {
  const mine = doc.entries.filter((e) => e.code === code);
  if (mine.length === 0) return null;
  const figure = (basis: string) => mine.find((e) => e.basis === basis)?.amount.toFixed() ?? null;
  return [mine[0]!.topic, mine[0]!.level, figure("filed"), figure("computed")];
}
const detail = (doc: TaxDoc, code: string) => doc.entries.find((e) => e.code === code)?.detail;
const label = (doc: TaxDoc, code: string) => doc.entries.find((e) => e.code === code)?.label;
const codes = (doc: TaxDoc) => [...new Set(doc.entries.map((e) => e.code))];
const held = (doc: TaxDoc) => doc.warnings.filter(isUnreadNote);
const notes = (doc: TaxDoc) => doc.warnings.filter((w) => !isUnreadNote(w));

/** A fixture's pages, changed: an order the department could print and the fixtures do not hold. */
async function changed(name: string, change: (pages: PdfPage[]) => PdfPage[] | void): Promise<ParseInput> {
  const read = await extractPdfPages(order(name).bytes);
  const pages: PdfPage[] = read.map((p) => ({ ...p, items: p.items.map((it) => ({ ...it })) }));
  const input: ParseInput = { filename: `changed_${name}.pdf`, bytes: new TextEncoder().encode(`changed ${name} ${Math.random()}`) };
  primePdfPages(input, change(pages) ?? pages);
  return input;
}
const piece = (pages: PdfPage[], page: number, str: string, nth = 0): PdfTextItem => {
  const found = pages[page - 1]!.items.filter((it) => it.str === str)[nth];
  if (!found) throw new Error(`no "${str}" on page ${page}`);
  return found;
};
/** The figures on the line of a row's label, left to right. */
const figuresBeside = (pages: PdfPage[], page: number, labelText: string): PdfTextItem[] => {
  const l = piece(pages, page, labelText);
  return pages[page - 1]!.items.filter((it) => Math.abs(it.y - l.y) < 2 && it.x > l.x + l.width && /^[\d,]+$/.test(it.str)).sort((a, b) => a.x - b.x);
};

describe("income-tax intimation order (PDF)", () => {
  const all = ["2020", "2022", "2026", "updated", "revised", "misread"];

  it("is recognised by what it prints, whatever the file is called, and by nothing else's", async () => {
    for (const name of all) {
      const input = order(name);
      expect([name, await intimationPdf.detect(input)]).toEqual([name, 0.95]);
      expect(await intimationPdf.detect({ ...input, filename: "statement.pdf" })).toBe(0.95);
      expect((await taxDocReaderFor(input))?.id).toBe("intimation_pdf");
    }
    expect(TAX_DOC_READERS.filter((r) => r.kind === "intimation").map((r) => r.id)).toEqual(["intimation_pdf"]);
    expect(intimationPdf.label).toBe("Income-tax intimation order (PDF)");
    // statements the app reads, and a file that is no PDF
    for (const [area, name] of [
      ["dbs", "dbs_consolidated_like.pdf"],
      ["cas", "cams_cas_like.pdf"],
      ["hdfc", "hdfc_savings_like.pdf"],
      ["tax", "itr2-ay2026-27-v1.5-CSV_112A.csv"],
    ] as const) {
      expect([name, await intimationPdf.detect(fixture(area, name))]).toEqual([name, 0]);
    }
    expect(await intimationPdf.detect({ filename: "IntimationOrder.pdf", bytes: new TextEncoder().encode("Intimation u/s 143(1)") })).toBe(0);
    // the other kinds of tax document: whatever fixtures of theirs there are
    for (const name of readdirSync(join(process.cwd(), "fixtures", "tax")).filter((n) => !n.startsWith("intimation_"))) {
      const claim = await intimationPdf.detect(fixture("tax", name)).catch(() => 0);
      expect([name, claim]).toEqual([name, 0]);
    }
    // and no other reader of tax documents claims an order
    for (const name of all) {
      for (const reader of TAX_DOC_READERS.filter((r) => r.id !== "intimation_pdf")) expect([name, reader.id, await reader.detect(order(name))]).toEqual([name, reader.id, 0]);
    }
  });

  it("reads an order of the older printing: the year, the days, the section, and two entries a row", async () => {
    const doc = await intimationPdf.read(order("2020"));
    expect({ ...doc, entries: undefined }).toEqual({ kind: "intimation", fy: 2019, asOf: "2021-03-23", form: "143(1)", filing: "original", filedOn: "2020-12-03", entries: undefined, warnings: [] });
    // this year's form has no row for the taxation option
    expect(doc.regime).toBeUndefined();
    expect(doc.entries).toHaveLength(98);
    expect(doc.entries.every((e) => e.basis === "filed" || e.basis === "computed")).toBe(true);
    // rows numbered as the order prints them, a sub-row with its letter
    expect(codes(doc)).toEqual([
      "summary.06",
      ...["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11(i)", "11(ii)", "12", "13", "14", "15", "16", "17", "18", "19", "20(i)", "20(ii)", "21", "22", "23", "24"],
      ...["25(i)", "25(ii)", "25(iv)", "26", "27", "28", "29", "30", "31", "32", "33(a)", "33(b)", "33(c)", "33(d)", "33(e)", "34", "35(a)", "35(b)", "35(c)", "35(d)", "35(e)", "36"],
    ]);
    expect(at(doc, "01")).toEqual(["salary", "total", "350000", "350000"]);
    expect(at(doc, "02")).toEqual(["houseProperty", "total", "84000", "84000"]);
    expect(at(doc, "03")).toEqual(["gains.total", "total", "0", "0"]);
    expect(at(doc, "04")).toEqual(["otherSources", "total", "12000", "12000"]);
    expect(at(doc, "10")).toEqual(["income.gross", "total", "446000", "446000"]);
    expect(at(doc, "12")).toEqual(["deductions", "total", "17500", "17500"]);
    expect(at(doc, "13")).toEqual(["income.total", "total", "428500", "428500"]);
    // left at 0 by the taxpayer, where its formula gives a figure: kept as printed, and a row printing 0 is not checked
    expect(at(doc, "16")).toEqual(["income.slab", "total", "0", "428500"]);
    expect(at(doc, "19")).toEqual(["tax.onIncome", "item", "8925", "8925"]);
    expect(at(doc, "22")).toEqual(["tax.onIncome", "total", "8925", "8925"]);
    expect(at(doc, "23")).toEqual(["tax.rebate", "total", "0", "0"]);
    expect(at(doc, "26")).toEqual(["tax.cess", "total", "357", "357"]);
    expect(at(doc, "32")).toEqual(["tax.liability", "total", "9282", "9282"]);
    expect(at(doc, "33(a)")).toEqual(["tax.interest", "item", "0", "0"]);
    expect(at(doc, "33(e)")).toEqual(["tax.interest", "total", "0", "0"]);
    expect(at(doc, "35(b)")).toEqual(["tax.tds", "total", "9290", "9290"]);
    expect(at(doc, "35(e)")).toEqual(["tax.paid", "total", "9290", "9290"]);
    // a step of the form's arithmetic that is none of the app's topics is kept under its own label, without a note
    expect(at(doc, "06")).toEqual(["other", "total", "446000", "446000"]);
    expect(at(doc, "34")).toEqual(["other", "total", "9282", "9282"]);
    // "Balance": more was paid than the aggregate liability, so it is refundable
    expect(at(doc, "36")).toEqual(["tax.refund", "total", "10", "10"]);
    expect(label(doc, "36")).toBe("Balance");
    // the group the "Particulars" column names, a label that wraps joined, the section a row names
    expect(detail(doc, "01")).toEqual({ heading: "HEADS OF INCOME" });
    expect(detail(doc, "32")).toEqual({ heading: "TOTAL INCOME TAX LIABILITY" });
    expect(detail(doc, "33(c)")).toEqual({ heading: "INTEREST AND FEE PAYABLE", section: "234C" });
    expect(detail(doc, "11(i)")).toEqual({ heading: "SPECIAL INCOME", section: "115BBE" });
    expect(detail(doc, "20(ii)")).toEqual({ heading: "TAX DETAILS", rates: "special" });
    expect(label(doc, "14")).toBe("Income which is included in 13 and chargeable to tax at special rates (total of column (i) of schedule SI)");
    // sub-rows under a row that prints no figure of its own; the sub-row that prints none gives no entry
    expect(at(doc, "25")).toBeNull();
    expect(at(doc, "25(iii)")).toBeNull();
    expect(at(doc, "25(i)")).toEqual(["tax.surcharge", "item", "0", "0"]);
    expect(at(doc, "25(iv)")).toEqual(["tax.surcharge", "total", "0", "0"]);
    expect(detail(doc, "25(ii)")).toEqual({ heading: "TAX DETAILS", under: "Surcharge" });
    // the first page's short table repeats the computation: it is checked against it, and only what the computation
    // does not print is kept from it
    expect(at(doc, "summary.06")).toEqual(["tax.refund", "total", "0", "0"]);
    expect(detail(doc, "summary.06")).toEqual({ table: "summary" });
    expect(codes(doc).filter((c) => c.startsWith("summary."))).toEqual(["summary.06"]);
  });

  it("keeps nothing that says who the person is", async () => {
    for (const name of all) {
      const doc = await intimationPdf.read(order(name));
      const text = JSON.stringify(doc);
      for (const word of ["SAMPLE", "ABCDE1234F", "ABCD01234E", "0000000000", "OFFICER", "CPC/"]) expect([name, word, text.includes(word)]).toEqual([name, word, false]);
    }
  });

  it("reads a refund order: the regime, rows the taxpayer's column leaves out, and a formula one column does not follow", async () => {
    const doc = await intimationPdf.read(order("2022"));
    expect({ ...doc, entries: undefined, warnings: undefined }).toEqual({ kind: "intimation", fy: 2021, asOf: "2022-07-28", form: "143(1)", filing: "original", filedOn: "2022-07-08", regime: "old" });
    expect(doc.entries).toHaveLength(113);
    // the department's total income is not what the row's formula gives; the taxpayer's follows it: said, and not held
    expect(doc.warnings).toEqual([t("imports.taxDocs.intimation.formulaComputed", { row: "15", label: "Total income [11-13(c)-14]", printed: rupees(781500), expected: rupees(766504) })]);
    expect(held(doc)).toEqual([]);
    expect(at(doc, "15")).toEqual(["income.total", "total", "766500", "781500"]);
    expect(at(doc, "03")).toEqual(["business", "total", "640000", "640000"]);
    expect(at(doc, "12(ii)")).toEqual(["income.special", "item", "25000", "40000"]);
    expect(at(doc, "13(a)")).toEqual(["deductions", "item", "50000", "50000"]);
    expect(at(doc, "13(c)")).toEqual(["deductions", "total", "50000", "50000"]);
    expect(at(doc, "16")).toEqual(["income.special", "total", "25000", "40000"]);
    expect(at(doc, "18")).toEqual(["income.slab", "total", "741500", "741500"]);
    expect(at(doc, "21(a)")).toEqual(["tax.onIncome", "item", "60800", "60800"]);
    expect(at(doc, "21(b)")).toEqual(["tax.onIncome", "item", "3750", "6000"]);
    expect(at(doc, "21(d)")).toEqual(["tax.onIncome", "total", "64550", "66800"]);
    expect(at(doc, "21(h)")).toEqual(["tax.cess", "total", "2582", "2672"]);
    expect(at(doc, "22(d)")).toEqual(["tax.relief", "total", "0", "0"]);
    expect(at(doc, "22(b)")).toEqual(["tax.relief", "item", "0", "0"]);
    expect(detail(doc, "22(b)")).toEqual({ heading: "TAX RELIEF", section: "90/90A" });
    expect(at(doc, "23")).toEqual(["tax.liability", "total", "67132", "69472"]);
    expect(at(doc, "24(c)")).toEqual(["tax.interest", "item", "1210", "1150"]);
    expect(at(doc, "26(a)")).toEqual(["tax.advance", "total", "20000", "20000"]);
    expect(at(doc, "26(e)")).toEqual(["tax.paid", "total", "84000", "84000"]);
    // sub-rows of a sub-row, under the line that heads them, on both sides of a page break
    expect(at(doc, "21(g)")).toBeNull();
    expect(codes(doc).filter((c) => c.startsWith("21(g)"))).toEqual(["21(g)(i)", "21(g)(ii)", "21(g)(iii)", "21(g)(ia)", "21(g)(iia)", "21(g)(iv)"]);
    expect(detail(doc, "21(g)(ii)")).toEqual({ heading: "TAX PAYABLE ON TOTAL INCOME", under: "Surcharge > Surcharge computed before marginal relief" });
    expect(detail(doc, "21(g)(ia)")).toEqual({ heading: "TAX PAYABLE ON TOTAL INCOME", under: "Surcharge > Surcharge after marginal relief (if any)" });
    expect(at(doc, "21(g)(iii)")).toEqual(["tax.surcharge", "item", "0", "0"]);
    expect(at(doc, "21(g)(iv)")).toEqual(["tax.surcharge", "total", "0", "0"]);
    expect(at(doc, "21(i)")).toEqual(["other", "total", "67132", "69472"]);
    // the refund: "N/A" gives no entry, a count of months is no figure of money, a row across the table has one figure
    expect(at(doc, "27")).toEqual(["tax.refund", "total", "15658", "13378"]);
    expect(at(doc, "28")).toBeNull();
    expect(at(doc, "29")).toEqual(["interest.refund", "total", null, "267"]);
    expect(at(doc, "30")).toEqual(["other", "total", null, "0"]);
    expect(at(doc, "31")).toEqual(["tax.refund", "total", null, "13645"]);
    expect(at(doc, "32")).toEqual(["other", "total", null, "0"]);
    expect(label(doc, "32")).toBe("Less: Amount of refund adjusted against demand(s) of earlier AY(s) and interest payable under section 220(2) after following due process under section 245.");
    // rounded to ten by the department: the first page's refund is this row's
    expect(at(doc, "33")).toEqual(["tax.refund", "total", null, "13650"]);
    expect(detail(doc, "33")).toBeUndefined();
    // the short table's rows all stand in the computation
    expect(codes(doc).some((c) => c.startsWith("summary."))).toBe(false);
  });

  it("reads the newer printing: marks at the head of their labels, marks used twice, rows over a page break", async () => {
    const doc = await intimationPdf.read(order("2026"));
    expect({ ...doc, entries: undefined }).toEqual({ kind: "intimation", fy: 2025, asOf: "2026-10-05", form: "143(1)", filing: "original", filedOn: "2026-07-08", regime: "new", entries: undefined, warnings: [] });
    expect(doc.entries).toHaveLength(137);
    expect(at(doc, "01")).toEqual(["salary", "total", "1800000", "1800000"]);
    expect(at(doc, "07")).toEqual(["other", "total", "1900003", "1900003"]);
    expect(at(doc, "15")).toEqual(["income.total", "total", "1900000", "1900000"]);
    expect(label(doc, "12(ii)")).toBe("Income chargeable to tax at special rate other than section 115BBE");
    expect(detail(doc, "13(a)")).toEqual({ heading: "DEDUCTIONS UNDER CHAPTER VIA" });
    // a mark with no space after it
    expect(at(doc, "22(a)")).toEqual(["tax.onIncome", "item", "212000", "212001"]);
    expect(label(doc, "22(a)")).toBe("Tax at normal rates on 18 of PartB-TI");
    // the alternate minimum tax block is none of the app's topics
    expect(at(doc, "21(d)")).toEqual(["other", "total", "0", "0"]);
    expect(detail(doc, "21(a)")).toEqual({ heading: "TAX DETAILS U/S 115JC" });
    // (i), (ii), (iii) printed a second time under one row: the second set is told apart as the older forms did
    expect(codes(doc).filter((c) => c.startsWith("22(g)"))).toEqual(["22(g)(i)", "22(g)(ii)", "22(g)(iii)", "22(g)(ia)", "22(g)(iia)", "22(g)(iiia)", "22(g)(iv)"]);
    expect(detail(doc, "22(g)(iii)")).toEqual({ heading: "TAX PAYABLE ON TOTAL INCOME", under: "Surcharge > Surcharge computed before marginal relief" });
    expect(detail(doc, "22(g)(iiia)")).toEqual({ heading: "TAX PAYABLE ON TOTAL INCOME", under: "Surcharge > Surcharge after marginal relief" });
    expect(label(doc, "22(g)(iiia)")).toBe("On [(22f) - (16(ii) of schedule SI - tax on income referred in 22g(ii)above)]");
    expect(at(doc, "22(g)(iv)")).toEqual(["tax.surcharge", "total", "0", "0"]);
    expect(at(doc, "22(i)")).toEqual(["other", "total", "228280", "228281"]);
    // a row at the foot of a page, its sub-rows at the head of the next
    expect(at(doc, "23")).toEqual(["other", "total", "228280", "228281"]);
    expect(at(doc, "23(a)")).toEqual(["other", "total", "228280", "228281"]);
    expect(detail(doc, "23(c)")).toEqual({ heading: "TAX PAYABLE ON TOTAL INCOME", under: "Gross tax payable (higher of 21d and 22i)" });
    expect(label(doc, "23(b)")).toBe("Tax deferred - relatable to income on perquisites referred in section 17(2)(vi) received from employer, being an eligible start-up referred to in section 80-IAC");
    expect(at(doc, "27")).toEqual(["tax.liability", "total", "228280", "228281"]);
    // a fee this year's form adds
    expect(at(doc, "28(e)")).toEqual(["tax.interest", "item", "0", "0"]);
    expect(detail(doc, "28(e)")).toEqual({ heading: "INTEREST AND FEE PAYABLE", section: "234-I" });
    expect(at(doc, "28(f)")).toEqual(["tax.interest", "total", "0", "0"]);
    expect(at(doc, "30(b)")).toEqual(["tax.tds", "total", "250000", "250000"]);
    expect(at(doc, "31")).toEqual(["tax.refund", "total", "21720", "21719"]);
    expect(at(doc, "32")).toBeNull();
    expect(at(doc, "35")).toEqual(["tax.refund", "total", null, "21720"]);
    // a label across the table whose first line stands above the row's number
    expect(label(doc, "36")).toBe("Less: Amount of refund adjusted against demand(s) of earlier AY(s) and interest payable under section 220(2) after following due process under section 245(1).");
    expect(at(doc, "37")).toEqual(["tax.refund", "total", null, "21720"]);
  });

  it("reads the order on an updated return: its own table, rows out of order, the demand and the unmatched TDS", async () => {
    const doc = await intimationPdf.read(order("updated"));
    // the form's taxation-option row is not printed on this order
    expect({ ...doc, entries: undefined }).toEqual({ kind: "intimation", fy: 2024, asOf: "2026-10-14", form: "143(1)", filing: "updated", filedOn: "2026-05-19", entries: undefined, warnings: [] });
    expect(doc.entries).toHaveLength(169);
    // the updated return's table, numbered from 01 like the computation after it
    expect(at(doc, "updated.01(A)(e)")).toEqual(["other", "total", "30000", "30000"]);
    expect(detail(doc, "updated.01(A)(e)")).toEqual({ heading: "HEADS OF INCOME", under: "Heads of Income", table: "updated" });
    expect(at(doc, "updated.01(B)")).toEqual(["other", "total", "700000", "700000"]);
    expect(at(doc, "updated.02")).toEqual(["other", "total", "730000", "730000"]);
    expect(at(doc, "updated.06(ii)")).toEqual(["other", "total", "0", "40"]);
    // of the two cases one is the taxpayer's; the other is left at 0 and not checked against its formula
    expect(at(doc, "updated.09(a)")).toEqual(["other", "total", "0", "6840"]);
    expect(at(doc, "updated.09(b)")).toEqual(["other", "total", "6500", "0"]);
    expect(detail(doc, "updated.09(a)")?.under).toBe("Aggregate liability on additional income,");
    expect(label(doc, "updated.10")).toBe("Additional income-tax liability on updated income [25% or 50% or 60% or 70% of (9-7)]");
    expect(at(doc, "updated.12")).toEqual(["other", "total", "8125", "8125"]);
    expect(at(doc, "updated.13")).toEqual(["tax.demand", "total", "0", "425"]);
    // the first page's demand; the link beside it is no figure
    expect(at(doc, "updated.14")).toEqual(["tax.demand", "total", null, "385"]);
    expect(label(doc, "updated.14")).toBe("Net Amount Payable (13-6ii+5)");
    // the computation, rows 09 to 11 printed out of order
    expect(at(doc, "03")).toEqual(["business", "total", "650000", "650000"]);
    expect(at(doc, "11")).toEqual(["income.gross", "total", "760002", "760002"]);
    expect(at(doc, "15")).toEqual(["income.total", "total", "730000", "730000"]);
    expect(at(doc, "22(a)")).toEqual(["tax.onIncome", "item", "58500", "58498"]);
    expect(at(doc, "28(b)")).toEqual(["tax.interest", "item", "2100", "2400"]);
    expect(at(doc, "29")).toEqual(["other", "total", "63540", "63838"]);
    expect(at(doc, "30(b)")).toEqual(["tax.tds", "total", "12001", "12000"]);
    expect(at(doc, "30(d)")).toEqual(["tax.selfAssessment", "total", "45000", "45000"]);
    // the link beside the taxes paid is no part of the row
    expect(at(doc, "30(e)")).toEqual(["tax.paid", "total", "57001", "57000"]);
    expect(label(doc, "30(e)")).toBe("Total Taxes Paid [30e=(30a+30b+30c+30d)]");
    expect(codes(doc).filter((c) => /^(?:09|10|11)$/.test(c))).toEqual(["11", "09", "10"]);
    // a line of Table B: what was claimed and what the department matched, without the deductor's number
    expect(at(doc, "B.1")).toEqual(["other", "item", "12001", "12000"]);
    expect(label(doc, "B.1")).toBe("Details of Unmatched TDS/ TCS");
    expect(detail(doc, "B.1")).toEqual({ table: "B", mismatch: "1", year: "2024", reason: "Form 26AS contains partial amount of TDS/TCS with respect to the TAN mentioned in schedule TDS 1/ TDS 2/ TCS" });
    // the short table: what the computation does not print stays, the rest is checked and dropped
    expect(codes(doc).filter((c) => c.startsWith("summary."))).toEqual(["summary.02", "summary.03", "summary.04"].filter((c) => at(doc, c) !== null));
    expect(at(doc, "summary.01")).toBeNull();
  });

  it("reads the order on a revised return: the revised return's day, the rows after the balance, the 87A table", async () => {
    const doc = await intimationPdf.read(order("revised"));
    // "No" to opting out of the new regime; the day is the revised return's, not the first filing's
    expect({ ...doc, entries: undefined }).toEqual({ kind: "intimation", fy: 2023, asOf: "2025-01-14", form: "143(1)", filing: "revised", filedOn: "2024-11-26", regime: "new", entries: undefined, warnings: [] });
    expect(doc.entries).toHaveLength(136);
    expect(at(doc, "01")).toEqual(["salary", "total", "1100000", "1100000"]);
    expect(at(doc, "04")).toEqual(["gains.total", "total", "90000", "90000"]);
    expect(at(doc, "16")).toEqual(["income.special", "total", "90000", "90000"]);
    expect(at(doc, "18")).toEqual(["income.slab", "total", "1150000", "1150000"]);
    expect(at(doc, "22(e)")).toEqual(["tax.rebate", "total", "0", "0"]);
    expect(at(doc, "27")).toEqual(["tax.liability", "total", "99840", "99840"]);
    expect(at(doc, "30(b)")).toEqual(["tax.tds", "total", "99865", "99864"]);
    // a balance under ten is printed as 0 or as the ten above it
    expect(at(doc, "31")).toEqual(["tax.refund", "total", "0", "20"]);
    expect(at(doc, "32")).toBeNull();
    expect(at(doc, "32(a)")).toEqual(["other", "total", null, "0"]);
    expect(detail(doc, "32(b)")).toEqual({ under: "Adjustment of refund(s) issued / payment(s) made as per the previous order(s)" });
    expect(at(doc, "33")).toEqual(["tax.refund", "total", null, "20"]);
    expect(at(doc, "34")).toEqual(["other", "total", null, "0"]);
    expect(at(doc, "35")).toEqual(["tax.refund", "total", null, "20"]);
    expect(at(doc, "36")).toEqual(["tax.refund", "total", null, "0"]);
    expect(at(doc, "summary.07")).toEqual(["tax.refund", "total", "0", "0"]);
    expect(at(doc, "B.1")).toEqual(["other", "item", "99865", "99864"]);
    expect(detail(doc, "B.1")?.year).toBe("2023");
    // the 87A table repeats the computation's figures: checked against them, and not kept twice
    expect(codes(doc).some((c) => c.startsWith("87A."))).toBe(false);
    const read = readIntimationPages(await extractPdfPages(order("revised").bytes));
    expect(read.tables.map((x) => [x.kind, x.columns, x.rows.length])).toEqual([
      ["summary", 2, 7],
      ["computation", 2, 72],
      ["rebate", 1, 4],
    ]);
    expect(read.mismatches).toHaveLength(1);
  });

  it("holds an order that does not agree with itself, each fault said in words", async () => {
    const doc = await intimationPdf.read(order("misread"));
    expect(doc.warnings).toEqual([
      ...[1, 2, 3, 4].map((page) => t("imports.taxDocs.intimation.pageNumber", { page, pages: 4, printed: page, printedPages: 6 })),
      t("imports.taxDocs.intimation.rowMissing", { first: "Salaries", missing: "06" }),
      t("imports.taxDocs.intimation.repeatFiled", { label: "Total Income", amount: rupees(438500), row: "summary.01", found: rupees(428500) }),
    ]);
    expect(notes(doc)).toEqual([]);
    expect(doc.fy).toBe(2019);
  });

  it("holds a formula neither column follows, says one that a single column does not, and leaves the rounding alone", async () => {
    // both columns of "Gross Total Income [10=(8-9)]" off by a thousand
    const both = await intimationPdf.read(
      await changed("2020", (pages) => {
        for (const f of figuresBeside(pages, 3, "Gross Total Income [10=(8-9)]")) f.str = "4,47,000";
      }),
    );
    // the row that takes it up no longer follows its own formula either
    expect(held(both)).toEqual([
      t("imports.taxDocs.intimation.formulaBoth", { row: "10", label: "Gross Total Income [10=(8-9)]", printed: rupees(447000), expected: rupees(446000) }),
      t("imports.taxDocs.intimation.formulaBoth", { row: "13", label: "Total Income [13=(10-12)]", printed: rupees(428500), expected: rupees(429500) }),
    ]);
    expect(notes(both)).toEqual([]);
    // one column only, by exactly the rounding: a note, and the figures stay
    expect(INTIMATION_ROUNDING).toBe(10);
    const one = await intimationPdf.read(
      await changed("2020", (pages) => {
        figuresBeside(pages, 3, "Gross Total Income [10=(8-9)]")[0]!.str = "4,46,010";
      }),
    );
    expect(held(one)).toEqual([]);
    expect(one.warnings).toContain(t("imports.taxDocs.intimation.formulaFiled", { row: "10", label: "Gross Total Income [10=(8-9)]", printed: rupees(446010), expected: rupees(446000) }));
    expect(at(one, "10")).toEqual(["income.gross", "total", "446010", "446000"]);
    // under ten rupees away is the department's rounding: nothing is said
    const near = await intimationPdf.read(
      await changed("2020", (pages) => {
        for (const f of figuresBeside(pages, 3, "Gross Total Income [10=(8-9)]")) f.str = "4,46,009";
      }),
    );
    expect(near.warnings).toEqual([]);
  });

  it("checks the first page's refund or demand against the last such row of the tables", async () => {
    const refund = await intimationPdf.read(
      await changed("2022", (pages) => {
        piece(pages, 2, "` 13,650").str = "` 13,700";
      }),
    );
    expect(held(refund)).toEqual([t("imports.taxDocs.intimation.refundDiffers", { amount: rupees(13700), found: rupees(13650) })]);
    const demand = await intimationPdf.read(
      await changed("updated", (pages) => {
        piece(pages, 2, "` 385").str = "` 3,850";
      }),
    );
    expect(held(demand)).toEqual([t("imports.taxDocs.intimation.demandDiffers", { amount: rupees(3850), found: rupees(385) })]);
    const none = await intimationPdf.read(
      await changed("2022", (pages) => {
        piece(pages, 2, "` 13,650").str = "`";
      }),
    );
    expect(held(none)).toEqual([t("imports.taxDocs.intimation.refundAmount")]);
  });

  it("holds a table it cannot place: a column heading gone, another lettered table, a piece that is no figure", async () => {
    const noColumn = await intimationPdf.read(
      await changed("2020", (pages) => {
        pages[2]!.items = pages[2]!.items.filter((it) => it.str !== "As Computed u/s 143(1)");
      }),
    );
    expect(held(noColumn)).toContain(t("imports.taxDocs.intimation.noColumns", { page: 3 }));
    expect(notes(noColumn)).toEqual([]);

    const lettered = await intimationPdf.read(
      await changed("revised", (pages) => {
        piece(pages, 5, "Table B : Details of Unmatched TDS/ TCS").str = "Table C : Details of adjustments made";
      }),
    );
    expect(held(lettered)).toEqual([t("imports.taxDocs.intimation.unknownTable", { page: 5, heading: "Table C : Details of adjustments made" })]);

    const figure = await intimationPdf.read(
      await changed("2020", (pages) => {
        figuresBeside(pages, 3, "Income from house property")[1]!.str = "84,OOO";
      }),
    );
    expect(held(figure)).toContain(t("imports.taxDocs.intimation.figure", { row: "02", page: 3, printed: "84,OOO" }));

    // Table B's own arithmetic
    const sum = await intimationPdf.read(
      await changed("revised", (pages) => {
        const line = pages[4]!.items.filter((it) => it.str === "1" && it.x > 1000);
        line[0]!.str = "5";
      }),
    );
    expect(held(sum)).toEqual([t("imports.taxDocs.intimation.mismatchSum", { page: 5, serial: "1", claimed: rupees(99865), matched: rupees(99864), mismatch: rupees(5) })]);
  });

  it("keeps a row whose label the written table does not know under its own label, and says so plainly", async () => {
    const doc = await intimationPdf.read(
      await changed("2020", (pages) => {
        piece(pages, 3, "Loss of current year to be carried forward").str = "Income of a kind the form adds next year";
      }),
    );
    expect(doc.warnings).toEqual([t("imports.taxDocs.intimation.ownRow", { row: "17", label: "Income of a kind the form adds next year" })]);
    expect(held(doc)).toEqual([]);
    expect(at(doc, "17")).toEqual(["other", "total", "0", "0"]);
    expect(label(doc, "17")).toBe("Income of a kind the form adds next year");
  });

  it("takes the section from the title, and says what a form type or a taxation option it has no rule for leaves unset", async () => {
    const other = await intimationPdf.read(
      await changed("2022", (pages) => {
        for (const p of pages) for (const it of p.items) if (it.str === "Intimation u/s 143(1)") it.str = "Intimation u/s 154";
        piece(pages, 2, "ITR3 Original").str = "ITR3";
        piece(pages, 2, "Opted for 115BAC").str = "Option exercised under the scheme";
      }),
    );
    expect(other.form).toBe("154");
    expect(other.filing).toBe("other");
    expect(other.regime).toBeUndefined();
    expect(held(other)).toEqual([]);
    expect(other.warnings).toContain(t("imports.taxDocs.intimation.ownFiling", { printed: "ITR3" }));
    expect(other.warnings).toContain(t("imports.taxDocs.intimation.ownOption", { label: "Option exercised under the scheme" }));
    expect(other.entries).toHaveLength(113);

    const belated = await intimationPdf.read(
      await changed("2022", (pages) => {
        piece(pages, 2, "ITR3 Original").str = "ITR3 Belated";
        for (const it of pages[1]!.items) if (it.str === "No" && it.y > piece(pages, 2, "Sl.No.").y) it.str = "Yes";
      }),
    );
    expect(belated.filing).toBe("belated");
    expect(belated.regime).toBe("new");
  });

  it("does not read an order with no English page, or one whose year, days or computation it cannot find", async () => {
    const hindi = await changed("2020", (pages) => {
      piece(pages, 1, "Page 1 of 4").str = "Page 1 of 1";
      return pages.slice(0, 1);
    });
    expect(await intimationPdf.detect(hindi)).toBe(0.6);
    const doc = await intimationPdf.read(hindi);
    expect(doc.fy).toBe(2019);
    expect(doc.entries).toEqual([]);
    expect(doc.warnings).toEqual([t("imports.taxDocs.intimation.noEnglish")]);
    expect(held(doc)).toHaveLength(1);

    const noYear = await changed("2020", (pages) => {
      for (const p of pages) for (const it of p.items) it.str = it.str.replace(/2020-21/g, "the year");
    });
    await expect(intimationPdf.read(noYear)).rejects.toThrow(t("imports.taxDocs.intimation.noYear"));

    const noDays = await intimationPdf.read(
      await changed("2020", (pages) => {
        piece(pages, 2, "23/03/2021").str = "not printed";
        piece(pages, 2, "03/12/2020").str = "";
      }),
    );
    expect(held(noDays)).toEqual([t("imports.taxDocs.intimation.noOrderDate"), t("imports.taxDocs.intimation.noFilingDate")]);

    const firstPageOnly = await intimationPdf.read(await changed("2020", (pages) => pages.slice(0, 2)));
    expect(held(firstPageOnly)).toContain(t("imports.taxDocs.intimation.noComputation"));
    expect(firstPageOnly.entries).toEqual([]);
  });

  it("works out the formulas the labels print", () => {
    const sum = (text: string) => {
      const f = intimationFormula(text);
      if (!f || f.kind !== "sum") return f;
      return f.terms.map((x) => `${x.sign > 0 ? "+" : "-"}${x.ref.number ?? ""}${x.ref.marks.map((m) => `(${m})`).join("")}`).join("");
    };
    expect(sum("Total (after intra head adjustments) [7=(1+2+3+4+5)]")).toBe("+1+2+3+4+5");
    expect(sum("Total of head wise income [6=(1+2+3+4)-5]")).toBe("+1+2+3+4-5");
    expect(sum("Balance after set off of current year losses (7 - 8)")).toBe("+7-8");
    expect(sum("Total income [11-13(c)-14]")).toBe("+11-13(c)-14");
    expect(sum("Tax Payable after Rebate (22d-22e)")).toBe("+22(d)-22(e)");
    expect(sum("Gross Tax Liability [22i=(22f+22g(iv)+22h)]")).toBe("+22(f)+22(g)(iv)+22(h)");
    expect(sum("Total Interest And Fee Payable [33e=(33(a)+33(b)+33(c)+33(d)]")).toBe("+33(a)+33(b)+33(c)+33(d)");
    expect(sum("Total tax paid [35e= {35(a)+35(b)+35(c)+35(d)}]")).toBe("+35(a)+35(b)+35(c)+35(d)");
    expect(sum("In Case Refund Has Been Issued (3+6ii-(5+8+4))")).toBe("+3+6(ii)-5-8-4");
    expect(sum("Total Additional Income (a+b+c+d+e)")).toBe("+(a)+(b)+(c)+(d)+(e)");
    expect(sum("Net Amount Refundable 37=(35-36)")).toBe("+35-36");
    expect(intimationFormula("Gross tax payable (higher of 21d and 22i)")).toEqual({
      kind: "higher",
      refs: [
        { number: 21, marks: ["d"] },
        { number: 22, marks: ["i"] },
      ],
    });
    // words about rows are no formula: a rate on rows, a row named in passing, a label with none
    expect(intimationFormula("Health and education cess @ 4% on (22f+ 22g(iv))")).toBeNull();
    expect(intimationFormula("Additional income-tax liability on updated income [25% or 50% or 60% or 70% of (9-7)]")).toBeNull();
    expect(intimationFormula("Interest u/s 244A on refund (on item 27 above after considering item 28)")).toBeNull();
    expect(intimationFormula("Tax at normal rates on 18 above")).toBeNull();
    expect(intimationFormula("Deduction u/s 10AA")).toBeNull();
    expect(intimationFormula("Salaries")).toBeNull();
  });

  it("checks every formula it can work out on both columns of the real layout's fixture", async () => {
    const read = readIntimationPages(await extractPdfPages(order("2026").bytes));
    const computation = read.tables.find((x) => x.kind === "computation")!;
    const { checks, unresolved } = formulaChecks(computation);
    expect(checks.length).toBeGreaterThan(30);
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(new Set(checks.map((c) => c.column))).toEqual(new Set(["filed", "computed"]));
    expect(unresolved.map((r) => r.code)).toEqual([]);
  });

  it("places a row by its label and where it stands, from one written table", () => {
    const place = (labelText: string, heading = "", under: string[] = []) => intimationPlace("computation", { label: labelText, heading, under });
    expect(place("Salaries")).toEqual({ topic: "salary", level: "total" });
    expect(place("Salary")).toEqual({ topic: "salary", level: "total" });
    expect(place("Profit and gains from business or profession")).toEqual({ topic: "business", level: "total" });
    expect(place("Income from capital gains")).toEqual({ topic: "gains.total", level: "total" });
    expect(place("Total income [11-13(c)-14]", "DEDUCTIONS UNDER CHAPTER VIA")).toEqual({ topic: "income.total", level: "total" });
    expect(place("Total (13a + 13b)", "DEDUCTIONS UNDER CHAPTER VIA")).toEqual({ topic: "deductions", level: "total" });
    expect(place("Total (ia + iia)", "TAX PAYABLE ON TOTAL INCOME", ["Surcharge", "Surcharge after marginal relief"])).toEqual({ topic: "tax.surcharge", level: "total" });
    expect(place("10% or 15% as applicable", "TAX PAYABLE ON TOTAL INCOME", ["Surcharge"])).toEqual({ topic: "tax.surcharge", level: "item" });
    expect(place("Section 91", "TAX RELIEF")).toEqual({ topic: "tax.relief", level: "item", detail: { section: "91" } });
    expect(place("Fee u/s 234F")).toEqual({ topic: "tax.interest", level: "item", detail: { section: "234F" } });
    expect(place("Interest u/s 244A on refund (on item 31 above after considering item 32)")).toEqual({ topic: "interest.refund", level: "total" });
    expect(place("Tax payable on deemed total income u/s 115JC", "TAX DETAILS U/S 115JC")).toEqual({ topic: "other", level: "total" });
    expect(place("Delay attributable to taxpayer (in months)")).toBe("skip");
    expect(place("Balance")).toBe("balance");
    expect(place("Net Amount Payable / Refundable")).toBe("net");
    expect(place("A row of a later form")).toBeNull();
    // the updated return's table: only the tax still payable is one of the app's topics
    expect(intimationPlace("updated", { label: "Income from Salary", heading: "HEADS OF INCOME", under: ["Heads of Income"] })).toEqual({ topic: "other", level: "total" });
    expect(intimationPlace("updated", { label: "Balance Tax Payable (11-12)", heading: "", under: [] })).toEqual({ topic: "tax.demand", level: "total" });
  });

  it("reads the regime from the taxation option, however the year's form words it", () => {
    expect(intimationRegime("Opted for 115BAC", true)).toBe("new");
    expect(intimationRegime("Opted for 115BAC", false)).toBe("old");
    expect(intimationRegime("Opting out of new tax regime as per sec. 115BAC(6)", true)).toBe("old");
    expect(intimationRegime("Opting out of new tax regime as per sec. 115BAC(6)", false)).toBe("new");
    expect(intimationRegime("Opting for Old Tax Regime", true)).toBe("old");
    expect(intimationRegime("Opting for Old Tax Regime", false)).toBe("new");
    expect(intimationRegime("Option exercised under the scheme", true)).toBeUndefined();
  });

  it("words every holding fault so the import treats it as unread, and every plain note so it does not", () => {
    const texts = en.imports.taxDocs.intimation as Record<string, string>;
    const plain = ["formulaFiled", "formulaComputed", "ownRow", "ownOption", "ownFiling", "balanceWay"];
    for (const [key, text] of Object.entries(texts)) expect([key, isUnreadNote(text)]).toEqual([key, !plain.includes(key)]);
  });
});
