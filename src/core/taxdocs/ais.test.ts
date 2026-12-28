// The Annual Information Statement's reader. Fixtures are synthetic (scripts/fixtures/tax-ais-pdf.mjs): two years with a
// little of everything the statement prints, one with nothing in it and one that does not agree with itself. The statements
// made of pieces of text below are synthetic too: layouts the fixtures do not hold.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { t } from "@/strings";
import { primePdfPages } from "@/core/importers/bespoke/helpers";
import type { ParseInput } from "@/core/importers/bespoke/types";
import { isUnreadNote } from "@/core/importers/folder";
import { PdfPasswordError, type PdfPage } from "@/core/importers/pdf/extract";
import { aisParty, aisPaymentTopic, aisPdf, aisTopic, isAisText } from "./ais";
import { TAX_DOC_READERS, taxDocReaderFor } from "./registry";
import type { TaxDoc, TaxDocEntry } from "./types";

const fixture = (area: string, name: string): ParseInput => ({ filename: name, bytes: new Uint8Array(readFileSync(join(process.cwd(), "fixtures", area, name))) });
const read = (name: string): Promise<TaxDoc> => aisPdf.read(fixture("tax", name));
const view = (e: TaxDocEntry) => [e.level, e.topic, e.code, e.party ?? "", e.date ?? "", e.amount.toFixed(), e.tax?.toFixed() ?? "", e.inactive ? "inactive" : ""].join(" | ").replace(/[ |]+$/, "");
const of = (doc: TaxDoc, code: string, level: TaxDocEntry["level"] = "item") => doc.entries.filter((e) => e.code === code && e.level === level);

/** What the fixtures print of the person and of numbers that are never kept. */
const NEVER_KEPT = ["ABCDE1234F", "A B SAMPLE", "SAMPLE ROAD", "9000000001", "sample@example.com", "XXXX XXXX", "01/01/1980", "192.0.2.1", "000111222", "1234567/89", "1200000000000001", "MUMB01234C", "AAACE1111M", "AAACE3333P", "DELS12345E", "NOTAVAILABLE", "EXAMPLE BROKER", "C D SAMPLE", "0001234", "00042", "EXMP"];

// -- statements made of pieces of text at their places ------------------------------------------------------------------------

type Piece = [x: number, text: string];
const WIDTH = 4;
const BLOCK_HEAD: Piece[] = [[15, "SR. NO."], [54, "INFORMATION CODE"], [253, "INFORMATION DESCRIPTION"], [462, "INFORMATION SOURCE"], [795, "COUNT"], [901, "AMOUNT"]];
const DIVIDEND_HEAD: Piece[] = [[15, "SR. NO."], [51, "REPORTED ON"], [112, "DIVIDEND AMOUNT"], [192, "STATUS"]];
const block = (serial: number, code: string, count: number, amount: string): Piece[] => [[15, String(serial)], [54, code], [253, `Dividend income (${code})`], [462, "EXAMPLE INDUSTRIES LIMITED (AAACE1234K.AZ001)"], [817, String(count)], [910, amount]];
const dividend = (serial: number, amount: string, status = "Active"): Piece[] => [[15, String(serial)], [51, "31/05/2024"], [150, amount], [192, status]];
const B1: Piece[] = [[10, "Part B1-Information relating to tax deducted or collected at source"]];
const B2: Piece[] = [[10, "Part B2-Information relating to specified financial transaction (SFT)"]];
const B3: Piece[] = [[10, "Part B3-Information relating to payment of taxes"]];
/** The line of the person's own details at the head of a page after the first. */
const PERSON: Piece[] = [[120, "ABCDE1234F"], [352, "A B SAMPLE"], [784, "2023-24"]];
const TITLE: Piece[][] = [[[10, "Annual Information Statement (AIS)"], [800, "Financial Year"], [890, "2023-24"]], [[10, "Part A - General Information"]], [[10, "Permanent Account Number (PAN)"], [300, "Aadhaar Number"]], [[10, "ABCDE1234F"], [300, "XXXX XXXX 0001"]]];

/** A statement of the given pages, each a list of lines; every page gets its foot, and the first the title. */
function statement(pages: Piece[][][], options: { title?: Piece[][]; head?: Piece[][]; foot?: (n: number, of: number) => Piece[][] } = {}): ParseInput {
  const foot = options.foot ?? ((n, count) => [[[10, "Download ID : ABCDE1234F0000000000000001"]], [[10, "Generation Date : 30/06/2024, 11:00:00"], [875, `Page ${n} of ${count}`]]]);
  const built: PdfPage[] = pages.map((lines, i) => {
    const head = options.head ?? [[[135, "PAN"], [462, "Name"], [774, "Financial Year"]], PERSON];
    const all = [...(i === 0 ? (options.title ?? TITLE) : head), ...lines, ...foot(i + 1, pages.length)];
    return { pageNumber: i + 1, width: 950, height: 1350, items: all.flatMap((line, k) => line.map(([x, str]) => ({ str, x, y: 40 + 14 * k, width: str.length * WIDTH, fontSize: 8 }))) };
  });
  const input: ParseInput = { filename: "ais.pdf", bytes: new TextEncoder().encode(`%PDF-pieces ${JSON.stringify(pages).length} ${Math.random()}`) };
  primePdfPages(input, built);
  return input;
}
const held = (doc: TaxDoc) => doc.warnings.filter(isUnreadNote);

