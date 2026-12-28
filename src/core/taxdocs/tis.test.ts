// The Taxpayer Information Summary (TIS). Fixtures are synthetic (scripts/fixtures/tax-tis-pdf.mjs): three summaries in the
// layouts of the department's files of FY 2021-22 to 2025-26, and one that does not agree with itself. The summaries changed
// or made of pieces of text below are synthetic too: layouts and faults the fixtures do not hold.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { primePdfPages } from "@/core/importers/bespoke/helpers";
import type { ParseInput } from "@/core/importers/bespoke/types";
import { isUnreadNote } from "@/core/importers/folder";
import { extractPdfPages, type PdfPage, type PdfTextItem } from "@/core/importers/pdf/extract";
import { D } from "@/core/model/decimal";
import { en, t } from "@/strings";
import { financialYear, money } from "@/strings/format";
import { TAX_DOC_MIN_CONFIDENCE, TAX_DOC_READERS, taxDocReaderFor } from "./registry";
import { tisCode, tisParty, tisPdf, tisTopic } from "./tis";
import type { TaxDoc, TaxDocEntry } from "./types";

const fixture = (area: string, name: string): ParseInput => ({ filename: name, bytes: new Uint8Array(readFileSync(join(process.cwd(), "fixtures", area, name))) });
const rupees = (amount: number) => money(D(amount));

const total = (e: TaxDocEntry) => [e.topic, e.code, e.basis, e.amount.toFixed()];
/** A category's totals as the summary's table gives them. */
const totals = (doc: TaxDoc) => doc.entries.filter((e) => e.level === "total").map(total);
/** A line's figures side by side: reported, processed, accepted; null where the summary prints "-". */
function lines(doc: TaxDoc, category: string) {
  const out: { code: string; label: string; party: string | undefined; part: string | undefined; amountIs: string | undefined; figures: (string | null)[] }[] = [];
  for (const e of doc.entries) {
    if (e.level !== "item" || e.detail?.category !== category) continue;
    const last = out.at(-1);
    // a line's entries follow one another, reported first
    const same = last && e.basis !== "reported" && last.code === e.code && last.label === e.label && last.party === e.party && last.figures[e.basis === "processed" ? 1 : 2] === null;
    const line = same ? last : { code: e.code, label: e.label, party: e.party, part: e.detail.part, amountIs: e.detail.amountIs, figures: [null, null, null] as (string | null)[] };
    if (!same) out.push(line);
    line.figures[e.basis === "reported" ? 0 : e.basis === "processed" ? 1 : 2] = e.amount.toFixed();
  }
  return out.map((l) => [l.part, l.code, l.label, l.party, l.amountIs, ...l.figures]);
}
const sumOf = (doc: TaxDoc, topic: string, level: string, basis: string) => {
  const mine = doc.entries.filter((e) => e.topic === topic && e.level === level && e.basis === basis);
  return [mine.length, mine.reduce((a, e) => a.plus(e.amount), D(0)).toFixed()];
};

/** A fixture's pages, changed: a summary the department could print and the fixtures do not hold. */
async function changed(name: string, as: string, change: (pages: PdfPage[]) => PdfPage[] | void): Promise<ParseInput> {
  const read = await extractPdfPages(fixture("tax", name).bytes);
  const pages: PdfPage[] = read.map((p) => ({ ...p, items: p.items.map((it) => ({ ...it })) }));
  const input: ParseInput = { filename: `${as}.pdf`, bytes: new TextEncoder().encode(as) };
  primePdfPages(input, change(pages) ?? pages);
  return input;
}
const piece = (pages: PdfPage[], page: number, str: string, nth = 0): PdfTextItem => {
  const found = pages[page - 1]!.items.filter((it) => it.str === str)[nth];
  if (!found) throw new Error(`no "${str}" on page ${page}`);
  return found;
};

