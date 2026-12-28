// Generates fixtures/tax/tis_2021_like.pdf, tis_2023_like.pdf, tis_2025_like.pdf and tis_misread_like.pdf: the income-tax
// department's Taxpayer Information Summary (TIS) as its PDF prints it. The first page: the title with the financial year,
// "General Information" (the holder's details), the summary table "SR. NO. | INFORMATION CATEGORY | PROCESSED BY SYSTEM |
// ACCEPTED BY TAXPAYER/CONFIRMED BY SOURCE" (the headings wrapped over four lines, set against their right edges), the notes
// on the three figures and the disclaimer. From the second page the annexure: per category its summary row again under the
// same heading, then "SR. NO. | PART | INFORMATION DESCRIPTION | INFORMATION SOURCE | AMOUNT DESCRIPTION | REPORTED BY SOURCE |
// PROCESSED BY SYSTEM | ACCEPTED BY TAXPAYER/CONFIRMED BY SOURCE" with the category's lines. Column places and the way a
// heading wraps differ from table to table, as in the department's files; cells wrap over lines; a table that does not fit
// goes on under its heading on the next page; each page ends with "Download ID", "Generation Date" and "Page n of N", and
// pages after the first open with "PAN | Name | Financial Year".
//   - 2021_like: seven categories, each heading wrapped its own way (four ways for the figures, "INFORMATION DESCRIPTION" on
//     one line or two); a line reported under a TDS statement that counts; a reporter's name over three lines with brackets
//     of its own; the last table goes on to a fourth page;
//   - 2023_like: a long table of dividends over two pages, with the lines the department dropped as duplicates ("-" under
//     processed and accepted) from a TDS statement and from an SFT report; a category whose row stands at the foot of a page
//     with its lines on the next; descriptions that have no code ("(Depository)", "(RTA)"); "SFT - 017" broken over lines;
//     receipts under a category the app has no name for; a miscellaneous payment;
//   - 2025_like: nine categories: interest from others, a remittance with lines of the part "Other" and a purpose code
//     (heading "INFORMATION / SOURCE" over two lines), a reporter and its identifier on one line, a purchase whose figure is 0;
//   - misread_like: 2021_like with a summary total its lines do not reach, a category whose row in the annexure is not the
//     summary's, and "Page n of 5" printed on four pages.
// All data is synthetic: no real names, numbers or payers.
//
//   node scripts/fixtures/tax-tis-pdf.mjs

import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "tax");
mkdirSync(outDir, { recursive: true });

const SIZE = 8;
/** From one line of a cell to the next, and from a row's last line to the next row. */
const LINE = 9.375;
const ROW = 14.375;
/** Where the row numbers and the first text column start, and the right edges of the summary table's figures. */
const SR = 15;
const FIRST = 54;
const PROCESSED = 491;
const ACCEPTED = 580.28;
/** The first baseline of a page after the first two, and the last a page takes. */
const TOP = 145.34;
const LIMIT = 782;
/** The least room between a cell's text and the next column's. */
const PADDING = 8;
/** Cells that would run into the next column: the PDF reader would hand two cells over as one piece. */
const tooWide = [];

const HOLDER = { pan: "ABCDE1234F", aadhaar: "XXXX XXXX 0000", name: ["A B", "SAMPLE"], born: "01/01/1990", mobile: "9000000000", email: "a.b.sample@example.com", address: ["1 SAMPLE ROAD, SAMPLE NAGAR", "SAMPLE CITY 000001"] };

// whole rupees, grouped as the department prints them (1,23,456)
const fig = (n) => (n === null ? "-" : n.toLocaleString("en-IN"));

// The ways the three figure headings wrap, each line set against its column's right edge.
const FIGURE_HEADS = {
  A: [["REPORTED", "BY SOURCE"], ["PROCESSED", "BY SYSTEM"], ["ACCEPTED BY", "TAXPAYER/", "CONFIRMED BY", "SOURCE"]],
  B: [["REPORTED BY", "SOURCE"], ["PROCESSED BY", "SYSTEM"], ["ACCEPTED BY", "TAXPAYER/ CONFIRMED", "BY SOURCE"]],
  C: [["REPORTED BY", "SOURCE"], ["PROCESSED BY", "SYSTEM"], ["ACCEPTED BY", "TAXPAYER/", "CONFIRMED BY", "SOURCE"]],
  D: [["REPORTED BY", "SOURCE"], ["PROCESSED BY", "SYSTEM"], ["ACCEPTED BY TAXPAYER/", "CONFIRMED BY SOURCE"]],
};