describe("the Annual Information Statement is known by its first page", () => {
  it("claims a statement and nothing else", async () => {
    for (const name of ["ais_2022_like.pdf", "ais_2024_like.pdf", "ais_empty_like.pdf", "ais_misread_like.pdf"]) {
      expect(await aisPdf.detect(fixture("tax", name)), name).toBe(0.95);
      expect((await taxDocReaderFor(fixture("tax", name)))?.id, name).toBe("ais_pdf");
    }
    // a bank's statement, a file that is no PDF, and the department's summary of the same year, whose title differs
    expect(await aisPdf.detect(fixture("dbs", "dbs_consolidated_like.pdf"))).toBe(0);
    expect(await aisPdf.detect(fixture("tax", "itr2-ay2026-27-v1.5-CSV_112A.csv"))).toBe(0);
    expect(await aisPdf.detect(statement([[B1]], { title: [[[10, "Taxpayer Information Summary (TIS)"], [800, "Financial Year"], [890, "2023-24"]], [[10, "Part A - General Information"]]] }))).toBe(0);
    expect(await aisPdf.detect(statement([[B1]]))).toBe(0.95);
    // every other tax document's fixture: a locked one asks for its password, which is no claim
    for (const name of readdirSync(join(process.cwd(), "fixtures", "tax")).filter((n) => !n.startsWith("ais_"))) {
      const claim = await aisPdf.detect(fixture("tax", name)).catch((e: unknown) => {
        if (e instanceof PdfPasswordError) return 0;
        throw e;
      });
      expect(claim, name).toBe(0);
    }
    expect(isAisText("Annual Information Statement (AIS) Financial Year 2023-24\nPart A - General Information")).toBe(true);
    expect(isAisText("A note about the Annual Information Statement (AIS) Financial Year 2023-24\nPart A - General Information")).toBe(false);
    expect(isAisText("Annual Information Statement (AIS) Financial Year 2023-24")).toBe(false);
  });

  it("is in the list of readers once", () => {
    expect(TAX_DOC_READERS.filter((r) => r.id === "ais_pdf")).toEqual([aisPdf]);
    expect(aisPdf.kind).toBe("ais");
  });
});