describe("Taxpayer Information Summary (PDF)", () => {
  const y2021 = fixture("tax", "tis_2021_like.pdf");
  const y2023 = fixture("tax", "tis_2023_like.pdf");
  const y2025 = fixture("tax", "tis_2025_like.pdf");
  const misread = fixture("tax", "tis_misread_like.pdf");

  it("is recognised by what it prints, whatever the file is called, and by nothing else's", async () => {
    for (const input of [y2021, y2023, y2025, misread]) {
      expect(await tisPdf.detect(input)).toBe(0.95);
      expect(await tisPdf.detect({ ...input, filename: "statement.pdf" })).toBe(0.95);
      expect((await taxDocReaderFor(input))?.id).toBe("tis_pdf");
    }
    expect(TAX_DOC_READERS.filter((r) => r.kind === "tis").map((r) => r.id)).toEqual(["tis_pdf"]);
    // statements the app reads, and a file that is no PDF
    for (const [area, name] of [
      ["dbs", "dbs_consolidated_like.pdf"],
      ["cas", "cams_cas_like.pdf"],
      ["cas", "nsdl_cas_like.pdf"],
      ["hdfc", "hdfc_savings_like.pdf"],
      ["cards", "amex_credit_like.pdf"],
      ["tax", "itr2-ay2026-27-v1.5-CSV_112A.csv"],
    ] as const) {
      expect([name, await tisPdf.detect(fixture(area, name))]).toEqual([name, 0]);
    }
    expect(await tisPdf.detect({ filename: "return.json", bytes: new TextEncoder().encode('{"ITR":{"ITR2":{"Form_ITR2":{"AssessmentYear":"2026"}}}}') })).toBe(0);
    // the other kinds of tax document: whatever fixtures of theirs there are
    for (const name of readdirSync(join(process.cwd(), "fixtures", "tax")).filter((n) => !n.startsWith("tis_"))) {
      const claim = await tisPdf.detect(fixture("tax", name)).catch(() => 0);
      expect([name, claim < TAX_DOC_MIN_CONFIDENCE]).toEqual([name, true]);
    }
    // an annual information statement's first page: the same heading line, another title and other tables
    const ais = pieces("ais", [
      [
        [10, 96, "Annual Information Statement (AIS)"],
        [800, 96, "Financial Year"],
        [890, 96, "2025-26"],
        [15, 398, "SR. NO."],
        [54, 398, "INFORMATION CODE"],
        [253, 398, "INFORMATION DESCRIPTION"],
      ],
    ]);
    expect(await tisPdf.detect(ais)).toBe(0);
    // the title with nothing under it is still the summary: it is read, and held for having no table of categories
    const bare = pieces("bare", [
      [
        [10, 96, "Taxpayer Information Summary (TIS)"],
        [445, 96, "Financial Year"],
        [535, 96, "2025-26"],
        [10, 829, "Generation Date : 15/06/2026, 09:30:12"],
        [520, 829, "Page 1 of 1"],
      ],
    ]);
    expect(await tisPdf.detect(bare)).toBe(0.95);
    const doc = await tisPdf.read(bare);
    expect([doc.fy, doc.asOf, doc.entries, doc.warnings]).toEqual([2025, "2026-06-15", [], [t("imports.taxDocs.tis.noSummary")]]);
    expect(doc.warnings.every(isUnreadNote)).toBe(true);
  });

  it("reads the layout of FY 2021-22: each category's totals and every figure of every line", async () => {
    const doc = await tisPdf.read(y2021);
    expect([doc.kind, doc.fy, doc.asOf, doc.form, doc.filing, doc.regime]).toEqual(["tis", 2021, "2022-08-17", undefined, undefined, undefined]);
    expect(doc.warnings).toEqual([]);
    expect(totals(doc)).toEqual([
      ["dividend", "Dividend", "processed", "709"],
      ["dividend", "Dividend", "accepted", "709"],
      ["interest.savings", "Interest from savings bank", "processed", "21725"],
      ["interest.savings", "Interest from savings bank", "accepted", "21725"],
      ["interest.deposit", "Interest from deposit", "processed", "29665"],
      ["interest.deposit", "Interest from deposit", "accepted", "29665"],
      ["gains.sale", "Sale of securities and units of mutual fund", "processed", "73500"],
      ["gains.sale", "Sale of securities and units of mutual fund", "accepted", "73500"],
      ["business", "Business receipts", "processed", "410000"],
      ["business", "Business receipts", "accepted", "410000"],
      ["remittance", "Outward foreign remittance/purchase of foreign currency", "processed", "5075"],
      ["remittance", "Outward foreign remittance/purchase of foreign currency", "accepted", "5075"],
      ["gains.purchase", "Purchase of securities and units of mutual funds", "processed", "16500"],
      ["gains.purchase", "Purchase of securities and units of mutual funds", "accepted", "16500"],
    ]);
    // a total's label is the category as printed, and a total stands before its lines
    expect(doc.entries.filter((e) => e.level === "total").every((e) => e.label === e.code && e.party === undefined && e.detail === undefined)).toBe(true);
    expect(doc.entries.slice(0, 5).map((e) => [e.level, e.basis, e.topic])).toEqual([
      ["total", "processed", "dividend"],
      ["total", "accepted", "dividend"],
      ["item", "reported", "dividend"],
      ["item", "processed", "dividend"],
      ["item", "accepted", "dividend"],
    ]);
    // a reporter's name is joined across its lines and loses the identifier after it
    expect(lines(doc, "Dividend")).toEqual([
      ["SFT", "SFT-015", "Dividend income", "EXAMPLE INDUSTRIES LIMITED", "Total Dividend amount", "640", "640", "640"],
      ["SFT", "SFT-015", "Dividend income", "EXAMPLE TEXTILES AND YARN LIMITED", "Total Dividend amount", "52", "52", "52"],
      ["SFT", "SFT-015", "Dividend income", "EXAMPLE POWER AND LIGHTING CORPORATION LIMITED", "Total Dividend amount", "17", "17", "17"],
    ]);
    // heading: "REPORTED BY / SOURCE", "TAXPAYER/ CONFIRMED / BY SOURCE"
    expect(lines(doc, "Interest from savings bank")).toEqual([
      ["SFT", "SFT-016", "Interest income - Savings", "EXAMPLE BANK LIMITED", "Interest", "14820", "14820", "14820"],
      ["SFT", "SFT-016", "Interest income - Savings", "BETA EXAMPLE BANK LTD", "Interest", "6905", "6905", "6905"],
    ]);
    // a line from a TDS statement that is no duplicate counts; "TDS/" and "TCS" are one part, "Amount paid/" and "credited" one text
    expect(lines(doc, "Interest from deposit")).toEqual([
      ["SFT", "SFT-016", "Interest income - Term Deposit", "BETA EXAMPLE BANK LTD", "Interest", "9640", "9640", "9640"],
      ["SFT", "SFT-016", "Interest income - Term Deposit", "EXAMPLE BANK LIMITED", "Interest", "2715", "2715", "2715"],
      ["SFT", "SFT-016", "Interest income - Recurring Deposit", "EXAMPLE BANK LIMITED", "Interest", "15480", "15480", "15480"],
      ["TDS/TCS", "Section 194A", "Interest other than “Interest on Securities” received", "THIRD EXAMPLE BANK", "Amount paid/credited", "1830", "1830", "1830"],
    ]);
    // a description with no code is its own
    expect(lines(doc, "Sale of securities and units of mutual fund")).toEqual([["SFT", "Sale of other unit (RTA)", "Sale of other unit (RTA)", "Example Registrar Services Limited", "Value of consideration", "73500", "73500", "73500"]]);
    // heading: "INFORMATION DESCRIPTION" on one line
    expect(lines(doc, "Business receipts")).toEqual([["TDS/TCS", "Section 194J", "Receipt of fees for professional or technical services", "EXAMPLE VENTURES PRIVATE LIMITED", "Amount paid/credited", "410000", "410000", "410000"]]);
    // heading: "ACCEPTED BY TAXPAYER/ / CONFIRMED BY SOURCE"; a code with brackets of its own
    expect(lines(doc, "Outward foreign remittance/purchase of foreign currency")).toEqual([["TDS/TCS", "u/s 206C(1G(a))", "Remittance under LRS", "EXAMPLE BANK LIMITED", "Remittance amount", "5075", "5075", "5075"]]);
    // the table goes on to the next page under its heading; a bracket set against a name is the name's
    expect(lines(doc, "Purchase of securities and units of mutual funds")).toEqual([
      ["SFT", "SFT-018", "Purchase of mutual funds", "Example Registrar Services Limited - Example Investment Managers Private Limited(D)", "Total purchase amount", "7500", "7500", "7500"],
      ["SFT", "SFT-018", "Purchase of mutual funds", "Example Fintech Pvt. Ltd - FIRST EXAMPLE MUTUAL FUND(127)", "Total purchase amount", "6000", "6000", "6000"],
      ["SFT", "SFT-018", "Purchase of mutual funds", "Example Fintech Pvt. Ltd - OTHER MUTUAL FUND(130)", "Total purchase amount", "3000", "3000", "3000"],
    ]);
    expect(doc.entries).toHaveLength(14 + 15 * 3);
  });

  it("reads the layout of FY 2023-24: duplicates dropped by the department, a table over two pages, a category at a page's foot", async () => {
    const doc = await tisPdf.read(y2023);
    expect([doc.fy, doc.asOf, doc.warnings]).toEqual([2023, "2024-08-02", [t("imports.taxDocs.tis.ownCategory", { category: "Receipts from life insurance policy" })]]);
    expect(totals(doc).filter(([, , basis]) => basis === "processed")).toEqual([
      ["dividend", "Dividend", "processed", "10195"],
      ["interest.savings", "Interest from savings bank", "processed", "32128"],
      ["interest.deposit", "Interest from deposit", "processed", "35445"],
      ["gains.sale", "Sale of securities and units of mutual fund", "processed", "39640"],
      ["business", "Business receipts", "processed", "420000"],
      ["other", "Receipts from life insurance policy", "processed", "118500"],
      ["other", "Miscellaneous payment", "processed", "987000"],
      ["gains.purchase", "Purchase of securities and units of mutual funds", "processed", "141100"],
    ]);
    // 25 lines over two pages: three listed again from a TDS statement and one from a registrar's report have no processed figure
    const dividends = lines(doc, "Dividend");
    expect(dividends).toHaveLength(25);
    expect([sumOf(doc, "dividend", "item", "reported"), sumOf(doc, "dividend", "item", "processed"), sumOf(doc, "dividend", "item", "accepted")]).toEqual([
      [25, "13556"],
      [21, "10195"],
      [21, "10195"],
    ]);
    expect(dividends.slice(2, 4)).toEqual([
      ["SFT", "SFT-015", "Dividend income", "THIRD EXAMPLE COMPANY OF INDIA LIMITED", "Total Dividend amount", "556", "556", "556"],
      ["TDS/TCS", "Section 194", "Dividend received", "THIRD EXAMPLE COMPANY LIMITED", "Amount paid/credited", "556", null, null],
    ]);
    expect(dividends.slice(-2)).toEqual([
      ["TDS/TCS", "Section 194K", "Income received in respect of units of mutual funds", "EXAMPLE MUTUAL FUND", "Amount paid/credited", "3125", "3125", "3125"],
      ["SFT", "SFT-018", "Dividend on units of mutual fund", "Example Fintech Pvt. Ltd - EXAMPLE MUTUAL FUND(RMF)", "Total Dividend amount", "2260", null, null],
    ]);
    // the category's row is the last thing on its page; its lines are the next page's first table
    expect(lines(doc, "Interest from deposit")).toEqual([
      ["SFT", "SFT-016", "Interest income - Term Deposit", "EXAMPLE BANK LIMITED", "Interest", "27350", "27350", "27350"],
      ["SFT", "SFT-016", "Interest income - Term Deposit", "THIRD EXAMPLE BANK", "Interest", "6120", "6120", "6120"],
      ["TDS/TCS", "Section 194A", "Interest other than “Interest on Securities” received", "THIRD EXAMPLE BANK", "Amount paid/credited", "6120", null, null],
      ["SFT", "SFT-016", "Interest income - Recurring Deposit", "EXAMPLE BANK LIMITED", "Interest", "1975", "1975", "1975"],
    ]);
    expect(lines(doc, "Sale of securities and units of mutual fund").map((l) => [l[1], l[3], l[5]])).toEqual([
      ["Sale of listed equity share (Depository)", "EXAMPLE DEPOSITORY SERVICES(I) LIMITED", "18400"],
      ["Sale of unit of equity oriented mutual fund (Depository)", "EXAMPLE DEPOSITORY SERVICES(I) LIMITED", "12650"],
      ["Sale of other unit (Depository)", "EXAMPLE DEPOSITORY SERVICES(I) LIMITED", "5210"],
      ["Sale of other unit (RTA)", "Example Registrar Services Limited", "3380"],
    ]);
    expect(lines(doc, "Receipts from life insurance policy")).toEqual([["TDS/TCS", "Section 194DA", "Payment in respect of life insurance policy", "EXAMPLE LIFE INSURANCE LIMITED", "Amount paid/credited", "118500", "118500", "118500"]]);
    expect(lines(doc, "Miscellaneous payment")).toEqual([["SFT", "SFT-006", "Payments made in respect of credit card", "EXAMPLE BANK LIMITED", "Total payment", "987000", "987000", "987000"]]);
    // "SFT - 017" and "SFT - 018" broken over lines are the codes "SFT-017" and "SFT-018"
    expect(lines(doc, "Purchase of securities and units of mutual funds").map((l) => [l[1], l[2], l[3], l[5]])).toEqual([
      ["SFT-017", "Purchase of securities", "EXAMPLE DEPOSITORY SERVICES(I) LIMITED", "21400"],
      ["SFT-018", "Purchase of mutual funds", "Example Fintech Pvt. Ltd - First Example Mutual Fund(101)", "64000"],
      ["SFT-018", "Purchase of mutual funds", "Example Registrar Services Limited - Example Asset Management Pvt. Ltd.(PP)", "36000"],
      ["SFT-018", "Purchase of mutual funds", "Example Fintech Pvt. Ltd - Example MF(166)", "12500"],
      ["SFT-018", "Purchase of mutual funds", "Example Registrar Services Limited - Second Mutual Fund(L)", "7200"],
    ]);
  });

  it("reads the layout of FY 2025-26: interest from others, a remittance's other lines, a figure of nothing", async () => {
    const doc = await tisPdf.read(y2025);
    expect([doc.fy, doc.asOf, doc.warnings]).toEqual([2025, "2026-06-15", []]);
    expect(totals(doc).filter(([, , basis]) => basis === "accepted")).toEqual([
      ["dividend", "Dividend", "accepted", "8825"],
      ["interest.savings", "Interest from savings bank", "accepted", "10562"],
      ["interest.deposit", "Interest from deposit", "accepted", "79275"],
      ["interest.other", "Interest from others", "accepted", "53030"],
      ["gains.sale", "Sale of securities and units of mutual fund", "accepted", "148050"],
      ["business", "Business receipts", "accepted", "940000"],
      ["other", "Miscellaneous payment", "accepted", "2517000"],
      ["remittance", "Outward foreign remittance/purchase of foreign currency", "accepted", "152400"],
      ["gains.purchase", "Purchase of securities and units of mutual funds", "accepted", "156100"],
    ]);
    // here the fund's own TDS statement is the line dropped, and the registrar's report the one that counts
    expect(lines(doc, "Dividend").slice(-2)).toEqual([
      ["SFT", "SFT-018", "Dividend on units of mutual fund", "Example Fintech Pvt. Ltd - EXAMPLE MUTUAL FUND(RMF)", "Total Dividend amount", "2860", "2860", "2860"],
      ["TDS/TCS", "Section 194K", "Income received in respect of units of mutual funds", "EXAMPLE MUTUAL FUND", "Amount paid/credited", "2860", null, null],
    ]);
    // "(SFT-016)" at a line's end and "- Term Deposit" on the next; a reporter and its identifier on one line
    expect(lines(doc, "Interest from deposit").slice(2, 6)).toEqual([
      ["SFT", "SFT-016", "Interest income - Term Deposit", "THIRD EXAMPLE BANK", "Interest", "9860", "9860", "9860"],
      ["TDS/TCS", "Section 194A", "Interest other than “Interest on Securities” received", "THIRD BANK", "Amount paid/credited", "9860", null, null],
      ["SFT", "SFT-016", "Interest income - Term Deposit", "EXAMPLE HOUSING FINANCE COMPANY LIMITED", "Interest", "13400", "13400", "13400"],
      ["TDS/TCS", "Section 194A", "Interest other than “Interest on Securities” received", "EXAMPLE HOUSING FINANCE", "Amount paid/credited", "13400", null, null],
    ]);
    expect(lines(doc, "Interest from others")).toEqual([
      ["TDS/TCS", "Section 193", "Interest received on securities", "EXAMPLE CAPITAL LIMITED", "Amount paid/credited", "27450", "27450", "27450"],
      ["TDS/TCS", "Section 193", "Interest received on securities", "EXAMPLE LEASING PRIVATE LIMITED", "Amount paid/credited", "18900", "18900", "18900"],
      ["TDS/TCS", "Section 193", "Interest received on securities", "SECOND EXAMPLE CAPITAL LIMITED", "Amount paid/credited", "6680", "6680", "6680"],
    ]);
    expect(lines(doc, "Business receipts").map((l) => [l[1], l[2], l[3]])).toEqual([
      ["Section 194J", "Receipt of fees for professional or technical services", "EXAMPLE VENTURES PRIVATE LIMITED"],
      ["Section 194J", "Receipt of fees for professional or technical services", "EXAMPLE TRADING COMPANY PRIVATE LIMITED"],
      ["Section 194C", "Receipts from contract", "OTHER EXAMPLE VENTURES PRIVATE LIMITED"],
    ]);
    // heading: "INFORMATION DESCRIPTION" on one line and "INFORMATION / SOURCE" on two; lines of the part "Other" are reported only
    expect(lines(doc, "Outward foreign remittance/purchase of foreign currency")).toEqual([
      ["TDS/TCS", "u/s 206C(1G(a))", "Remittance under LRS", "EXAMPLE BANK LIMITED", "Remittance amount", "152400", "152400", "152400"],
      ["Other", "Purpose Code: S0305", "Outward foreign remittance - Travel for education (including fees, hostel expenses etc.) (Travel)", "EXAMPLE BANK LIMITED", "Remittance amount", "91000", null, null],
      ["Other", "Purpose Code: S0306", "Outward foreign remittance - Other travel (including holiday trips) (Travel)", "EXAMPLE BANK LIMITED", "Remittance amount", "36500", null, null],
    ]);
    // a figure of 0 is a figure
    expect(lines(doc, "Purchase of securities and units of mutual funds")).toEqual([
      ["SFT", "SFT-007", "Purchase of bonds or debentures", "EXAMPLE SERVICES PRIVATE LIMITED", "Total purchase amount", "0", "0", "0"],
      ["SFT", "SFT-017", "Purchase of securities", "EXAMPLE DEPOSITORY SERVICES(I) LIMITED", "Total purchase amount", "38600", "38600", "38600"],
      ["SFT", "SFT-018", "Purchase of mutual funds", "Example Fintech Pvt. Ltd - Second Example MUTUAL FUND(108)", "Total purchase amount", "117500", "117500", "117500"],
    ]);
    expect([sumOf(doc, "remittance", "item", "reported"), sumOf(doc, "remittance", "item", "processed")]).toEqual([
      [3, "279900"],
      [1, "152400"],
    ]);
  });

  it("keeps nothing that says whose summary it is", async () => {
    for (const input of [y2021, y2023, y2025, misread]) {
      const doc = await tisPdf.read(input);
      const kept = JSON.stringify(doc);
      // the holder's name, PAN, Aadhaar, mobile number, e-mail and address; the download's id; a reporter's PAN or TAN
      for (const personal of ["SAMPLE", "ABCDE1234F", "XXXX", "9000000000", "example.com", "000001", "01/01/1990", "0123456789abcdef", "AAAAA", "MUME", "DELE"]) expect([personal, kept.includes(personal)]).toEqual([personal, false]);
      expect(doc.entries.filter((e) => e.level === "item").every((e) => e.party !== undefined && !/\)$|\(\s*$/.test(e.party.replace(/\((?:D|PP|L|RMF|I|\d{3})\)$/, "")))).toBe(true);
    }
  });

  it("holds a summary that does not agree with itself", async () => {
    const doc = await tisPdf.read(misread);
    expect(doc.warnings).toEqual([
      ...[1, 2, 3, 4].map((page) => t("imports.taxDocs.tis.pageNumber", { page, pages: 4, printed: page, printedPages: 5 })),
      t("imports.taxDocs.tis.processedDiffers", { category: "Dividend", total: rupees(809), sum: rupees(709) }),
      t("imports.taxDocs.tis.repeatDiffers", { category: "Interest from deposit", processed: rupees(29665), accepted: rupees(29665), againProcessed: rupees(29665), againAccepted: rupees(29715) }),
    ]);
    expect(doc.warnings.every(isUnreadNote)).toBe(true);
    // what was read is given all the same: the file is held by its notes
    expect(totals(doc).slice(0, 2)).toEqual([
      ["dividend", "Dividend", "processed", "809"],
      ["dividend", "Dividend", "accepted", "709"],
    ]);
  });

  it("says when a page is missing: the page numbers and the totals both show it", async () => {
    const short = await changed("tis_2021_like.pdf", "short", (pages) => pages.slice(0, 3));
    const doc = await tisPdf.read(short);
    expect(doc.warnings).toEqual([
      ...[1, 2, 3].map((page) => t("imports.taxDocs.tis.pageNumber", { page, pages: 3, printed: page, printedPages: 4 })),
      t("imports.taxDocs.tis.processedDiffers", { category: "Purchase of securities and units of mutual funds", total: rupees(16500), sum: rupees(13500) }),
      t("imports.taxDocs.tis.acceptedDiffers", { category: "Purchase of securities and units of mutual funds", total: rupees(16500), sum: rupees(13500) }),
    ]);
    expect(doc.warnings.every(isUnreadNote)).toBe(true);
    // a page with no number at its foot cannot be counted
    const unnumbered = await changed("tis_2021_like.pdf", "unnumbered", (pages) => {
      pages[1]!.items = pages[1]!.items.filter((it) => !/^Page \d+ of \d+$/.test(it.str));
    });
    expect((await tisPdf.read(unnumbered)).warnings).toEqual([t("imports.taxDocs.tis.pageUnnumbered", { page: 2 })]);
    // a page of another year's summary
    const mixed = await changed("tis_2021_like.pdf", "mixed", (pages) => {
      piece(pages, 3, "2021-22").str = "2022-23";
    });
    const held = (await tisPdf.read(mixed)).warnings;
    expect(held).toEqual([t("imports.taxDocs.tis.otherYear", { page: 3, year: financialYear(2022), titleYear: financialYear(2021) })]);
    expect(held.every(isUnreadNote)).toBe(true);
  });

  it("says when a table's heading is not one it knows, and reads nothing under it", async () => {
    const other = await changed("tis_2021_like.pdf", "heading", (pages) => {
      // the dividends' table of lines: its second column under another name
      piece(pages, 2, "PART").str = "TYPE";
    });
    const doc = await tisPdf.read(other);
    expect(doc.warnings).toEqual([
      t("imports.taxDocs.tis.heading", { page: 2, heading: "SR. NO. TYPE INFORMATION INFORMATION SOURCE AMOUNT REPORTED PROCESSED ACCEPTED BY / DESCRIPTION DESCRIPTION BY SOURCE BY SYSTEM TAXPAYER/ / CONFIRMED BY / SOURCE" }),
      t("imports.taxDocs.tis.processedDiffers", { category: "Dividend", total: rupees(709), sum: rupees(0) }),
      t("imports.taxDocs.tis.acceptedDiffers", { category: "Dividend", total: rupees(709), sum: rupees(0) }),
    ]);
    expect(doc.warnings.every(isUnreadNote)).toBe(true);
    expect(lines(doc, "Dividend")).toEqual([]);
    expect(lines(doc, "Interest from savings bank")).toHaveLength(2);
    // a heading that wraps in a way not seen, a word of it under no column
    const moved = await changed("tis_2021_like.pdf", "moved", (pages) => {
      piece(pages, 2, "BY SOURCE").x += 20;
    });
    expect((await tisPdf.read(moved)).warnings.filter((w) => w.startsWith("Page 2: a table's heading"))).toHaveLength(1);
  });

  it("says when a row was not read whole or a row is missing", async () => {
    // a line whose reported figure stands under no column
    const stray = await changed("tis_2021_like.pdf", "stray", (pages) => {
      piece(pages, 2, "640").x -= 30;
    });
    expect((await tisPdf.read(stray)).warnings).toEqual([t("imports.taxDocs.tis.lineRow", { category: "Dividend", serial: 1, page: 2 })]);
    // a line with a figure missing: the total shows it too
    const blank = await changed("tis_2021_like.pdf", "blank", (pages) => {
      const second = piece(pages, 2, "52", 1);
      pages[1]!.items = pages[1]!.items.filter((it) => it !== second);
    });
    const held = (await tisPdf.read(blank)).warnings;
    expect(held).toEqual([t("imports.taxDocs.tis.lineRow", { category: "Dividend", serial: 2, page: 2 }), t("imports.taxDocs.tis.processedDiffers", { category: "Dividend", total: rupees(709), sum: rupees(657) })]);
    expect(held.every(isUnreadNote)).toBe(true);
    // a whole row gone from the page: the rows' numbers and the totals show it
    const gone = await changed("tis_2021_like.pdf", "gone", (pages) => {
      const y = piece(pages, 2, "(AAAAA0000D.AB004)").y;
      const from = piece(pages, 2, "14,820").y;
      pages[1]!.items = pages[1]!.items.filter((it) => it.y < from - 1 || it.y > y + 1);
    });
    expect((await tisPdf.read(gone)).warnings).toEqual([
      t("imports.taxDocs.tis.lineNumber", { category: "Interest from savings bank", serial: 2, before: 0 }),
      t("imports.taxDocs.tis.processedDiffers", { category: "Interest from savings bank", total: rupees(21725), sum: rupees(6905) }),
      t("imports.taxDocs.tis.acceptedDiffers", { category: "Interest from savings bank", total: rupees(21725), sum: rupees(6905) }),
    ]);
    // a row of the summary's table gone
    const fewer = await changed("tis_2021_like.pdf", "fewer", (pages) => {
      const y = piece(pages, 1, "Business receipts").y;
      pages[0]!.items = pages[0]!.items.filter((it) => Math.abs(it.y - y) > 1);
    });
    expect((await tisPdf.read(fewer)).warnings).toEqual([t("imports.taxDocs.tis.summaryNumber", { serial: 6, before: 4 }), t("imports.taxDocs.tis.notInSummary", { category: "Business receipts" })]);
    // a line of the annexure that is in no table
    const noted = await changed("tis_2021_like.pdf", "noted", (pages) => {
      const last = pages[3]!.items.filter((it) => it.y < 700).reduce((a, it) => Math.max(a, it.y), 0);
      pages[3]!.items.push({ str: "Note: figures are provisional.", x: 15, y: last + 60, width: 110, fontSize: 8 });
    });
    const one = (await tisPdf.read(noted)).warnings;
    expect(one).toEqual([t("imports.taxDocs.tis.strayLines", { count: 1, page: 4 })]);
    expect(one.every(isUnreadNote)).toBe(true);
  });

  it("keeps a category it has no topic for under its own name, with a note that holds nothing", async () => {
    const renamed = await changed("tis_2023_like.pdf", "renamed", (pages) => {
      for (const p of pages) for (const it of p.items) if (it.str === "Miscellaneous payment") it.str = "Cash deposits";
    });
    const doc = await tisPdf.read(renamed);
    expect(doc.warnings).toEqual(["Receipts from life insurance policy", "Cash deposits"].map((category) => t("imports.taxDocs.tis.ownCategory", { category })));
    expect(doc.warnings.some(isUnreadNote)).toBe(false);
    expect(totals(doc).filter(([, code]) => code === "Cash deposits")).toEqual([
      ["other", "Cash deposits", "processed", "987000"],
      ["other", "Cash deposits", "accepted", "987000"],
    ]);
    expect(doc.entries.filter((e) => e.detail?.category === "Cash deposits").map((e) => [e.topic, e.code, e.basis])).toEqual([
      ["other", "SFT-006", "reported"],
      ["other", "SFT-006", "processed"],
      ["other", "SFT-006", "accepted"],
    ]);
  });

  it("reads a category's name over two lines, figures with paise, and a category with no figure at all", async () => {
    const R = 400;
    const P = 480;
    const A = 580;
    const categoryHead = (y: number): Piece[] => [[15, y, "SR. NO."], [54, y, "INFORMATION CATEGORY"], under(P, y, "PROCESSED BY"), under(A, y, "ACCEPTED BY"), under(P, y + 9, "SYSTEM"), under(A, y + 9, "TAXPAYER/"), under(A, y + 18, "CONFIRMED BY"), under(A, y + 27, "SOURCE")];
    const linesHead = (y: number): Piece[] => [
      [15, y, "SR. NO."],
      [54, y, "PART"],
      [85, y, "INFORMATION DESCRIPTION"],
      [200, y, "INFORMATION SOURCE"],
      [300, y, "AMOUNT"],
      under(R, y, "REPORTED BY"),
      under(P, y, "PROCESSED BY"),
      under(A, y, "ACCEPTED BY TAXPAYER/"),
      [300, y + 9, "DESCRIPTION"],
      under(R, y + 9, "SOURCE"),
      under(P, y + 9, "SYSTEM"),
      under(A, y + 9, "CONFIRMED BY SOURCE"),
    ];
    const foot = (n: number): Piece[] => [
      [10, 809, "Download ID : ABCDE1234F20260714093012"],
      [10, 829, "Generation Date : 15/06/2026, 09:30:12"],
      [520, 829, `Page ${n} of 2`],
    ];
    const pf = ["Receipt of accumulated balance of PF from", "employer"];
    const input = pieces("wrapped", [
      [
        [10, 96, "Taxpayer Information Summary (TIS)"],
        [445, 96, "Financial Year"],
        [535, 96, "2025-26"],
        [10, 185, "ABCDE1234F"],
        [390, 185, "A B SAMPLE"],
        ...categoryHead(363),
        [15, 405, "1"],
        [54, 405, pf[0]!],
        under(P, 405, "1,234.50"),
        under(A, 405, "1,234.50"),
        [54, 414, pf[1]!],
        [15, 428, "2"],
        [54, 428, "Rent received"],
        under(P, 428, "-"),
        under(A, 428, "-"),
        [10, 461, "The information details under each information category is provided on next page."],
        [26, 493, "Reported by Source"],
        [98, 493, "- Value as reported by the information source"],
        ...foot(1),
      ],
      [
        [78, 17, "PAN"],
        [287, 17, "Name"],
        [484, 17, "Financial Year"],
        [59, 32, "ABCDE1234F"],
        [224, 32, "A B SAMPLE"],
        [493, 32, "2025-26"],
        [15, 123, "------- Annexure to Taxpayer Information Summary (TIS) -------"],
        ...categoryHead(165),
        [15, 208, "1"],
        [54, 208, pf[0]!],
        under(P, 208, "1,234.50"),
        under(A, 208, "1,234.50"),
        [54, 217, pf[1]!],
        ...linesHead(232),
        [15, 256, "1"],
        [54, 256, "TDS/"],
        [85, 256, "Payment of accumulated"],
        [200, 256, "EXAMPLE TRUST"],
        [300, 256, "Amount paid/"],
        under(R, 256, "1,234.50"),
        under(P, 256, "1,234.50"),
        under(A, 256, "1,234.50"),
        [54, 265, "TCS"],
        [85, 265, "balance due to an employee"],
        [200, 265, "(MUME0"],
        [300, 265, "credited"],
        [85, 274, "(Section 192A)"],
        [200, 274, "0013P)"],
        ...categoryHead(320),
        [15, 363, "2"],
        [54, 363, "Rent received"],
        under(P, 363, "-"),
        under(A, 363, "-"),
        ...linesHead(378),
        [15, 402, "1"],
        [54, 402, "SFT"],
        [85, 402, "Rent received (Section 194I(b))"],
        [200, 402, "(ABCDE1234F)"],
        [300, 402, "Amount paid/credited"],
        under(R, 402, "96,000"),
        under(P, 402, "-"),
        under(A, 402, "-"),
        ...foot(2),
      ],
    ]);
    expect(await tisPdf.detect(input)).toBe(0.95);
    const doc = await tisPdf.read(input);
    expect([doc.fy, doc.asOf]).toEqual([2025, "2026-06-15"]);
    // the first category is not in the table of topics; the second is, and prints no figure: no total, and its one line reported only
    expect(doc.warnings).toEqual([t("imports.taxDocs.tis.ownCategory", { category: "Receipt of accumulated balance of PF from employer" })]);
    expect(totals(doc)).toEqual([
      ["other", "Receipt of accumulated balance of PF from employer", "processed", "1234.5"],
      ["other", "Receipt of accumulated balance of PF from employer", "accepted", "1234.5"],
    ]);
    // an identifier broken over two lines is left out all the same; a reporter that is an identifier only has no name
    expect(lines(doc, "Receipt of accumulated balance of PF from employer")).toEqual([["TDS/TCS", "Section 192A", "Payment of accumulated balance due to an employee", "EXAMPLE TRUST", "Amount paid/credited", "1234.5", "1234.5", "1234.5"]]);
    expect(lines(doc, "Rent received")).toEqual([["SFT", "Section 194I(b)", "Rent received", undefined, "Amount paid/credited", "96000", null, null]]);
    expect(doc.entries.at(-1)!.topic).toBe("rent");
    expect(JSON.stringify(doc)).not.toMatch(/SAMPLE|ABCDE|MUME|0013P/);
  });

  it("words every fault so that the file is held, and the note on a category of its own so that it is not", () => {
    const texts = Object.entries(en.imports.taxDocs.tis).flatMap(([key, text]) => (typeof text === "string" ? [[key, text] as const] : Object.entries(text).map(([form, words]) => [`${key}.${form}`, words] as const)));
    expect(texts.length).toBeGreaterThan(15);
    expect(texts.filter(([key, text]) => isUnreadNote(text) === (key === "ownCategory")).map(([key]) => key)).toEqual([]);
  });

  it("tells a description's code from its words", () => {
    expect(tisCode("Interest income (SFT-016) - Savings")).toEqual({ code: "SFT-016", label: "Interest income - Savings" });
    expect(tisCode("Purchase of securities (SFT - 017)")).toEqual({ code: "SFT-017", label: "Purchase of securities" });
    expect(tisCode("Remittance under LRS (u/s 206C(1G(a)))")).toEqual({ code: "u/s 206C(1G(a))", label: "Remittance under LRS" });
    expect(tisCode("Rent received (Section 194I(b))")).toEqual({ code: "Section 194I(b)", label: "Rent received" });
    expect(tisCode("Sale of listed equity share (Depository)")).toEqual({ code: "Sale of listed equity share (Depository)", label: "Sale of listed equity share (Depository)" });
    expect(tisCode("Outward foreign remittance - Other travel (Travel) - (Purpose Code: S0306)")).toEqual({ code: "Purpose Code: S0306", label: "Outward foreign remittance - Other travel (Travel)" });
    expect(tisCode("(SFT-005)")).toEqual({ code: "SFT-005", label: "(SFT-005)" });
  });

  it("takes the identifier off a reporter's name and leaves the name's own brackets", () => {
    expect(tisParty("EXAMPLE BANK LIMITED (AAAAA0000D.AB004)")).toBe("EXAMPLE BANK LIMITED");
    expect(tisParty("THIRD EXAMPLE BANK (DELE00006G)")).toBe("THIRD EXAMPLE BANK");
    expect(tisParty("EXAMPLE DEPOSITORY SERVICES(I) LIMITED (AAAAA0000GMUME00003D)")).toBe("EXAMPLE DEPOSITORY SERVICES(I) LIMITED");
    expect(tisParty("EXAMPLE SERVICES (INDIA) LIMITED (AAAAA0000P.AZ012)")).toBe("EXAMPLE SERVICES (INDIA) LIMITED");
    expect(tisParty("Example Fintech Pvt. Ltd - EXAMPLE MUTUAL FUND(127) (AAAAA0000F)")).toBe("Example Fintech Pvt. Ltd - EXAMPLE MUTUAL FUND(127)");
    // no identifier printed: a bracket set against the name is not one
    expect(tisParty("Example Fintech Pvt. Ltd - EXAMPLE MUTUAL FUND(127)")).toBe("Example Fintech Pvt. Ltd - EXAMPLE MUTUAL FUND(127)");
    expect(tisParty("EXAMPLE BANK LIMITED")).toBe("EXAMPLE BANK LIMITED");
    expect(tisParty("(AAAAA0000F)")).toBe("");
  });

  it("gives a category its topic by its whole name", () => {
    expect(
      ["Dividend", "Interest from savings bank", "Interest from deposit", "Interest from others", "Interest from income tax refund", "Sale of securities and units of mutual fund", "Purchase of securities and units of mutual funds", "Business receipts", "Outward foreign remittance/purchase of foreign currency", "Salary", "Rent received", "Miscellaneous payment"].map(tisTopic),
    ).toEqual(["dividend", "interest.savings", "interest.deposit", "interest.other", "interest.refund", "gains.sale", "gains.purchase", "business", "remittance", "salary", "rent", "other"]);
    expect(tisTopic("  interest FROM  savings bank ")).toBe("interest.savings");
    // near names that are other things
    expect(["Sale of land or building", "Sale of vehicle", "Rent payment", "Purchase of vehicle", "Purchase of time deposits", "Receipt of foreign remittance", "Cash deposits", "Business expenses"].map(tisTopic)).toEqual([null, null, null, null, null, null, null, null]);
  });
});

// -- summaries made of pieces of text at their places -------------------------------------------------------------------------

type Piece = [x: number, y: number, text: string];
const WIDTH = 4;
/** A figure or a heading set against the right edge of its column. */
function under(edge: number, y: number, text: string): Piece {
  return [edge - text.length * WIDTH, y, text];
}
function pieces(name: string, pages: Piece[][]): ParseInput {
  const made: PdfPage[] = pages.map((items, i) => ({ pageNumber: i + 1, width: 595, height: 842, items: items.map(([x, y, str]) => ({ str, x, y, width: str.length * WIDTH, fontSize: 8 })) }));
  const input: ParseInput = { filename: `${name}.pdf`, bytes: new TextEncoder().encode(name) };
  primePdfPages(input, made);
  return input;
}