/** A table of lines: where its text columns start, the right edges of "reported" and "processed", and how its heading wraps. */
const table = (desc, source, amount, reported, processed, head, wide = {}) => ({ desc, source, amount, reported, processed, head, descHead: wide.desc ? ["INFORMATION DESCRIPTION"] : ["INFORMATION", "DESCRIPTION"], sourceHead: wide.source === false ? ["INFORMATION", "SOURCE"] : ["INFORMATION SOURCE"] });

const TDS = ["TDS/", "TCS"];
/** A line: its part, its description, reporter and amount description as the lines they wrap into, and its three figures. */
const line = (part, desc, source, amountIs, reported, processed = reported, accepted = processed) => ({ part: Array.isArray(part) ? part : [part], desc, source, amountIs, figures: [reported, processed, accepted] });
const sum = (rows, at) => rows.reduce((a, r) => a + (r.figures[at] ?? 0), 0);

function tis(file, s) {
  const doc = new PDFDocument({ size: [595.28, 841.89], margin: 0, autoFirstPage: false, bufferPages: true, info: { Title: "Taxpayer Information Summary" } });
  doc.pipe(createWriteStream(join(outDir, file)));
  // `y` is the text's baseline, as the reader sees it
  // set a little narrow, as the department's own type is: a cell's lines then fit the columns as they do in its files
  const NARROW = { horizontalScaling: 90 };
  const widthOf = (str, size = SIZE) => doc.font("Helvetica").fontSize(size).widthOfString(str, NARROW);
  const text = (str, x, y, size = SIZE) => doc.font("Helvetica").fontSize(size).text(str, x, y, { lineBreak: false, baseline: "alphabetic", ...NARROW });
  const right = (str, edge, y, size = SIZE) => text(str, edge - widthOf(str, size), y, size);
  const columnRight = (lines, edge, y) => lines.forEach((l, i) => right(l, edge, y + i * LINE));
  /** A cell's lines from `x`; none may reach `end`, the next column's first piece less the cell's padding. */
  const column = (lines, x, y, end = Infinity) =>
    lines.forEach((l, i) => {
      if (x + widthOf(l) > end - PADDING) tooWide.push(`${file}: "${l}" is ${Math.ceil(x + widthOf(l) - end + PADDING)} too wide for its column`);
      text(l, x, y + i * LINE);
    });

  let pages = 0;
  const newPage = () => {
    doc.addPage();
    pages += 1;
    if (pages === 1) return;
    text("PAN", 78, 17.3);
    text("Name", 287, 17.3);
    text("Financial Year", 484, 17.3);
    text(HOLDER.pan, 59, 32.3);
    text(HOLDER.name[0], 224, 32.3);
    text(s.fy, 493, 32.3);
    text(HOLDER.name[1], 272, 43);
  };

  /** The summary table's heading at `y`, and one row under it; gives the row's baseline. */
  const categoryHead = (y) => {
    text("SR. NO.", SR, y);
    text("INFORMATION CATEGORY", FIRST, y);
    columnRight(["PROCESSED BY", "SYSTEM"], PROCESSED, y);
    columnRight(["ACCEPTED BY", "TAXPAYER/", "CONFIRMED BY", "SOURCE"], ACCEPTED, y);
    return y + 3 * LINE + ROW;
  };
  const categoryRow = (y, n, name, processed, accepted) => {
    text(String(n), SR, y);
    text(name, FIRST, y);
    right(fig(processed), PROCESSED, y);
    right(fig(accepted), ACCEPTED, y);
  };
  const headLines = (t) => Math.max(...FIGURE_HEADS[t.head].map((h) => h.length), t.descHead.length, t.sourceHead.length, 2);
  /** A table of lines' heading at `y`; gives its first row's baseline. */
  const linesHead = (t, y) => {
    const [reported, processed, accepted] = FIGURE_HEADS[t.head];
    text("SR. NO.", SR, y);
    text("PART", FIRST, y);
    column(t.descHead, t.desc, y, t.source);
    column(t.sourceHead, t.source, y, t.amount);
    column(["AMOUNT", "DESCRIPTION"], t.amount, y, t.reported - Math.max(...reported.map((l) => widthOf(l))));
    columnRight(reported, t.reported, y);
    columnRight(processed, t.processed, y);
    columnRight(accepted, ACCEPTED, y);
    return y + (headLines(t) - 1) * LINE + ROW;
  };
  const height = (r) => Math.max(r.part.length, r.desc.length, r.source.length, r.amountIs.length);
  /** A row at `y`; gives the baseline of its last line. */
  const lineRow = (t, y, n, r) => {
    text(String(n), SR, y);
    column(r.part, FIRST, y, t.desc);
    column(r.desc, t.desc, y, t.source);
    column(r.source, t.source, y, t.amount);
    column(r.amountIs, t.amount, y, t.reported - widthOf(fig(r.figures[0])));
    right(fig(r.figures[0]), t.reported, y);
    right(fig(r.figures[1]), t.processed, y);
    right(fig(r.figures[2]), ACCEPTED, y);
    return y + (height(r) - 1) * LINE;
  };

  // -- the first page
  newPage();
  text("Taxpayer Information Summary (TIS)", 10, 96.4, 12);
  text("Financial Year", 445, 96.4, 12);
  text(s.fy, 535, 96.4, 12);
  text("General Information", 10, 143.2, 10);
  text("Permanent Account Number (PAN)", 10, 170.8);
  text("Aadhaar Number", 200, 170.8);
  text("Name of Assessee", 390, 170.8);
  text(HOLDER.pan, 10, 185.2);
  text(HOLDER.aadhaar, 200, 185.2);
  column(HOLDER.name, 390, 185.2);
  text("Date of Birth", 10, 225.2);
  text("Mobile Number", 200, 225.2);
  text("E-mail Address", 390, 225.2);
  text(HOLDER.born, 10, 239.6);
  text(HOLDER.mobile, 200, 239.6);
  text(HOLDER.email, 390, 239.6);
  text("Address", 10, 269.2);
  text(HOLDER.address.join(", "), 10, 283.6);
  const dashes = "-".repeat(68);
  text(`${dashes} Taxpayer Information Summary (TIS) ${dashes}`, 13, 306.4, 7);
  text("(All amount values are in INR)", 245, 321.2);
  let y = categoryHead(363.34);
  s.categories.forEach((c, i) => categoryRow(y + i * ROW, i + 1, c.name, c.summary?.[0] ?? sum(c.rows, 1), c.summary?.[1] ?? sum(c.rows, 2)));
  y += (s.categories.length - 1) * ROW + 33;
  text("The information details under each information category is provided on next page.", 10, y);
  text("Reported by Source", 26, y + 32.5);
  text("- Value as reported by the information source", 98, y + 32.5);
  text("Processed by System", 26, y + 46);
  text("- Value after processing (including deduplication of information) based on pre-defined rules", 105, y + 46);
  text("Accepted by Taxpayer/ Confirmed by Source", 26, y + 59);
  text("- Value derived after considering the taxpayer's feedback or source's confirmation on taxpayer's feedback (if", 186, y + 59);
  text("any) and value Processed by System", 26, y + 68.4);
  text("Disclaimer", 17, y + 104);
  text("Taxpayer Information Summary (TIS) includes information presently available with Income Tax Department. There may be other transactions relating to the", 17, y + 113.4, 7);
  text("taxpayer which are not presently displayed in Taxpayer Information Summary (TIS). Taxpayer is expected to check all related information and report complete", 17, y + 122.8, 7);
  text("and accurate information in the Income Tax Return.", 17, y + 132.2, 7);

  // -- the annexure
  newPage();
  const rule = "-".repeat(59);
  text(`${rule} Annexure to Taxpayer Information Summary (TIS) ${rule}`, 15, 123.4, 7);
  y = 165.34;
  let lines = 0;
  s.categories.forEach((c, i) => {
    if (y + 3 * LINE + ROW > LIMIT) {
      newPage();
      y = TOP;
    }
    const rowY = categoryHead(y);
    categoryRow(rowY, i + 1, c.name, c.again?.[0] ?? c.summary?.[0] ?? sum(c.rows, 1), c.again?.[1] ?? c.summary?.[1] ?? sum(c.rows, 2));
    const t = c.table;
    const fits = (at, r) => at + (height(r) - 1) * LINE <= LIMIT;
    let headY = rowY + 15.375;
    if (c.linesOnNextPage || !fits(headY + (headLines(t) - 1) * LINE + ROW, c.rows[0])) {
      newPage();
      headY = TOP;
    }
    y = linesHead(t, headY);
    let last = y;
    c.rows.forEach((r, n) => {
      if (!fits(y, r)) {
        newPage();
        y = linesHead(t, TOP);
      }
      last = lineRow(t, y, n + 1, r);
      y = last + ROW;
      lines += 1;
    });
    y = last + 44.6;
  });

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(i);
    text(`Download ID : ${HOLDER.pan}${s.stamp}`, 10, 809.2);
    text("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", 230, 809.2);
    text(`Generation Date : ${s.generated}`, 10, 829.2);
    text(`Page ${i + 1} of ${s.pagesPrinted ?? range.count}`, 520, 829.2);
  }
  doc.end();
  return `${file}: FY ${s.fy}, ${range.count} pages, ${s.categories.length} categories, ${lines} lines; processed ${s.categories.map((c) => fig(sum(c.rows, 1))).join(" | ")}`;
}