describe("a year with a little of each", () => {
  it("reads every block as a total and every line as an item", async () => {
    const doc = await read("ais_2022_like.pdf");
    expect({ kind: doc.kind, fy: doc.fy, asOf: doc.asOf, warnings: doc.warnings }).toEqual({ kind: "ais", fy: 2022, asOf: "2023-07-21", warnings: [] });
    const long = "SAMPLE TRADING AND MANUFACTURING COMPANY OF THE EASTERN AND WESTERN PROVINCES LIMITED";
    const depository = "EXAMPLE DEPOSITORY SERVICES(I) LIMITED OF THE WESTERN PROVINCE AND ITS PARTICIPANTS";
    expect(doc.entries.map(view)).toEqual([
      "total | interest.deposit | TDS-194A | EXAMPLE BANK LIMITED |  | 3000",
      "item | interest.deposit | TDS-194A | EXAMPLE BANK LIMITED | 2022-06-30 | 1200 | 120",
      "item | interest.deposit | TDS-194A | EXAMPLE BANK LIMITED | 2022-12-31 | 1800 | 180",
      "item | interest.deposit | TDS-194A | EXAMPLE BANK LIMITED | 2022-12-31 | 1750 | 175 | inactive",
      "total | dividend | TDS-194K | SAMPLE MUTUAL FUND(SMF) |  | 450",
      "item | dividend | TDS-194K | SAMPLE MUTUAL FUND(SMF) | 2022-09-15 | 450 | 0",
      "total | remittance | TCS-206CQ | EXAMPLE BANK LIMITED |  | 50000",
      "item | remittance | TCS-206CQ | EXAMPLE BANK LIMITED | 2023-01-10 | 50000 | 2500",
      "item | remittance | TCS-206CQ | EXAMPLE BANK LIMITED | 2023-01-10 | 50000 | 2500 | inactive",
      "total | dividend | SFT-015 | EXAMPLE INDUSTRIES LIMITED |  | 75",
      "item | dividend | SFT-015 | EXAMPLE INDUSTRIES LIMITED | 2023-05-31 | 75",
      `total | dividend | SFT-015 | ${long} |  | 125`,
      `item | dividend | SFT-015 | ${long} | 2023-05-28 | 125`,
      "total | interest.savings | SFT-016(SB) | EXAMPLE BANK LIMITED |  | 2345",
      "item | interest.savings | SFT-016(SB) | EXAMPLE BANK LIMITED | 2023-05-30 | 2345",
      "item | interest.savings | SFT-016(SB) | EXAMPLE BANK LIMITED | 2023-05-20 | 2300 |  | inactive",
      "total | interest.deposit | SFT-016(TD) | EXAMPLE BANK LIMITED |  | 12000",
      "item | interest.deposit | SFT-016(TD) | EXAMPLE BANK LIMITED | 2023-05-30 | 4000",
      "item | interest.deposit | SFT-016(TD) | EXAMPLE BANK LIMITED | 2023-05-30 | 6500",
      "item | interest.deposit | SFT-016(TD) | EXAMPLE BANK LIMITED | 2023-05-30 | 1500",
      "item | interest.deposit | SFT-016(TD) | EXAMPLE BANK LIMITED | 2023-05-12 | 3900 |  | inactive",
      "total | interest.deposit | SFT-016(RD) | EXAMPLE BANK LIMITED |  | 810",
      "item | interest.deposit | SFT-016(RD) | EXAMPLE BANK LIMITED | 2023-05-30 | 810",
      "total | gains.sale | SFT-18-OTU(M) | SAMPLE REGISTRAR PRIVATE LIMITED |  | 30001",
      "item | gains.sale | SFT-18-OTU(M) | SAMPLE REGISTRAR PRIVATE LIMITED | 2022-08-12 | 10000",
      "item | gains.sale | SFT-18-OTU(M) | SAMPLE REGISTRAR PRIVATE LIMITED | 2023-02-27 | 20000",
      "total | gains.purchase | SFT-18(Pur) | SAMPLE REGISTRAR PRIVATE LIMITED |  | 24000",
      "item | gains.purchase | SFT-18(Pur) | SAMPLE REGISTRAR PRIVATE LIMITED |  | 12000",
      "item | gains.purchase | SFT-18(Pur) | SAMPLE REGISTRAR PRIVATE LIMITED |  | 12000",
      `total | gains.purchase | SFT-17(Pur) | ${depository} |  | 9999`,
      `item | gains.purchase | SFT-17(Pur) | ${depository} |  | 9999`,
      "item | tax.refund | B4 |  | 2022-09-26 | 1230",
    ]);
    expect(doc.entries.every((e) => e.basis === "reported")).toBe(true);
  });

  it("keeps a block's description, count, part and category, and a line's other columns under plain names", async () => {
    const doc = await read("ais_2022_like.pdf");
    // a description and a source over two lines are joined; the identifier after the source is not kept, a bracket that is the name's is
    expect(of(doc, "TDS-194A", "total")[0]).toMatchObject({ label: 'Interest other than "Interest on Securities" received (Section 194A)', detail: { part: "B1", category: "Interest from deposit", count: "2" } });
    expect(of(doc, "TDS-194K", "total")[0]).toMatchObject({ label: "Income received in respect of units of mutual funds (Section 194K)", party: "SAMPLE MUTUAL FUND(SMF)", detail: { part: "B1", category: "Dividend", count: "1" } });
    expect(of(doc, "TDS-194A")[2]?.detail).toEqual({ part: "B1", category: "Interest from deposit", quarter: "Q3(Oct-Dec)", dateIs: "paid or credited", taxDeposited: "175", status: "Inactive" });
    expect(of(doc, "TCS-206CQ")[1]?.detail).toEqual({ part: "B1", category: "Outward foreign remittance/purchase of foreign currency", quarter: "Q4(Jan-Mar)", dateIs: "received or debited", taxDeposited: "0", status: "Inactive" });
    // an account's number is not kept, its kind is
    expect(of(doc, "SFT-016(SB)")[0]?.detail).toEqual({ part: "B2", category: "Interest from savings bank", dateIs: "reported", accountType: "Savings", status: "Active" });
    // "-" for a quarter is no quarter; a folio and a demat account are not kept
    expect(of(doc, "SFT-18(Pur)")[1]?.detail).toEqual({ part: "B2", category: "Purchase of securities and units of mutual funds", amcName: "Sample Mutual Fund (S01)", holderFlag: "First", totalSalesValue: "30000", status: "Active" });
    expect(of(doc, "SFT-17(Pur)")[0]?.detail).toEqual({ part: "B2", category: "Purchase of securities and units of mutual funds", holderFlag: "First", marketSales: "1500", status: "Active" });
    // a refund is the part's own line: no block, no source
    expect(of(doc, "B4")[0]).toMatchObject({ topic: "tax.refund", label: "Refund", detail: { part: "B4", category: "Refund", financialYear: "2021-22", mode: "ECS", nature: "ECS (direct credit to bank account)", dateIs: "paid" } });
    expect(of(doc, "B4")[0]?.party).toBeUndefined();
  });

  it("reads a registrar's narrow table, whose text wraps inside words", async () => {
    const doc = await read("ais_2022_like.pdf");
    const [first, second] = of(doc, "SFT-18-OTU(M)");
    expect(first?.detail).toEqual({
      part: "B2",
      category: "Sale of securities and units of mutual fund",
      amcName: "SAMPLE MUTUAL FUND(10 1)",
      dateIs: "sold or transferred",
      securityClass: "Other Units",
      // a cell's lines are joined with a space, also where the break is inside a word; the ISIN is read without the breaks
      security: "Sample Liquid Diversifi ed Fund - Direct Plan - Growth(I NF000A01 AB1)",
      isin: "INF000A01AB1",
      // a line that is a closing bracket alone ends the word above it
      debitType: "AMC (redemption)",
      creditType: "AMC (purchase)",
      assetType: "Short term",
      quantity: "100.5",
      salePricePerUnit: "99.5",
      stt: "0",
      costOfAcquisition: "9000.25",
      unitFmv: "0",
      fairMarketValue: "0",
      indexedCostOfAcquisition: "0",
      status: "Active",
    });
    expect(second?.detail).toMatchObject({ assetType: "Long term", quantity: "200", stt: "0.2", costOfAcquisition: "15000" });
    // two lines in whole rupees and a sum one rupee more: the statement added up the paise
    expect(of(doc, "SFT-18-OTU(M)", "total")[0]?.amount.toFixed()).toBe("30001");
  });

  it("keeps nothing that says who the person is, and no number of an account, a folio or a source", async () => {
    for (const name of ["ais_2022_like.pdf", "ais_2024_like.pdf", "ais_misread_like.pdf"]) {
      const text = JSON.stringify(await read(name));
      for (const piece of NEVER_KEPT) expect(text.includes(piece), `${name}: ${piece}`).toBe(false);
    }
  });
});

describe("a later year", () => {
  it("reads every block and every challan", async () => {
    const doc = await read("ais_2024_like.pdf");
    expect({ fy: doc.fy, asOf: doc.asOf, warnings: doc.warnings }).toEqual({ fy: 2024, asOf: "2025-07-11", warnings: [t("imports.taxDocs.ais.ownCategory", { category: "Receipts from life insurance policy", part: "B1" })] });
    const depository = "EXAMPLE DEPOSITORY SERVICES(I) LIMITED OF THE WESTERN PROVINCE AND ITS PARTICIPANTS";
    expect(doc.entries.map(view)).toEqual([
      "total | interest.securities | TDS-193 | SAMPLE FINANCE LIMITED |  | 5001",
      "item | interest.securities | TDS-193 | SAMPLE FINANCE LIMITED | 2024-05-15 | 2500.5 | 250.05",
      "item | interest.securities | TDS-193 | SAMPLE FINANCE LIMITED | 2024-08-15 | 2500.5 | 250.05",
      "total | business | TDS-194J | EXAMPLE SOFTWARE PRIVATE LIMITED |  | 650000",
      "item | business | TDS-194J | EXAMPLE SOFTWARE PRIVATE LIMITED | 2024-04-30 | 200000 | 20000",
      "item | business | TDS-194J | EXAMPLE SOFTWARE PRIVATE LIMITED | 2024-05-31 | 200000 | 20000",
      "item | business | TDS-194J | EXAMPLE SOFTWARE PRIVATE LIMITED | 2024-06-30 | 250000 | 25000",
      "total | business | TDS-194C | SAMPLE EVENTS LLP |  | 40000",
      "item | business | TDS-194C | SAMPLE EVENTS LLP | 2024-11-05 | 40000 | 400",
      "total | other | TDS-194DA | EXAMPLE LIFE INSURANCE LIMITED |  | 136000",
      "item | other | TDS-194DA | EXAMPLE LIFE INSURANCE LIMITED | 2024-07-02 | 136000 | 6800",
      "total | dividend | SFT-18(Div) | SAMPLE REGISTRAR PRIVATE LIMITED |  | 640",
      "item | dividend | SFT-18(Div) | SAMPLE REGISTRAR PRIVATE LIMITED |  | 640",
      `total | gains.sale | SFT-17-LES(M) | ${depository} |  | 36001`,
      `item | gains.sale | SFT-17-LES(M) | ${depository} | 2024-10-29 | 12000`,
      `item | gains.sale | SFT-17-LES(M) | ${depository} | 2024-10-30 | 24000`,
      `item | gains.sale | SFT-17-LES(M) | ${depository} | 2024-10-30 | 23000 |  | inactive`,
      `total | gains.sale | SFT-17-EMF(M) | ${depository} |  | 12500`,
      `item | gains.sale | SFT-17-EMF(M) | ${depository} | 2024-12-11 | 12500`,
      "total | other | SFT-006 | EXAMPLE CARDS LIMITED |  | 540000",
      "item | other | SFT-006 | EXAMPLE CARDS LIMITED | 2025-05-28 | 540000",
      "total | gains.purchase | SFT-007 | SAMPLE BOND PLATFORM PRIVATE LIMITED |  | 0",
      "item | gains.purchase | SFT-007 | SAMPLE BOND PLATFORM PRIVATE LIMITED | 2025-05-30 | 0",
      `total | gains.purchase | SFT-17(Pur) | ${depository} |  | 75000`,
      `item | gains.purchase | SFT-17(Pur) | ${depository} |  | 75000`,
      "total | remittance | 15CC-S0001 | EXAMPLE BANK LIMITED |  | 125250",
      "item | remittance | 15CC-S0001 | EXAMPLE BANK LIMITED | 2024-06-03 | 83500",
      "item | remittance | 15CC-S0001 | EXAMPLE BANK LIMITED | 2024-09-09 | 41750",
      "total | remittance | 15CC-S1302 | EXAMPLE BANK LIMITED |  | 25000",
      "item | remittance | 15CC-S1302 | EXAMPLE BANK LIMITED | 2025-02-01 | 25000",
      "item | tax.advance | B3 |  | 2024-12-13 | 30000",
      "item | tax.selfAssessment | B3 |  | 2024-07-18 | 12500",
      "item | tax.paid | B3 |  | 2025-02-06 | 980",
    ]);
  });

  it("reads a depository's table under either printing of its heading", async () => {
    const doc = await read("ais_2024_like.pdf");
    // a heading over three lines, "STATU" and "S"; a row over three lines, and one that goes on after a page's end
    expect(of(doc, "SFT-17-LES(M)")[1]?.detail).toEqual({
      part: "B2",
      category: "Sale of securities and units of mutual fund",
      dateIs: "sold or transferred",
      security: "EXAMPLE INDUSTRIES LIMITED#NEW EQUITY SHARES OF RS.2/- AFTER SUB DIVISION(INE000A01012)",
      isin: "INE000A01012",
      securityClass: "Listed Equity Share",
      debitType: "Market",
      creditType: "Off market",
      assetType: "Long term",
      quantity: "20",
      salePricePerUnit: "1200.04",
      costOfAcquisition: "15000.5",
      unitFmv: "0",
      fairMarketValue: "0",
      indexedCostOfAcquisition: "0",
      status: "Active",
    });
    expect(of(doc, "SFT-17-LES(M)")[2]).toMatchObject({ inactive: true, detail: { status: "Inactive", salePricePerUnit: "1150" } });
    // the heading over two lines: "SECURITY CLASS", "SALE PRICE | PER UNIT", "INDEXED COST | OF ACQUISITION", "STATUS"
    expect(of(doc, "SFT-17-EMF(M)")[0]?.detail).toMatchObject({ security: "SAMPLE AM LTD#SAMPLE MF-SAMPLE NIFTY 50 ETF(INF000B01023)", isin: "INF000B01023", securityClass: "Unit of Equity Oriented Mutual Fund", debitType: "Market", creditType: "Market", assetType: "Short term", salePricePerUnit: "250", costOfAcquisition: "11000", indexedCostOfAcquisition: "0" });
  });

  it("takes the column the block's amount adds up, and keeps the others beside it", async () => {
    const doc = await read("ais_2024_like.pdf");
    // "-" is no figure: nothing is kept for it
    expect(of(doc, "SFT-006")[0]?.detail).toEqual({ part: "B2", category: "Miscellaneous payment", dateIs: "reported", paidToThePerson: "0", status: "Active" });
    // the block says 0: what the source reports as received. What was paid is beside it
    expect(of(doc, "SFT-007")[0]?.detail).toEqual({ part: "B2", category: "Purchase of securities and units of mutual funds", dateIs: "reported", paidToThePerson: "100000", status: "Active" });
    expect(of(doc, "SFT-18(Div)")[0]?.detail).toEqual({ part: "B2", category: "Dividend", quarter: "Q4(Jan-Mar)", amcName: "Sample Mutual Fund (S01)", holders: "1", holderFlag: "First", status: "Active" });
    // money sent abroad: the country, never who it was sent to
    expect(of(doc, "15CC-S0001", "total")[0]).toMatchObject({ label: "Outward foreign remittance - Indian portfolio investment abroad in equity shares - (Purpose Code: S0001)", detail: { part: "B7", count: "2" } });
    expect(of(doc, "15CC-S1302")[0]?.detail).toEqual({ part: "B7", category: "Outward foreign remittance/purchase of foreign currency", dateIs: "remitted", country: "NEW ZEALAND", status: "Active" });
  });

  it("reads a challan by its minor head, with the year it was paid for", async () => {
    const doc = await read("ais_2024_like.pdf");
    const [advance, self, demand] = of(doc, "B3");
    expect(advance).toMatchObject({ topic: "tax.advance", label: "Advance Tax", detail: { part: "B3", financialYear: "2024-25", majorHead: "Income Tax (Other than Companies)", minorHead: "Advance Tax", tax: "30000", surcharge: "0", educationCess: "0", others: "0", dateIs: "deposited" } });
    // paid in this year for the year before: the statement lists a challan by the day it was deposited
    expect(self).toMatchObject({ topic: "tax.selfAssessment", date: "2024-07-18", detail: { financialYear: "2023-24", tax: "12340", others: "160" } });
    expect(self?.amount.toFixed()).toBe("12500");
    // a minor head over seven lines, after a page's end
    expect(demand).toMatchObject({ topic: "tax.paid", label: "Outstanding Demand (Regular Assessment Tax) / TDS/ TCS Regular Assessment", detail: { financialYear: "2021-22" } });
    // the bank branch's code and the challan's numbers are not kept
    expect(Object.keys(advance?.detail ?? {}).sort()).toEqual(["dateIs", "educationCess", "financialYear", "majorHead", "minorHead", "others", "part", "surcharge", "tax"]);
  });
});