// -- FY 2021-22 ---------------------------------------------------------------------------------------------------------------

const DIVIDEND = ["Dividend income", "(SFT-015)"];
const DIVIDEND_IS = ["Total Dividend", "amount"];
const SAVINGS = ["Interest income", "(SFT-016) - Savings"];
const PAID = ["Amount paid/", "credited"];
const FEES = ["Receipt of fees for", "professional or technical", "services (Section 194J)"];
const CONSIDERATION = ["Value of", "consideration"];
const PURCHASE_IS = ["Total purchase", "amount"];

const Y2021 = [
  {
    name: "Dividend",
    table: table(82, 157, 308, 426.2, 490.5, "A"),
    rows: [
      line("SFT", DIVIDEND, ["EXAMPLE INDUSTRIES LIMITED", "(AAAAA0000A.AZ001)"], DIVIDEND_IS, 640),
      line("SFT", DIVIDEND, ["EXAMPLE TEXTILES AND", "YARN LIMITED", "(AAAAA0000B.AZ002)"], DIVIDEND_IS, 52),
      line("SFT", DIVIDEND, ["EXAMPLE POWER AND", "LIGHTING CORPORATION LIMITED", "(AAAAA0000C.AZ003)"], DIVIDEND_IS, 17),
    ],
  },
  {
    name: "Interest from savings bank",
    table: table(82, 169, 285, 410.1, 478.5, "B"),
    rows: [line("SFT", SAVINGS, ["EXAMPLE BANK LIMITED", "(AAAAA0000D.AB004)"], ["Interest"], 14820), line("SFT", SAVINGS, ["BETA EXAMPLE BANK LTD", "(AAAAA0000E.AB005)"], ["Interest"], 6905)],
  },
  {
    name: "Interest from deposit",
    table: table(86, 195, 306, 425.2, 490, "A"),
    rows: [
      line("SFT", ["Interest income (SFT-016) -", "Term Deposit"], ["BETA EXAMPLE BANK LTD", "(AAAAA0000E.AB005)"], ["Interest"], 9640),
      line("SFT", ["Interest income (SFT-016) -", "Term Deposit"], ["EXAMPLE BANK LIMITED", "(AAAAA0000D.AB004)"], ["Interest"], 2715),
      line("SFT", ["Interest income (SFT-016) -", "Recurring Deposit"], ["EXAMPLE BANK LIMITED", "(AAAAA0000D.AB004)"], ["Interest"], 15480),
      // reported under a TDS statement only: it counts
      line(TDS, ["Interest other than “Interest", "on Securities” received", "(Section 194A)"], ["THIRD EXAMPLE BANK", "(DELE00000A)"], PAID, 1830),
    ],
  },
  {
    name: "Sale of securities and units of mutual fund",
    table: table(82, 159, 297, 418.2, 484.5, "C"),
    rows: [line("SFT", ["Sale of other unit", "(RTA)"], ["Example Registrar", "Services Limited", "(AAAAA0000N.AZ011)"], CONSIDERATION, 73500)],
  },
  {
    name: "Business receipts",
    table: table(86, 203, 298, 419.2, 485.5, "C", { desc: true }),
    rows: [line(TDS, FEES, ["EXAMPLE VENTURES", "PRIVATE LIMITED", "(DELE00001B)"], PAID, 410000)],
  },
  {
    name: "Outward foreign remittance/purchase of foreign currency",
    table: table(87, 183, 278, 405.1, 474.5, "D"),
    rows: [line(TDS, ["Remittance under LRS", "(u/s 206C(1G(a)))"], ["EXAMPLE BANK LIMITED", "(MUME00002C)"], ["Remittance", "amount"], 5075)],
  },
  {
    name: "Purchase of securities and units of mutual funds",
    table: table(82, 161, 319, 434.2, 497, "A"),
    rows: [
      line("SFT", ["Purchase of mutual", "funds (SFT - 018)"], ["Example Registrar Services", "Limited - Example Investment Managers", "Private Limited(D) (AAAAA0000N.AZ011)"], PURCHASE_IS, 7500),
      line("SFT", ["Purchase of mutual", "funds (SFT - 018)"], ["Example Fintech Pvt. Ltd - FIRST", "EXAMPLE MUTUAL FUND(127)", "(AAAAA0000F)"], PURCHASE_IS, 6000),
      line("SFT", ["Purchase of mutual", "funds (SFT - 018)"], ["Example Fintech Pvt. Ltd - OTHER", "MUTUAL FUND(130) (AAAAA0000F)"], PURCHASE_IS, 3000),
    ],
  },
];