describe("a statement with nothing in it", () => {
  it("has a year, a day and no entries", async () => {
    expect(await read("ais_empty_like.pdf")).toEqual({ kind: "ais", fy: 2020, asOf: "2021-11-19", entries: [], warnings: [] });
  });
});

describe("a statement that does not agree with itself is held", () => {
  it("says each thing that is wrong, and reads the rest", async () => {
    const doc = await read("ais_misread_like.pdf");
    expect(doc.warnings).toEqual([
      'Page 1 of 3 prints "Page 1 of 4" at its foot: a page is missing or out of place, so the statement was not read whole.',
      'Page 2 of 3 prints "Page 2 of 4" at its foot: a page is missing or out of place, so the statement was not read whole.',
      'Page 3 of 3 prints "Page 4 of 4" at its foot: a page is missing or out of place, so the statement was not read whole.',
      "TDS-194A from EXAMPLE BANK LIMITED: the statement's amount is ₹3,500 and the rows marked Active add up to ₹3,000, further apart than rounding to whole rupees explains: a row was missed or misread.",
      "TDS-194J from EXAMPLE SOFTWARE PRIVATE LIMITED: the statement's count is 3 and the rows marked Active that were read number 2: a row was missed or misread.",
      'The category "Winnings from lottery or crossword puzzle" of Part B1 is kept under its own name: it is none of the kinds of income or payment the app compares.',
      "Page 2: a line of Part B2 is in no table: it was not read.",
      "The rows of SFT-015 go from row 1 to row 3 on page 2: a row was missed or misread.",
      "Page 2: row 2 of SFT-016(SB) could not be read whole.",
      "Page 2: a table's heading (SR. NO. | REPORTED ON | LOYALTY POINTS | AMOUNT SPENT | STATUS) was not recognised: its rows were not read.",
      "Part B2 goes from entry 3 to entry 7 on page 2: an entry was missed or misread.",
      "Part B5 (Information relating to something new) is a part of the statement the app has not met: its rows were not read.",
    ]);
    // every one of them holds the file but the category kept under its own name
    expect(doc.warnings.filter((w) => !isUnreadNote(w))).toEqual([doc.warnings[5]]);
    // a category the reader has no topic for is read all the same, and a status it has not met is not Active
    expect(of(doc, "TDS-194B", "total")[0]).toMatchObject({ topic: "other", detail: { category: "Winnings from lottery or crossword puzzle", count: "1" } });
    expect(of(doc, "TDS-194B").map(view)).toEqual(["item | other | TDS-194B | SAMPLE GAMES LIMITED | 2023-08-01 | 10000 | 3000", "item | other | TDS-194B | SAMPLE GAMES LIMITED | 2023-08-01 | 10000 | 3000 | inactive"]);
    expect(of(doc, "TDS-194B")[1]?.detail?.status).toBe("Deleted");
    // a table that was not recognised gives no lines, a line that could not be read is left out, a part not met gives nothing
    expect(of(doc, "SFT-006")).toEqual([]);
    expect(of(doc, "SFT-006", "total")).toHaveLength(1);
    expect(of(doc, "SFT-016(SB)").map(view)).toEqual(["item | interest.savings | SFT-016(SB) | EXAMPLE BANK LIMITED | 2024-05-30 | 1000"]);
    expect(doc.entries.some((e) => e.code === "NEW-001")).toBe(false);
  });
});

describe("the block's amount against its lines", () => {
  const doc = (count: number, amount: string, rows: Piece[][]) => aisPdf.read(statement([[B2, [[10, "Dividend"]], BLOCK_HEAD, block(1, "SFT-015", count, amount), DIVIDEND_HEAD, ...rows]]));

  it("allows half a rupee a line printed in whole rupees, and half a rupee for the sum", async () => {
    // two lines: less than a rupee and a half apart
    expect(held(await doc(2, "201", [dividend(1, "75"), dividend(2, "125")]))).toEqual([]);
    expect(held(await doc(2, "199", [dividend(1, "75"), dividend(2, "125")]))).toEqual([]);
    expect(held(await doc(2, "202", [dividend(1, "75"), dividend(2, "125")]))).toHaveLength(1);
    // four lines: less than two and a half
    expect(held(await doc(4, "402", [dividend(1, "100"), dividend(2, "100"), dividend(3, "100"), dividend(4, "100")]))).toEqual([]);
    expect(held(await doc(4, "403", [dividend(1, "100"), dividend(2, "100"), dividend(3, "100"), dividend(4, "100")]))).toHaveLength(1);
  });

  it("allows nothing for one line, nor for lines printed with their paise", async () => {
    expect(held(await doc(1, "75", [dividend(1, "75")]))).toEqual([]);
    expect(held(await doc(1, "76", [dividend(1, "75")]))).toEqual(["SFT-015 from EXAMPLE INDUSTRIES LIMITED: the statement's amount is ₹76 and the rows marked Active add up to ₹75, further apart than rounding to whole rupees explains: a row was missed or misread."]);
    expect(held(await doc(2, "200.50", [dividend(1, "75.25"), dividend(2, "125.25")]))).toEqual([]);
    expect(held(await doc(2, "201", [dividend(1, "75.25"), dividend(2, "125.25")]))).toHaveLength(1);
  });

  it("leaves a line that is not Active out of the count and the amount", async () => {
    const read = await doc(1, "75", [dividend(1, "75"), dividend(2, "74", "Inactive"), dividend(3, "75", "Inactive")]);
    expect(read.warnings).toEqual([]);
    expect(read.entries.map((e) => [e.level, e.amount.toFixed(), e.inactive ?? false])).toEqual([["total", "75", false], ["item", "75", false], ["item", "74", true], ["item", "75", true]]);
    // counted with them, the block would not agree
    expect(held(await doc(3, "224", [dividend(1, "75"), dividend(2, "74", "Inactive"), dividend(3, "75", "Inactive")]))).toHaveLength(2);
  });
});