// -- FY 2023-24 ---------------------------------------------------------------------------------------------------------------

const DEPOSITORY = ["EXAMPLE DEPOSITORY SERVICES(I)", "LIMITED (AAAAA0000GMUME00003D)"];
const COMPANIES = ["FIRST", "SECOND", "THIRD", "FOURTH", "FIFTH", "SIXTH", "SEVENTH", "EIGHTH", "NINTH", "TENTH", "ELEVENTH", "TWELFTH", "THIRTEENTH", "FOURTEENTH", "FIFTEENTH", "SIXTEENTH", "SEVENTEENTH", "EIGHTEENTH", "NINETEENTH", "TWENTIETH"];
/** Twenty companies' dividends, largest first; three are listed again from the company's TDS statement and dropped there. */
const dividends = () => {
  const rows = [];
  COMPANIES.forEach((name, i) => {
    const amount = 610 - 27 * i;
    const source = i % 3 === 0 ? [`${name} EXAMPLE LIMITED`, `(AAAAA${String(1000 + i)}A.AZ${String(100 + i)})`] : [`${name} EXAMPLE COMPANY`, "OF INDIA LIMITED", `(AAAAA${String(1000 + i)}A.AZ${String(100 + i)})`];
    rows.push(line("SFT", DIVIDEND, source, DIVIDEND_IS, amount));
    if (i === 2 || i === 9 || i === 16) rows.push(line(TDS, ["Dividend received", "(Section 194)"], [`${name} EXAMPLE COMPANY`, `LIMITED (MUME${String(10000 + i)}E)`], PAID, amount, null));
  });
  // a fund's dividend: here the TDS statement's line is the one that counts and the registrar's report is dropped
  rows.push(line(TDS, ["Income received in", "respect of units of", "mutual funds (Section", "194K)"], ["EXAMPLE MUTUAL FUND", "(MUME00004E)"], PAID, 3125));
  rows.push(line("SFT", ["Dividend on units of", "mutual fund (SFT-018)"], ["Example Fintech Pvt. Ltd - EXAMPLE", "MUTUAL FUND(RMF)", "(AAAAA0000F)"], DIVIDEND_IS, 2260, null));
  return rows;
};
const MUTUAL_FUNDS = ["Purchase of", "mutual funds (SFT", "- 018)"];