describe("layouts the fixtures do not hold", () => {
  it("reads a row that a page cuts in two under the heading printed again", async () => {
    const tds: Piece[] = [[15, "SR. NO."], [54, "QUARTER"], [238, "DATE OF PAYMENT/CREDIT"], [435, "AMOUNT PAID/CREDITED"], [619, "TDS DEDUCTED"], [767, "TDS DEPOSITED"], [834, "STATUS"]];
    const own: Piece[] = [[15, "1"], [54, "TDS-194A"], [253, "Interest other than"], [462, "EXAMPLE CO-OPERATIVE"], [817, "1"], [910, "900"]];
    const doc = await aisPdf.read(
      statement([
        [B1, [[10, "Interest from deposit"]], BLOCK_HEAD, own, [[253, '"Interest on Securities"'], [462, "BANK LIMITED"]]],
        // the block's row goes on at the top of the next page, and so does the one line of its table
        [[[253, "received (Section 194A)"], [462, "(MUMB01234C)"]], tds, [[15, "1"], [54, "Q1(Apr-"], [238, "30/06/2023"], [500, "900"], [660, "90"], [810, "90"], [834, "Active"]]],
        [tds, [[54, "Jun)"]]],
      ]),
    );
    expect(doc.warnings).toEqual([]);
    expect(doc.entries.map(view)).toEqual(["total | interest.deposit | TDS-194A | EXAMPLE CO-OPERATIVE BANK LIMITED |  | 900", "item | interest.deposit | TDS-194A | EXAMPLE CO-OPERATIVE BANK LIMITED | 2023-06-30 | 900 | 90"]);
    expect(doc.entries[0]?.label).toBe('Interest other than "Interest on Securities" received (Section 194A)');
    expect(doc.entries[1]?.detail?.quarter).toBe("Q1(Apr- Jun)");
  });

  it("reads nothing of the line of personal details at a page's head, also where its heading is not printed", async () => {
    const tds: Piece[] = [[15, "SR. NO."], [54, "QUARTER"], [238, "DATE OF PAYMENT/CREDIT"], [435, "AMOUNT PAID/CREDITED"], [619, "TDS DEDUCTED"], [767, "TDS DEPOSITED"], [834, "STATUS"]];
    const pages: Piece[][][] = [
      [B1, [[10, "Interest from deposit"]], BLOCK_HEAD, [[15, "1"], [54, "TDS-194A"], [253, "Interest"], [462, "EXAMPLE BANK LIMITED (MUMB01234C)"], [817, "1"], [910, "900"]], tds, [[15, "1"], [54, "Q1(Apr-"], [238, "30/06/2023"], [500, "900"], [660, "90"], [810, "90"], [834, "Active"]]],
      [tds, [[54, "Jun)"]]],
    ];
    for (const head of [undefined, [PERSON]]) {
      const doc = await aisPdf.read(statement(pages, { head }));
      expect(doc.warnings).toEqual([]);
      expect(doc.entries[1]?.detail).toEqual({ part: "B1", category: "Interest from deposit", quarter: "Q1(Apr- Jun)", dateIs: "paid or credited", taxDeposited: "90", status: "Active" });
      expect(JSON.stringify(doc)).not.toMatch(/ABCDE1234F|A B SAMPLE/);
    }
  });

  it("holds a challan whose total is not its parts together", async () => {
    const head: Piece[] = [[15, "SR. NO."], [51, "FINANCIAL YEAR"], [130, "MAJOR HEAD"], [200, "MINOR HEAD"], [270, "TAX (A)"], [320, "SURCHARGE (B)"], [390, "EDUCATION CESS (C)"], [480, "OTHERS (D)"], [540, "TOTAL (A+B+C+D)"], [620, "BSR CODE"], [680, "DATE OF DEPOSIT"], [760, "CHALLAN SERIAL NUMBER"], [860, "CHALLAN IDENTIFICATION NUMBER"]];
    const challan = (serial: number, others: string, total: string): Piece[] => [[15, String(serial)], [51, "2022-23"], [130, "Income Tax"], [200, "Self Assessment"], [270, "1,000"], [320, "0"], [390, "40"], [480, others], [540, total], [620, "0001234"], [680, "25/07/2023"], [760, "00042"], [860, "00012342507202300042EXMP"]];
    const good = await aisPdf.read(statement([[B3, head, challan(1, "10", "1,050"), challan(2, "0", "1,040")]]));
    expect(good.warnings).toEqual([]);
    expect(good.entries.map(view)).toEqual(["item | tax.selfAssessment | B3 |  | 2023-07-25 | 1050", "item | tax.selfAssessment | B3 |  | 2023-07-25 | 1040"]);
    const bad = await aisPdf.read(statement([[B3, head, challan(1, "10", "1,500")]]));
    expect(held(bad)).toEqual(["Page 1: row 1 of Part B3 gives tax, surcharge, cess and other sums of ₹1,050 together and a total of ₹1,500: the row was misread."]);
    // and a row whose number does not follow on
    const gap = await aisPdf.read(statement([[B3, head, challan(1, "10", "1,050"), challan(3, "0", "1,040")]]));
    expect(held(gap)).toEqual(["The rows of Part B3 go from row 1 to row 3 on page 1: a row was missed or misread."]);
  });

  it("holds a statement with no year, a page with no number, and a second table under one block", async () => {
    const noYear = await aisPdf.read(statement([[B1]], { title: [[[10, "Annual Information Statement (AIS)"]], [[10, "Part A - General Information"]]] }));
    expect(noYear.warnings).toEqual(["The statement's financial year could not be read: nothing was read from it."]);
    expect(noYear.entries).toEqual([]);

    const unnumbered = await aisPdf.read(statement([[B1, BLOCK_HEAD, [[430, "No Transactions Present"]]]], { foot: () => [[[10, "Generation Date : 30/06/2024, 11:00:00"]]] }));
    expect(unnumbered.asOf).toBe("2024-06-30");
    expect(unnumbered.warnings).toEqual(["Page 1 prints no page number at its foot: whether every page is there could not be checked."]);

    const twice = await aisPdf.read(statement([[B2, [[10, "Dividend"]], BLOCK_HEAD, block(1, "SFT-015", 1, "75"), DIVIDEND_HEAD, dividend(1, "75"), [[15, "SR. NO."], [54, "REPORTED ON"], [243, "ACCOUNT NUMBER"], [432, "ACCOUNT TYPE"], [730, "INTEREST AMOUNT"], [810, "STATUS"]], [[15, "1"], [54, "31/05/2024"], [243, "000111222333"], [432, "Savings"], [770, "10"], [810, "Active"]]]]));
    expect(held(twice)).toEqual(["Page 1: SFT-015 has a second table under it, which was not read."]);
  });

  it("holds a table of a part's own that says neither its category nor what kind of payment a line is", async () => {
    const doc = await aisPdf.read(statement([[B3, DIVIDEND_HEAD, dividend(1, "75")]]));
    expect(doc.entries).toEqual([]);
    expect(held(doc)).toEqual(["Page 1: a table's heading (SR. NO. | REPORTED ON | DIVIDEND AMOUNT | STATUS) was not recognised: its rows were not read."]);
  });

  it("reads past the department's note, also where it runs on to the next page", async () => {
    const doc = await aisPdf.read(
      statement([
        [B1, BLOCK_HEAD, [[430, "No Transactions Present"]], [[10, "Note -"], [40, "If the two statements differ the taxpayer may rely on the other one, which is"]]],
        [[[10, "the statement of tax credit."]], B2, [[10, "Dividend"]], BLOCK_HEAD, block(1, "SFT-015", 1, "75"), DIVIDEND_HEAD, dividend(1, "75")],
      ]),
    );
    expect(doc.warnings).toEqual([]);
    expect(doc.entries).toHaveLength(2);
  });
});

describe("the reader's written rules", () => {
  it("gives each of the department's categories its topic", () => {
    expect(aisTopic("Salary")).toBe("salary");
    expect(aisTopic("Rent received")).toBe("rent");
    expect(aisTopic("Dividend")).toBe("dividend");
    expect(aisTopic("Interest from savings bank")).toBe("interest.savings");
    expect(aisTopic("Interest from deposit")).toBe("interest.deposit");
    expect(aisTopic("Interest from income tax refund")).toBe("interest.refund");
    expect(aisTopic("Sale of securities and units of mutual fund")).toBe("gains.sale");
    expect(aisTopic("Purchase of securities and units of mutual funds")).toBe("gains.purchase");
    expect(aisTopic("Business receipts")).toBe("business");
    expect(aisTopic("Outward foreign remittance/purchase of foreign currency")).toBe("remittance");
    expect(aisTopic("Miscellaneous payment")).toBe("other");
    expect(aisTopic("Refund")).toBe("tax.refund");
    expect(aisTopic("Demand")).toBe("tax.demand");
    // not in the table
    expect(aisTopic("Winnings from lottery or crossword puzzle")).toBeNull();
    expect(aisTopic("Rent payment")).toBeNull();
    expect(aisTopic("Receipts from life insurance policy")).toBeNull();
  });

  it("tells interest on securities from other interest by the code or the description", () => {
    expect(aisTopic("Interest from others", "TDS-193", "Interest received on securities (Section 193)")).toBe("interest.securities");
    expect(aisTopic("Interest from others", "TDS-193")).toBe("interest.securities");
    expect(aisTopic("Interest from others", "SFT-016(Oth)", "Interest income (SFT-016) - Others")).toBe("interest.other");
    expect(aisTopic("Interest from others", "TDS-194A", 'Interest other than "Interest on Securities" received (Section 194A)')).toBe("interest.other");
    expect(aisTopic("Interest on bonds and government securities")).toBe("interest.securities");
  });

  it("tells a challan's kind by its minor head", () => {
    expect(aisPaymentTopic("Advance Tax")).toBe("tax.advance");
    expect(aisPaymentTopic("Self Assessment")).toBe("tax.selfAssessment");
    expect(aisPaymentTopic("Self-Assessment Tax")).toBe("tax.selfAssessment");
    expect(aisPaymentTopic("Outstanding Demand (Regular Assessment Tax) / TDS/ TCS Regular Assessment")).toBe("tax.paid");
  });

  it("takes the identifier off a source's name, and leaves a bracket that is the name's", () => {
    expect(aisParty("EXAMPLE BANK LIMITED (MUMB01234C)")).toBe("EXAMPLE BANK LIMITED");
    expect(aisParty("EXAMPLE BANK LIMITED (AAACE1111M.AB123)")).toBe("EXAMPLE BANK LIMITED");
    expect(aisParty("SAMPLE MUTUAL FUND(SMF)  (DELS12345E)")).toBe("SAMPLE MUTUAL FUND(SMF)");
    expect(aisParty("SAMPLE MUTUAL FUND(SMF)")).toBe("SAMPLE MUTUAL FUND(SMF)");
    expect(aisParty("EXAMPLE (INDIA) LIMITED (MUMB01234C)")).toBe("EXAMPLE (INDIA) LIMITED");
    expect(aisParty("EXAMPLE BANK LIMITED")).toBe("EXAMPLE BANK LIMITED");
  });
});