const Y2023 = [
  { name: "Dividend", table: table(85, 183, 323, 436.5, 498.5, "A"), rows: dividends() },
  {
    name: "Interest from savings bank",
    table: table(82, 167, 291, 414.1, 481.5, "B"),
    rows: [
      line("SFT", SAVINGS, ["EXAMPLE BANK LIMITED", "(AAAAA0000D.AB004)"], ["Interest"], 26480),
      line("SFT", SAVINGS, ["BETA EXAMPLE BANK LTD", "(AAAAA0000E.AB005)"], ["Interest"], 5230),
      line("SFT", SAVINGS, ["THIRD EXAMPLE BANK", "(AAAAA0000H.AB006)"], ["Interest"], 418),
    ],
  },
  {
    name: "Interest from deposit",
    // its row stands at the foot of a page and its lines on the next
    linesOnNextPage: true,
    table: table(85, 192, 309, 427.2, 492, "A"),
    rows: [
      line("SFT", ["Interest income (SFT-016) -", "Term Deposit"], ["EXAMPLE BANK LIMITED", "(AAAAA0000D.AB004)"], ["Interest"], 27350),
      line("SFT", ["Interest income (SFT-016) -", "Term Deposit"], ["THIRD EXAMPLE BANK", "(AAAAA0000H.AB006)"], ["Interest"], 6120),
      line(TDS, ["Interest other than “Interest", "on Securities” received", "(Section 194A)"], ["THIRD EXAMPLE BANK", "(DELE00000A)"], PAID, 6120, null),
      line("SFT", ["Interest income (SFT-016) -", "Recurring Deposit"], ["EXAMPLE BANK LIMITED", "(AAAAA0000D.AB004)"], ["Interest"], 1975),
    ],
  },
  {
    name: "Sale of securities and units of mutual fund",
    table: table(82, 173, 321, 435.5, 498.2, "A"),
    rows: [
      line("SFT", ["Sale of listed equity", "share (Depository)"], DEPOSITORY, CONSIDERATION, 18400),
      line("SFT", ["Sale of unit of equity", "oriented mutual fund", "(Depository)"], DEPOSITORY, CONSIDERATION, 12650),
      line("SFT", ["Sale of other unit", "(Depository)"], DEPOSITORY, CONSIDERATION, 5210),
      line("SFT", ["Sale of other unit", "(RTA)"], ["Example Registrar Services", "Limited (AAAAA0000N.AZ011)"], CONSIDERATION, 3380),
    ],
  },
  {
    name: "Business receipts",
    table: table(86, 203, 298, 419.2, 485.5, "C", { desc: true }),
    rows: [line(TDS, FEES, ["EXAMPLE VENTURES", "PRIVATE LIMITED", "(DELE00001B)"], PAID, 420000)],
  },
  {
    name: "Receipts from life insurance policy",
    table: table(86, 199, 299, 420.2, 486.5, "C"),
    rows: [line(TDS, ["Payment in respect of", "life insurance policy", "(Section 194DA)"], ["EXAMPLE LIFE", "INSURANCE LIMITED", "(MUME00005F)"], PAID, 118500)],
  },
  {
    name: "Miscellaneous payment",
    table: table(82, 182, 296, 418.2, 484.5, "C"),
    rows: [line("SFT", ["Payments made in", "respect of credit card", "(SFT-006)"], ["EXAMPLE BANK LIMITED", "(AAAAA0000D.AB004)"], ["Total payment"], 987000)],
  },
  {
    name: "Purchase of securities and units of mutual funds",
    table: table(82, 157, 331, 440.5, 501.5, "A"),
    rows: [
      line("SFT", ["Purchase of", "securities (SFT -", "017)"], ["EXAMPLE DEPOSITORY SERVICES(I) LIMITED", "(AAAAA0000GMUME00003D)"], PURCHASE_IS, 21400),
      line("SFT", MUTUAL_FUNDS, ["Example Fintech Pvt. Ltd - First Example", "Mutual Fund(101) (AAAAA0000F)"], PURCHASE_IS, 64000),
      line("SFT", MUTUAL_FUNDS, ["Example Registrar Services Limited", "- Example Asset Management Pvt. Ltd.(PP)", "(AAAAA0000N.AZ011)"], PURCHASE_IS, 36000),
      line("SFT", MUTUAL_FUNDS, ["Example Fintech Pvt. Ltd - Example MF(166)", "(AAAAA0000F)"], PURCHASE_IS, 12500),
      line("SFT", MUTUAL_FUNDS, ["Example Registrar Services Limited", "- Second Mutual Fund(L) (AAAAA0000N.AZ011)"], PURCHASE_IS, 7200),
    ],
  },
];

// -- FY 2025-26 ---------------------------------------------------------------------------------------------------------------

const TERM = ["Interest income (SFT-016)", "- Term Deposit"];
const TDS_194A = ["Interest other than", "“Interest on Securities”", "received (Section 194A)"];
const ON_SECURITIES = ["Interest received on", "securities (Section 193)"];
const CARD = ["Payments made in", "respect of credit card", "(SFT-006)"];

const Y2025 = [
  {
    name: "Dividend",
    table: table(85, 185, 319, 434.2, 497, "A"),
    rows: [
      line("SFT", DIVIDEND, ["FIRST EXAMPLE COMPANY LIMITED", "(AAAAA1000A.AZ100)"], DIVIDEND_IS, 3150),
      line("SFT", DIVIDEND, ["SECOND EXAMPLE", "CORPORATION LTD", "(AAAAA1001A.AZ101)"], DIVIDEND_IS, 1840),
      line(TDS, ["Dividend received", "(Section 194)"], ["SECOND EXAMPLE", "CORPORATION LIMITED", "(MUME10001E)"], PAID, 1840, null),
      line("SFT", DIVIDEND, ["THIRD EXAMPLE COMPANY LTD.", "(AAAAA1002A.AZ102)"], DIVIDEND_IS, 975),
      line("SFT", ["Dividend on units of", "mutual fund (SFT-018)"], ["Example Fintech Pvt. Ltd -", "EXAMPLE MUTUAL", "FUND(RMF) (AAAAA0000F)"], DIVIDEND_IS, 2860),
      line(TDS, ["Income received in", "respect of units of", "mutual funds (Section", "194K)"], ["EXAMPLE MUTUAL FUND", "(MUME00004E)"], PAID, 2860, null),
    ],
  },
  {
    name: "Interest from savings bank",
    table: table(82, 167, 291, 414.1, 481.5, "B"),
    rows: [line("SFT", SAVINGS, ["EXAMPLE BANK LIMITED", "(AAAAA0000D.AB004)"], ["Interest"], 5460), line("SFT", SAVINGS, ["BETA EXAMPLE BANK LTD", "(AAAAA0000E.AB005)"], ["Interest"], 4890), line("SFT", SAVINGS, ["THIRD EXAMPLE BANK", "(AAAAA0000H.AB006)"], ["Interest"], 212)],
  },
  {
    name: "Interest from deposit",
    table: table(85, 186, 318, 434, 496.5, "A"),
    rows: [
      line("SFT", TERM, ["FOURTH EXAMPLE BANK", "LIMITED (AAAAA0000J.AB007)"], ["Interest"], 31200),
      line("SFT", TERM, ["EXAMPLE BANK LIMITED", "(AAAAA0000D.AB004)"], ["Interest"], 24750),
      line("SFT", TERM, ["THIRD EXAMPLE BANK", "(AAAAA0000H.AB006)"], ["Interest"], 9860),
      // the reporter and its identifier on one line
      line(TDS, TDS_194A, ["THIRD BANK (DELE00006G)"], PAID, 9860, null),
      line("SFT", TERM, ["EXAMPLE HOUSING", "FINANCE COMPANY LIMITED", "(AAAAA0000K.AN008)"], ["Interest"], 13400),
      line(TDS, TDS_194A, ["EXAMPLE HOUSING FINANCE", "(MUME00007H)"], PAID, 13400, null),
      line("SFT", TERM, ["BETA EXAMPLE BANK LTD", "(AAAAA0000E.AB005)"], ["Interest"], 65),
    ],
  },
  {
    name: "Interest from others",
    table: table(86, 181, 291, 414.1, 481.5, "B"),
    rows: [
      line(TDS, ON_SECURITIES, ["EXAMPLE CAPITAL", "LIMITED (MUME00008J)"], PAID, 27450),
      line(TDS, ON_SECURITIES, ["EXAMPLE LEASING", "PRIVATE LIMITED", "(DELE00009K)"], PAID, 18900),
      line(TDS, ON_SECURITIES, ["SECOND EXAMPLE CAPITAL", "LIMITED (DELE00010L)"], PAID, 6680),
    ],
  },
  {
    name: "Sale of securities and units of mutual fund",
    table: table(82, 173, 321, 435.5, 498.2, "A"),
    rows: [line("SFT", ["Sale of listed equity", "share (Depository)"], DEPOSITORY, CONSIDERATION, 51300), line("SFT", ["Sale of unit of equity", "oriented mutual fund", "(Depository)"], DEPOSITORY, CONSIDERATION, 96750)],
  },
  {
    name: "Business receipts",
    table: table(86, 196, 307, 425.2, 490.5, "A"),
    rows: [
      line(TDS, FEES, ["EXAMPLE VENTURES", "PRIVATE LIMITED", "(DELE00001B)"], PAID, 400000),
      line(TDS, FEES, ["EXAMPLE TRADING", "COMPANY PRIVATE", "LIMITED (MUME00011M)"], PAID, 200000),
      line(TDS, ["Receipts from contract", "(Section 194C)"], ["OTHER EXAMPLE", "VENTURES PRIVATE", "LIMITED (DELE00012N)"], PAID, 340000),
    ],
  },
  {
    name: "Miscellaneous payment",
    table: table(82, 178, 305, 424.2, 489.5, "C"),
    rows: [line("SFT", CARD, ["EXAMPLE BANK LIMITED", "(AAAAA0000D.AB004)"], ["Total payment"], 1675000), line("SFT", CARD, ["EXAMPLE CARD SERVICES", "CORP. (AAAAA0000L.AB009)"], ["Total payment"], 842000)],
  },
  {
    name: "Outward foreign remittance/purchase of foreign currency",
    table: table(85, 237, 320, 434.2, 497, "A", { desc: true, source: false }),
    rows: [
      line(TDS, ["Remittance under LRS (u/s", "206C(1G(a)))"], ["EXAMPLE BANK", "LIMITED", "(MUME00002C)"], ["Remittance", "amount"], 152400),
      line("Other", ["Outward foreign remittance - Travel for", "education (including fees, hostel", "expenses etc.) (Travel) -", "(Purpose Code: S0305)"], ["EXAMPLE BANK", "LIMITED", "(AAAAA0000D)"], ["Remittance", "amount"], 91000, null),
      line("Other", ["Outward foreign remittance -", "Other travel (including holiday trips)", "(Travel) -", "(Purpose Code: S0306)"], ["EXAMPLE BANK", "LIMITED", "(AAAAA0000D)"], ["Remittance", "amount"], 36500, null),
    ],
  },
  {
    name: "Purchase of securities and units of mutual funds",
    table: table(82, 160, 332, 441.5, 502, "A"),
    rows: [
      // bought and nothing paid in the year: the figure is 0, not "-"
      line("SFT", ["Purchase of bonds", "or debentures", "(SFT-007)"], ["EXAMPLE SERVICES PRIVATE LIMITED", "(AAAAA0000M.AZ010)"], PURCHASE_IS, 0),
      line("SFT", ["Purchase of", "securities (SFT -", "017)"], ["EXAMPLE DEPOSITORY SERVICES(I) LIMITED", "(AAAAA0000GMUME00003D)"], PURCHASE_IS, 38600),
      line("SFT", ["Purchase of mutual", "funds (SFT - 018)"], ["Example Fintech Pvt. Ltd - Second Example", "MUTUAL FUND(108) (AAAAA0000F)"], PURCHASE_IS, 117500),
    ],
  },
];

const out = [
  tis("tis_2021_like.pdf", { fy: "2021-22", generated: "17/08/2022, 10:15:20", stamp: "20220817101520", categories: Y2021 }),
  tis("tis_2023_like.pdf", { fy: "2023-24", generated: "02/08/2024, 18:02:44", stamp: "20240802180244", categories: Y2023 }),
  tis("tis_2025_like.pdf", { fy: "2025-26", generated: "15/06/2026, 09:30:12", stamp: "20260615093012", categories: Y2025 }),
  // the dividends' total is 100 more than its lines, the deposits' row in the annexure is not the summary's, and a page is short
  tis("tis_misread_like.pdf", {
    fy: "2021-22",
    generated: "17/08/2022, 10:15:20",
    stamp: "20220817101520",
    pagesPrinted: 5,
    categories: Y2021.map((c) => (c.name === "Dividend" ? { ...c, summary: [809, 709] } : c.name === "Interest from deposit" ? { ...c, again: [29665, 29715] } : c)),
  }),
];
if (tooWide.length > 0) throw new Error(`cells too wide for their columns:\n${[...new Set(tooWide)].join("\n")}`);
console.log(`wrote ${out.length} summaries to ${outDir}:\n${out.join("\n")}`);
