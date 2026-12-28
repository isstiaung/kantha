// Generates fixtures/tax/ais_2022_like.pdf, ais_2024_like.pdf, ais_empty_like.pdf and ais_misread_like.pdf: the income-tax
// department's Annual Information Statement as the compliance portal prints it. A page is 950 by 1350 in 8-point type: the
// title with the financial year, "Part A - General Information" (a block of personal details), then Part B1 (tax deducted or
// collected at source), B2 (specified financial transactions), B7 (other information), B3 (payment of taxes) and B4 (demand
// and refund). In B1, B2 and B7 a category's heading stands on a line of its own; under it, per piece of information, the
// heading "SR. NO. | INFORMATION CODE | INFORMATION DESCRIPTION | INFORMATION SOURCE | COUNT | AMOUNT", one row, and a table of
// its lines whose columns depend on what is reported. Every page ends with "Download ID", "Generation Date" and "Page n of N";
// pages after the first open with "PAN | Name | Financial Year" and their values.
//   - 2022_like: a year with a little of each: TDS and TCS lines with ones marked Inactive, a source whose identifier stands
//     on a line of its own, a category at a page's foot, a table that runs over a page under its heading again, a block's row
//     at a page's foot with its table on the next page, a registrar's sales in seventeen narrow columns whose text wraps
//     inside words, purchases, nothing in B7 and B3, a refund in B4;
//   - 2024_like: interest on securities, business receipts, a category the app has no name for, a depository's sales in fifteen columns
//     under a heading of three lines printed two ways, whole rupees that do not add up to the rupee, a card's payments with
//     "-" for no figure, a purchase of bonds whose amount is 0, money sent abroad in B7, challans in B3 with a minor head over
//     several lines, and the department's note running over a page;
//   - empty_like: every part says "No Transactions Present";
//   - misread_like: a statement that does not agree with itself, each way the reader checks: see MISREAD below.
// All data is synthetic: no real names, numbers, sources or amounts.
//
//   node scripts/fixtures/tax-ais-pdf.mjs

import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "tax");
mkdirSync(outDir, { recursive: true });

const PAN = "ABCDE1234F";
const HOLDER = "A B SAMPLE";
const SIZE = 8;
const FOOT = 1285;
// the portal's type is a little narrower than Helvetica
const SCALE = 93;
const measure = new PDFDocument({ autoFirstPage: false });
const widthOf = (str, size = SIZE) => (measure.font("Helvetica").fontSize(size).widthOfString(str) * SCALE) / 100;
/** A cell's text over the lines its column has room for, broken between words. */
function wrap(str, room) {
  const lines = [];
  for (const word of str.split(" ")) {
    const last = lines[lines.length - 1];
    if (last !== undefined && widthOf(`${last} ${word}`) <= room) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

// A table: where each column's text starts (`x`) or, for a figure, the right edge it is set against (`r`), and its heading's
// lines as pieces at their places. `amount` and `status` are the columns the block's amount and count come from.
const cols = (...list) => list.map((c) => (typeof c === "number" ? { x: c } : c));
const LAYOUTS = {
  block: {
    head: [[[15, "SR. NO."], [54, "INFORMATION CODE"], [253, "INFORMATION DESCRIPTION"], [462, "INFORMATION SOURCE"], [795, "COUNT"], [901, "AMOUNT"]]],
    cols: cols(15, 54, 253, 462, { r: 822 }, { r: 936 }),
  },
  tds: {
    head: [[[15, "SR. NO."], [54, "QUARTER"], [238, "DATE OF PAYMENT/CREDIT"], [435, "AMOUNT PAID/CREDITED"], [619, "TDS DEDUCTED"], [767, "TDS DEPOSITED"], [834, "STATUS"]]],
    cols: cols(15, 54, 238, { r: 527 }, { r: 675 }, { r: 826 }, 834),
    amount: 3,
    status: 6,
  },
  tcs: {
    head: [[[15, "SR. NO."], [54, "QUARTER"], [238, "DATE OF RECEIPT/ DEBIT"], [421, "AMOUNT RECEIVED/DEBITED"], [616, "TAX COLLECTED"], [767, "TCS DEPOSITED"], [834, "STATUS"]]],
    cols: cols(15, 54, 238, { r: 527 }, { r: 675 }, { r: 826 }, 834),
    amount: 3,
    status: 6,
  },
  dividend: {
    head: [[[15, "SR. NO."], [51, "REPORTED ON"], [112, "DIVIDEND AMOUNT"], [192, "STATUS"]]],
    cols: cols(15, 51, { r: 182 }, 192),
    amount: 2,
    status: 3,
  },
  interest: {
    head: [[[15, "SR. NO."], [54, "REPORTED ON"], [243, "ACCOUNT NUMBER"], [432, "ACCOUNT TYPE"], [730, "INTEREST AMOUNT"], [810, "STATUS"]]],
    cols: cols(15, 54, 243, 432, { r: 800 }, 810),
    amount: 4,
    status: 5,
  },
  fundDividend: {
    head: [[[15, "SR. NO."], [54, "QUARTER"], [208, "CLIENT ID"], [347, "AMC NAME (CODE)"], [514, "NO. OF HOLDERS"], [585, "HOLDER FLAG"], [748, "DIVIDEND AMOUNT"], [828, "STATUS"]]],
    cols: cols(15, 54, 208, 347, { r: 576 }, 585, { r: 818 }, 828),
    amount: 6,
    status: 7,
  },
  fundPurchase: {
    head: [[[15, "SR. NO."], [54, "QUARTER"], [208, "CLIENT ID"], [347, "AMC NAME (CODE)"], [466, "HOLDER FLAG"], [593, "TOTAL PURCHASE AMOUNT"], [744, "TOTAL SALES VALUE"], [828, "STATUS"]]],
    cols: cols(15, 54, 208, 347, 466, { r: 694 }, { r: 819 }, 828),
    amount: 5,
    status: 7,
  },
  marketPurchase: {
    head: [[[15, "SR. NO."], [54, "QUARTER"], [238, "CLIENT ID"], [387, "HOLDER FLAG"], [602, "MARKET PURCHASE"], [768, "MARKET SALES"], [834, "STATUS"]]],
    cols: cols(15, 54, 238, 387, { r: 676 }, { r: 825 }, 834),
    amount: 4,
    status: 6,
  },
  // a depository's sales: the heading's words stand in the middle of their columns, over three lines
  depositorySales: {
    head: [
      [[15, "SR."], [41, "DATE OF SALE/"], [110, "SECURITY NAME (SECURITY CODE)"], [311, "SECURITY"], [365, "DEBIT"], [404, "CREDIT"], [447, "ASSET"], [486, "QUANTITY"], [557, "SALE"], [630, "SALES"], [690, "COST OF"], [746, "UNIT"], [802, "FAIR"], [831, "INDEXED COST OF"], [906, "STATU"]],
      [[15, "NO."], [41, "TRANSFER"], [311, "CLASS"], [365, "TYPE"], [404, "TYPE"], [447, "TYPE"], [537, "PRICE PER"], [593, "CONSIDERATION"], [674, "ACQUISITION"], [747, "FMV"], [787, "MARKET"], [849, "ACQUISITION"], [906, "S"]],
      [[558, "UNIT"], [794, "VALUE"]],
    ],
    cols: cols(15, 41, 110, 311, 365, 404, 447, { r: 520 }, { r: 575 }, { r: 656 }, { r: 731 }, { r: 767 }, { r: 826 }, { r: 899 }, 906),
    amount: 9,
    status: 14,
  },
  // the same table as another block prints it: fewer breaks in its heading
  depositorySalesWide: {
    head: [
      [[15, "SR."], [41, "DATE OF SALE/"], [106, "SECURITY NAME (SECURITY CODE)"], [298, "SECURITY CLASS"], [374, "DEBIT"], [413, "CREDIT"], [454, "ASSET"], [493, "QUANTITY"], [541, "SALE PRICE"], [636, "SALES"], [694, "COST OF"], [737, "UNIT"], [765, "FAIR MARKET"], [843, "INDEXED COST"], [906, "STATUS"]],
      [[15, "NO."], [41, "TRANSFER"], [374, "TYPE"], [413, "TYPE"], [454, "TYPE"], [545, "PER UNIT"], [600, "CONSIDERATION"], [678, "ACQUISITION"], [738, "FMV"], [776, "VALUE"], [838, "OF ACQUISITION"]],
    ],
    cols: cols(15, 41, 106, 298, 374, 413, 454, { r: 527 }, { r: 580 }, { r: 660 }, { r: 727 }, { r: 757 }, { r: 818 }, { r: 899 }, 906),
    amount: 9,
    status: 14,
  },
  // a registrar's sales: seventeen narrow columns, the heading over five lines
  registrarSales: {
    head: [
      [[15, "SR."], [39, "AMC"], [83, "DATE OF"], [137, "SECURITY"], [181, "SECURITY"], [225, "DEBIT TYPE"], [279, "CREDIT"], [328, "ASSET"], [374, "QUANTITY"], [442, "SALE"], [478, "SALES CONSIDERATION"], [585, "STT"], [621, "COST OF ACQUISITION"], [716, "UNIT FMV"], [781, "FAIR MARKET VALUE"], [870, "INDEXE"], [904, "STATUS"]],
      [[15, "NO."], [39, "NAME"], [83, "SALE/"], [139, "CLASS"], [183, "NAME"], [279, "TYPE"], [328, "TYPE"], [423, "PRICE PER"], [868, "D COST"]],
      [[39, "(CODE)"], [83, "TRANSFER"], [181, "(SECURITY"], [443, "UNIT"], [885, "OF"]],
      [[181, "CODE)"], [867, "ACQUIS"]],
      [[875, "ITION"]],
    ],
    cols: cols(15, 39, 83, 137, 181, 225, 279, 328, { r: 413 }, { r: 463 }, { r: 570 }, { r: 600 }, { r: 700 }, { r: 753 }, { r: 857 }, { r: 896 }, 904),
    amount: 10,
    status: 16,
  },
  card: {
    head: [
      [[15, "SR. NO."], [54, "REPORTED ON"], [251, "GROSS AMOUNT RECEIVED FROM THE PERSON"], [440, "GROSS AMOUNT RECEIVED FROM THE PERSON"], [660, "GROSS AMOUNT PAID TO THE PERSON"], [810, "STATUS"]],
      [[578, "IN CASH"]],
    ],
    cols: cols(15, 54, { r: 425 }, { r: 614 }, { r: 800 }, 810),
    amount: 2,
    status: 5,
  },
  bonds: {
    head: [[[15, "SR. NO."], [67, "REPORTED ON"], [324, "GROSS AMOUNT RECEIVED FROM THE PERSON"], [574, "GROSS AMOUNT PAID TO THE PERSON"], [724, "STATUS"]]],
    cols: cols(15, 67, { r: 498 }, { r: 714 }, 724),
    amount: 2,
    status: 4,
  },
  remittance: {
    head: [[[15, "SR. NO."], [54, "REMITTEE NAME (PAN)"], [243, "DATE OF REMITTANCE"], [432, "COUNTRY OF REMITTANCE"], [717, "REMITTANCE AMOUNT"], [810, "STATUS"]]],
    cols: cols(15, 54, 243, 432, { r: 800 }, 810),
    amount: 4,
    status: 5,
  },
  challans: {
    head: [
      [[15, "SR. NO."], [51, "FINANCIAL"], [110, "MAJOR HEAD"], [174, "MINOR HEAD"], [238, "TAX (A)"], [302, "SURCHARGE (B)"], [371, "EDUCATION"], [432, "OTHERS (D)"], [519, "TOTAL (A+B+C"], [588, "BSR CODE"], [652, "DATE OF"], [716, "CHALLAN"], [775, "CHALLAN IDENTIFICATION NUMBER"]],
      [[51, "YEAR"], [371, "CESS (C)"], [519, "+D)"], [652, "DEPOSIT"], [716, "SERIAL"]],
      [[716, "NUMBER"]],
    ],
    cols: cols(15, 51, 110, 174, { r: 292 }, { r: 361 }, { r: 422 }, { r: 509 }, { r: 578 }, 588, 652, 716, 775),
  },
  refunds: {
    head: [[[15, "SR. NO."], [54, "FINANCIAL YEAR"], [243, "MODE"], [432, "NATURE OF REFUND"], [621, "REFUND AMOUNT"], [810, "DATE OF PAYMENT"]]],
    cols: cols(15, 54, 243, 432, { r: 800 }, 810),
  },
  // a table the department might add: a column the reader has not met
  unknown: {
    head: [[[15, "SR. NO."], [54, "REPORTED ON"], [243, "LOYALTY POINTS"], [432, "AMOUNT SPENT"], [810, "STATUS"]]],
    cols: cols(15, 54, { r: 330 }, { r: 500 }, 810),
    amount: 3,
    status: 4,
  },
};

const rupees = (n) => {
  const [whole, paise] = String(n).split(".");
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${rest ? `${rest},` : ""}${last3}${paise ? `.${paise}` : ""}`;
};
const plain = (printed) => Number(String(printed).replace(/,/g, ""));

/**
 * One statement. `parts` is a list of what the statement prints, in order:
 *   ["part", heading]                       a part's heading
 *   ["category", name]                      a category's heading
 *   ["block", { code, description, source, layout, rows, serial?, count?, amount?, breakBeforeTable? }]
 *                                           a block's heading and row, then its table. Its count and amount are worked out from
 *                                           its rows marked Active unless given. A cell is a string or its lines; the row
 *                                           "BREAK" ends the page inside the table
 *   ["table", layout, rows]                 a table of the part's own (challans, refunds)
 *   ["empty", layout]                       a heading and "No Transactions Present"
 *   ["note", lines]                         the department's note
 *   ["break"]                               the page ends here
 *   ["line", pieces]                        any line, as pieces at their places
 */
function statement(file, { fy, generated = "11/07/2025, 10:15:42", pagesPrinted, parts }) {
  const pages = [];
  let page = null;
  let y = 0;
  const put = (str, x, at = y, size = SIZE) => page.push({ str, x, y: at, size });
  const putRight = (str, edge, at = y) => page.push({ str, edge, y: at, size: SIZE });
  const newPage = () => {
    page = [];
    pages.push(page);
    if (pages.length === 1) {
      put("Annual Information Statement (AIS)", 10, 96, 12);
      put("Financial Year", 800, 96, 12);
      put(fy, 890, 96, 12);
      put("Part A - General Information", 10, 145, 11);
      put("Permanent Account Number (PAN)", 10, 175, 10);
      put("Aadhaar Number", 300, 175, 10);
      put("Name of Assessee", 590, 175, 10);
      put(PAN, 10, 190, 10);
      put("XXXX XXXX 0001", 300, 190, 10);
      put(HOLDER, 590, 190, 10);
      put("Date of Birth", 10, 224, 10);
      put("Mobile Number", 300, 224, 10);
      put("E-mail Address", 590, 224, 10);
      put("01/01/1980", 10, 239, 10);
      put("9000000001", 300, 239, 10);
      put("sample@example.com", 590, 239, 10);
      put("Address", 10, 268, 10);
      put("1 SAMPLE ROAD, SAMPLE NAGAR, SAMPLETOWN 500001", 10, 283, 10);
      put(`${"-".repeat(85)} Annual Information Statement (Part B) ${"-".repeat(81)}`, 58, 314, 10);
      put("(All amount values are in INR)", 409, 331, 10);
      y = 331;
    } else {
      put("PAN", 135, 19, 10);
      put("Name", 462, 19, 10);
      put("Financial Year", 774, 19, 10);
      put(PAN, 120, 34, 10);
      put(HOLDER, 352, 34, 10);
      put(fy, 784, 34, 10);
      y = 40;
    }
  };
  const room = (height) => {
    if (y + height > FOOT) newPage();
  };
  const heading = (layout) => {
    for (const [i, line] of layout.head.entries()) {
      if (i > 0) y += 9.5;
      for (const [x, str] of line) put(str, x);
    }
  };
  const linesOf = (cell) => (Array.isArray(cell) ? cell : [String(cell)]);
  const rowHeight = (cells) => 14.5 + 9.4 * (Math.max(...cells.map((c) => linesOf(c).length)) - 1);
  const row = (layout, cells) => {
    y += 14.5;
    const depth = Math.max(...cells.map((c) => linesOf(c).length));
    for (let k = 0; k < depth; k++) {
      cells.forEach((cell, i) => {
        const str = linesOf(cell)[k];
        if (str === undefined || str === "") return;
        const col = layout.cols[i];
        if (col.r !== undefined) putRight(str, col.r, y + 9.4 * k);
        else put(str, col.x, y + 9.4 * k);
      });
    }
    y += 9.4 * (depth - 1);
  };
  /** A table's heading and rows: a page that fills, or "BREAK", ends the page and the heading is printed again on the next. */
  const table = (layout, rows) => {
    const headHeight = 9.5 * (layout.head.length - 1);
    const first = rows.find((r) => r !== "BREAK");
    room(14.5 + headHeight + (first ? rowHeight(first) : 14.5));
    y += 14.5;
    heading(layout);
    if (rows.length === 0) {
      y += 14.5;
      put("No Transactions Present", 430);
      return;
    }
    for (const cells of rows) {
      if (cells === "BREAK" || y + rowHeight(cells) > FOOT) {
        newPage();
        y += 22;
        heading(layout);
        if (cells === "BREAK") continue;
      }
      row(layout, cells);
    }
  };

  newPage();
  const serials = { next: 1 };
  const summary = [];
  for (const [kind, a, b] of parts) {
    if (kind === "break") newPage();
    else if (kind === "part") {
      room(90);
      y += 30;
      put(a, 10, y, 11);
      serials.next = 1;
    } else if (kind === "category") {
      room(40);
      y += 23;
      put(a, 10, y, a === "Refund" ? 11 : 10);
      y += 8.5;
    } else if (kind === "block") {
      const layout = LAYOUTS[a.layout];
      const rows = a.rows.filter((r) => r !== "BREAK");
      const active = rows.filter((r) => linesOf(r[layout.status])[0] === "Active");
      const count = a.count ?? active.length;
      const amount = a.amount ?? rupees(active.reduce((sum, r) => sum + plain(linesOf(r[layout.amount])[0]), 0));
      const serial = a.serial ?? serials.next;
      serials.next = serial + 1;
      // the description and the source run over as many lines as their columns need
      const own = [String(serial), a.code, wrap(a.description, 200), wrap(a.source, 320), String(count), amount];
      room(14.5 + rowHeight(own));
      y += 14.5;
      heading(LAYOUTS.block);
      row(LAYOUTS.block, own);
      if (a.breakBeforeTable) newPage();
      table(layout, a.rows);
      y += 11.5;
      summary.push(`${a.code} ${count} ${amount}`);
    } else if (kind === "table") {
      table(LAYOUTS[a], b);
      y += 11.5;
    } else if (kind === "empty") {
      table(LAYOUTS[a], []);
      y += 11.5;
    } else if (kind === "note") {
      for (const [i, line] of a.entries()) {
        if (line === "BREAK") {
          newPage();
          y += 22;
          continue;
        }
        y += i === 0 ? 20 : 10;
        if (i === 0) {
          put("Note -", 10, y, 10);
          put(line, 40);
        } else put(line, 10);
      }
    } else if (kind === "line") {
      y += 14.5;
      for (const [x, str] of a) put(str, x);
    } else throw new Error(`unknown piece of a statement: ${kind}`);
  }

  const doc = new PDFDocument({ size: [950, 1350], margin: 0, autoFirstPage: false, info: { Title: "Annual Information Statement" } });
  doc.pipe(createWriteStream(join(outDir, file)));
  // `y` is the text's baseline, as the reader sees it
  const text = (str, x, at, size = SIZE) => doc.font("Helvetica").fontSize(size).text(str, x, at, { lineBreak: false, baseline: "alphabetic", horizontalScaling: SCALE });
  const printed = pagesPrinted ?? ((n, of) => [n, of]);
  pages.forEach((items, i) => {
    doc.addPage();
    for (const it of items) text(it.str, it.edge !== undefined ? it.edge - widthOf(it.str, it.size) : it.x, it.y, it.size);
    const [n, of] = printed(i + 1, pages.length);
    text(`Download ID : ${PAN}0000000000000001`, 10, 1317);
    text("192.0.2.1", 430, 1317);
    text(`Generation Date : ${generated}`, 10, 1337);
    // the page's number is set in larger type, a little lower than the line it shares
    text(`Page ${n} of ${of}`, 875, 1339, 10);
  });
  doc.end();
  console.log(`${file}: ${pages.length} pages; blocks (code, count, amount): ${summary.join("; ") || "none"}`);
}

// -- what the statements say --------------------------------------------------------------------------------------------------

const B1 = "Part B1-Information relating to tax deducted or collected at source";
const B2 = "Part B2-Information relating to specified financial transaction (SFT)";
const B3 = "Part B3-Information relating to payment of taxes";
const B4 = "Part B4-Information relating to demand and refund";
const B7 = "Part B7-Any other information in relation to sub-rule (2) of rule 114-I";
const TDS_NOTE = [
  "If the tax deducted or collected shown here differs from what the statement of tax credit shows, the taxpayer may rely on the statement of tax credit for filing the return and for",
  "other compliance purposes.",
];
const TAX_NOTE = ["Details of tax payments for earlier years are shown in the statement of tax credit as well as here. If the two differ, the taxpayer may rely on", "the statement of tax credit."];
const BANK = "EXAMPLE BANK LIMITED (MUMB01234C)";
const BANK_SFT = "EXAMPLE BANK LIMITED (AAACE1111M.AB123)";
const REGISTRAR = "SAMPLE REGISTRAR PRIVATE LIMITED (AAACS2222N)";
// with a filler word, so that the identifier stands on a line of its own
const DEPOSITORY = "EXAMPLE DEPOSITORY SERVICES(I) LIMITED OF THE WESTERN PROVINCE AND ITS PARTICIPANTS (AAACE3333PMUMC01234A)";
const INTEREST_194A = 'Interest other than "Interest on Securities" received (Section 194A)';
const ACCOUNT = "000111222333";
const DEPOSIT = "000111222444";
const FOLIO = "1234567/89";
const DEMAT = "1200000000000001";

/** A registrar's row: every text cell wraps, inside a word where the word is longer than its column. */
const registrarRow = (serial, day, term, quantity, price, consideration, stt, cost, status = "Active") => [
  serial,
  ["SAMPLE", "MUTUAL", "FUND(10", "1)"],
  day,
  ["Other", "Units"],
  ["Sample", "Liquid", "Diversifi", "ed Fund", "- Direct", "Plan -", "Growth(I", "NF000A01", "AB1)"],
  ["AMC", "(redemption", ")"],
  ["AMC", "(purchase)"],
  [term, "term"],
  quantity,
  price,
  consideration,
  stt,
  cost,
  "0",
  "0",
  "0",
  status,
];

/** A depository's row: the security's name over two or three lines, ending with its ISIN in brackets. */
const depositoryRow = (serial, day, name, cls, debit, credit, term, quantity, price, consideration, cost, status = "Active") => [serial, day, name, cls, debit, credit, [term, "term"], quantity, price, consideration, cost, "0", "0", "0", status];

statement("ais_2022_like.pdf", {
  fy: "2022-23",
  generated: "21/07/2023, 09:30:05",
  parts: [
    ["part", B1],
    ["category", "Interest from deposit"],
    [
      "block",
      {
        code: "TDS-194A",
        description: INTEREST_194A,
        source: BANK,
        layout: "tds",
        rows: [
          ["1", "Q1(Apr-Jun)", "30/06/2022", "1,200", "120", "120", "Active"],
          ["2", "Q3(Oct-Dec)", "31/12/2022", "1,800", "180", "180", "Active"],
          ["3", "Q3(Oct-Dec)", "31/12/2022", "1,750", "175", "175", "Inactive"],
        ],
      },
    ],
    ["category", "Dividend"],
    [
      "block",
      {
        code: "TDS-194K",
        description: "Income received in respect of units of mutual funds (Section 194K)",
        source: "SAMPLE MUTUAL FUND(SMF) (DELS12345E)",
        layout: "tcs",
        rows: [["1", "Q2(Jul-Sep)", "15/09/2022", "450", "0", "0", "Active"]],
      },
    ],
    ["category", "Outward foreign remittance/purchase of foreign currency"],
    [
      "block",
      {
        code: "TCS-206CQ",
        description: "Remittance under LRS (u/s 206C(1G(a)))",
        source: BANK,
        layout: "tcs",
        rows: [
          ["1", "Q4(Jan-Mar)", "10/01/2023", "50,000", "2,500", "2,500", "Active"],
          ["2", "Q4(Jan-Mar)", "10/01/2023", "50,000", "2,500", "0", "Inactive"],
        ],
      },
    ],
    ["note", TDS_NOTE],
    ["part", B2],
    ["category", "Dividend"],
    ["block", { code: "SFT-015", description: "Dividend income (SFT-015)", source: "EXAMPLE INDUSTRIES LIMITED (AAACE1234K.AZ001)", layout: "dividend", rows: [["1", "31/05/2023", "75", "Active"]] }],
    ["block", { code: "SFT-015", description: "Dividend income (SFT-015)", source: "SAMPLE TRADING AND MANUFACTURING COMPANY OF THE EASTERN AND WESTERN PROVINCES LIMITED (AAACS5678L.AZ002)", layout: "dividend", rows: [["1", "28/05/2023", "125", "Active"]] }],
    ["category", "Interest from savings bank"],
    [
      "block",
      {
        code: "SFT-016(SB)",
        description: "Interest income (SFT-016) - Savings",
        source: BANK_SFT,
        layout: "interest",
        rows: [
          ["1", "30/05/2023", ACCOUNT, "Savings", "2,345", "Active"],
          ["2", "20/05/2023", ACCOUNT, "Savings", "2,300", "Inactive"],
        ],
      },
    ],
    // a category's heading at a page's foot, its block on the next page
    ["category", "Interest from deposit"],
    ["break"],
    [
      "block",
      {
        code: "SFT-016(TD)",
        description: "Interest income (SFT-016) - Term Deposit",
        source: BANK_SFT,
        layout: "interest",
        rows: [["1", "30/05/2023", DEPOSIT, "Time Deposit", "4,000", "Active"], ["2", "30/05/2023", "000111222555", "Time Deposit", "6,500", "Active"], "BREAK", ["3", "30/05/2023", "000111222666", "Time Deposit", "1,500", "Active"], ["4", "12/05/2023", DEPOSIT, "Time Deposit", "3,900", "Inactive"]],
      },
    ],
    // a block's row at a page's foot, its table on the next page
    ["block", { code: "SFT-016(RD)", description: "Interest income (SFT-016) - Recurring Deposit", source: BANK_SFT, layout: "interest", breakBeforeTable: true, rows: [["1", "30/05/2023", "000111222777", "Recurring Deposit", "810", "Active"]] }],
    ["category", "Sale of securities and units of mutual fund"],
    [
      "block",
      {
        code: "SFT-18-OTU(M)",
        description: "Sale of other unit (RTA)",
        source: REGISTRAR,
        layout: "registrarSales",
        // the registrar reported paise: the lines are printed in whole rupees and so is their sum
        amount: "30,001",
        rows: [registrarRow("1", "12/08/2022", "Short", "100.5", "99.5", "10,000", "0", "9,000.25"), registrarRow("2", "27/02/2023", "Long", "200", "100", "20,000", "0.2", "15,000")],
      },
    ],
    ["category", "Purchase of securities and units of mutual funds"],
    [
      "block",
      {
        code: "SFT-18(Pur)",
        description: "Purchase of mutual funds (SFT - 018)",
        source: REGISTRAR,
        layout: "fundPurchase",
        rows: [
          ["1", "-", FOLIO, ["Sample Mutual Fund", "(S01)"], "First", "12,000", "0", "Active"],
          ["2", "-", FOLIO, ["Sample Mutual Fund", "(S01)"], "First", "12,000", "30,000", "Active"],
        ],
      },
    ],
    ["block", { code: "SFT-17(Pur)", description: "Purchase of securities (SFT - 017)", source: DEPOSITORY, layout: "marketPurchase", rows: [["1", "-", DEMAT, "First", "9,999", "1,500", "Active"]] }],
    ["part", B7],
    ["empty", "block"],
    ["part", B3],
    ["empty", "challans"],
    ["note", TAX_NOTE],
    ["part", B4],
    ["category", "Refund"],
    ["table", "refunds", [["1", "2021-22", "ECS", "ECS (direct credit to bank account)", "1,230", "26/09/2022"]]],
  ],
});

const SHARE = ["EXAMPLE INDUSTRIES LIMITED#NEW EQUITY", "SHARES OF RS.2/- AFTER SUB", "DIVISION(INE000A01012)"];
const FUND_UNIT = ["SAMPLE AM LTD#SAMPLE MF-SAMPLE", "NIFTY 50 ETF(INF000B01023)"];
const challan = (serial, year, minor, tax, others, total, day) => [serial, year, ["Income Tax", "(Other than", "Companies)"], minor, tax, "0", "0", others, total, "0001234", day, "00042", "00012342507202400042EXMP"];

statement("ais_2024_like.pdf", {
  fy: "2024-25",
  parts: [
    ["part", B1],
    ["category", "Interest from others"],
    [
      "block",
      {
        code: "TDS-193",
        description: "Interest received on securities (Section 193)",
        source: "SAMPLE FINANCE LIMITED (BLRS01234D)",
        layout: "tds",
        rows: [
          ["1", "Q1(Apr-Jun)", "15/05/2024", "2,500.50", "250.05", "250.05", "Active"],
          ["2", "Q2(Jul-Sep)", "15/08/2024", "2,500.50", "250.05", "250.05", "Active"],
        ],
      },
    ],
    ["category", "Business receipts"],
    [
      "block",
      {
        code: "TDS-194J",
        description: "Receipt of fees for professional or technical services (Section 194J)",
        source: "EXAMPLE SOFTWARE PRIVATE LIMITED (EXMP05678F)",
        layout: "tds",
        rows: [
          ["1", "Q1(Apr-Jun)", "30/04/2024", "2,00,000", "20,000", "20,000", "Active"],
          ["2", "Q1(Apr-Jun)", "31/05/2024", "2,00,000", "20,000", "20,000", "Active"],
          ["3", "Q1(Apr-Jun)", "30/06/2024", "2,50,000", "25,000", "25,000", "Active"],
        ],
      },
    ],
    ["block", { code: "TDS-194C", description: "Receipts from contract (Section 194C)", source: "SAMPLE EVENTS LLP (DELS09876G)", layout: "tds", rows: [["1", "Q3(Oct-Dec)", "05/11/2024", "40,000", "400", "400", "Active"]] }],
    ["category", "Receipts from life insurance policy"],
    ["block", { code: "TDS-194DA", description: "Payment in respect of life insurance policy (Section 194DA)", source: "EXAMPLE LIFE INSURANCE LIMITED (MUME04321H)", layout: "tds", rows: [["1", "Q2(Jul-Sep)", "02/07/2024", "1,36,000", "6,800", "6,800", "Active"]] }],
    ["note", TDS_NOTE],
    ["part", B2],
    ["category", "Dividend"],
    ["block", { code: "SFT-18(Div)", description: "Dividend on units of mutual fund (SFT-018)", source: REGISTRAR, layout: "fundDividend", rows: [["1", "Q4(Jan-Mar)", FOLIO, ["Sample Mutual Fund", "(S01)"], "1", "First", "640", "Active"]] }],
    ["category", "Sale of securities and units of mutual fund"],
    [
      "block",
      {
        code: "SFT-17-LES(M)",
        description: "Sale of listed equity share (Depository)",
        source: DEPOSITORY,
        layout: "depositorySales",
        // paise were reported: three lines in whole rupees and a sum one rupee more
        amount: "36,001",
        rows: [
          depositoryRow("1", "29/10/2024", SHARE, ["Listed Equity", "Share"], "Market", "Market", "Short", "10", "1,200.05", "12,000", "9,000"),
          depositoryRow("2", "30/10/2024", SHARE, ["Listed Equity", "Share"], "Market", ["Off", "market"], "Long", "20", "1,200.04", "24,000", "15,000.50"),
          "BREAK",
          depositoryRow("3", "30/10/2024", SHARE, ["Listed Equity", "Share"], "Market", "Market", "Long", "20", "1,150", "23,000", "15,000", "Inactive"),
        ],
      },
    ],
    [
      "block",
      {
        code: "SFT-17-EMF(M)",
        description: "Sale of unit of equity oriented mutual fund (Depository)",
        source: DEPOSITORY,
        layout: "depositorySalesWide",
        rows: [depositoryRow("1", "11/12/2024", FUND_UNIT, ["Unit of Equity", "Oriented Mutual", "Fund"], "Market", "Market", "Short", "50", "250", "12,500", "11,000")],
      },
    ],
    ["category", "Miscellaneous payment"],
    ["block", { code: "SFT-006", description: "Payments made in respect of credit card (SFT-006)", source: "EXAMPLE CARDS LIMITED (AAACE4444Q.AC001)", layout: "card", rows: [["1", "28/05/2025", "5,40,000", "-", "0", "Active"]] }],
    ["category", "Purchase of securities and units of mutual funds"],
    // the block's amount is the money received, which this source reports as none: what was paid stands in its own column
    ["block", { code: "SFT-007", description: "Purchase of bonds or debentures (SFT-007)", source: "SAMPLE BOND PLATFORM PRIVATE LIMITED (AAACS5555R.AZ004)", layout: "bonds", rows: [["1", "30/05/2025", "0", "1,00,000", "Active"]] }],
    ["block", { code: "SFT-17(Pur)", description: "Purchase of securities (SFT - 017)", source: DEPOSITORY, layout: "marketPurchase", rows: [["1", "-", DEMAT, "First", "75,000", "36,000", "Active"]] }],
    ["part", B7],
    ["category", "Outward foreign remittance/purchase of foreign currency"],
    [
      "block",
      {
        code: "15CC-S0001",
        description: "Outward foreign remittance - Indian portfolio investment abroad in equity shares - (Purpose Code: S0001)",
        source: BANK_SFT,
        layout: "remittance",
        rows: [
          ["1", "EXAMPLE BROKER INC (NOTAVAILABLE)", "03/06/2024", "UNITED STATES OF AMERICA", "83,500", "Active"],
          ["2", "EXAMPLE BROKER INC (NOTAVAILABLE)", "09/09/2024", "UNITED STATES OF AMERICA", "41,750", "Active"],
        ],
      },
    ],
    ["block", { code: "15CC-S1302", description: "Outward foreign remittance - Remittance towards personal gifts and donations - (Purpose Code: S1302)", source: BANK_SFT, layout: "remittance", rows: [["1", "C D SAMPLE (NOTAVAILABLE)", "01/02/2025", "NEW ZEALAND", "25,000", "Active"]] }],
    ["part", B3],
    [
      "table",
      "challans",
      [
        challan("1", "2024-25", ["Advance", "Tax"], "30,000", "0", "30,000", "13/12/2024"),
        challan("2", "2023-24", ["Self", "Assessment"], "12,340", "160", "12,500", "18/07/2024"),
        "BREAK",
        challan("3", "2021-22", ["Outstanding", "Demand", "(Regular", "Assessment", "Tax) / TDS/", "TCS Regular", "Assessment"], "980", "0", "980", "06/02/2025"),
      ],
    ],
    ["note", [TAX_NOTE[0], "BREAK", TAX_NOTE[1]]],
    ["part", B4],
    ["category", "Refund"],
    ["empty", "refunds"],
  ],
});

statement("ais_empty_like.pdf", {
  fy: "2020-21",
  generated: "19/11/2021, 18:00:00",
  parts: [["part", B1], ["empty", "block"], ["note", TDS_NOTE], ["part", B2], ["empty", "block"], ["part", B7], ["empty", "block"], ["part", B3], ["empty", "challans"], ["note", TAX_NOTE], ["part", B4], ["category", "Refund"], ["empty", "refunds"]],
});

// MISREAD. A statement that does not agree with itself, each in a block of its own:
//   1  TDS-194A      its amount is 500 more than its Active lines add up to
//   2  TDS-194J      its count is 3 and it has two Active lines
//   3  SFT-015       a line's number goes from 1 to 3
//   4  SFT-016(SB)   its table has a line with no status
//   5  SFT-006       its table has a column the reader has not met
//   7  SFT-015       the block before it, 6, is missing
// and besides: a line that is in no table, a part the reader has not met with a row in it, a last page that says it is page 4
// of 4 where the file has three. Two things are read without complaint: a category the reader has no topic for (kept under
// its own name, with a note) and a status other than Active or Inactive (kept, and left out of the block's count and amount).
statement("ais_misread_like.pdf", {
  fy: "2023-24",
  pagesPrinted: (n, of) => (n === of ? [n + 1, of + 1] : [n, of + 1]),
  parts: [
    ["part", B1],
    ["category", "Interest from deposit"],
    ["block", { code: "TDS-194A", description: INTEREST_194A, source: BANK, layout: "tds", amount: "3,500", rows: [["1", "Q1(Apr-Jun)", "30/06/2023", "1,200", "120", "120", "Active"], ["2", "Q3(Oct-Dec)", "31/12/2023", "1,800", "180", "180", "Active"]] }],
    ["category", "Business receipts"],
    [
      "block",
      { code: "TDS-194J", description: "Receipt of fees for professional or technical services (Section 194J)", source: "EXAMPLE SOFTWARE PRIVATE LIMITED (EXMP05678F)", layout: "tds", count: 3, rows: [["1", "Q1(Apr-Jun)", "30/04/2023", "1,000", "100", "100", "Active"], ["2", "Q1(Apr-Jun)", "31/05/2023", "2,000", "200", "200", "Active"]] },
    ],
    ["category", "Winnings from lottery or crossword puzzle"],
    ["block", { serial: 3, code: "TDS-194B", description: "Winnings from lottery or crossword puzzle (Section 194B)", source: "SAMPLE GAMES LIMITED (DELS02468J)", layout: "tds", rows: [["1", "Q2(Jul-Sep)", "01/08/2023", "10,000", "3,000", "3,000", "Active"], ["2", "Q2(Jul-Sep)", "01/08/2023", "10,000", "3,000", "3,000", "Deleted"]] }],
    ["break"],
    ["part", B2],
    ["line", [[15, "This line belongs to no table"], [400, "at all"]]],
    ["category", "Dividend"],
    ["block", { code: "SFT-015", description: "Dividend income (SFT-015)", source: "EXAMPLE INDUSTRIES LIMITED (AAACE1234K.AZ001)", layout: "dividend", count: 2, amount: "200", rows: [["1", "31/05/2024", "75", "Active"], ["3", "31/05/2024", "125", "Active"]] }],
    ["category", "Interest from savings bank"],
    ["block", { code: "SFT-016(SB)", description: "Interest income (SFT-016) - Savings", source: BANK_SFT, layout: "interest", count: 2, amount: "3,000", rows: [["1", "30/05/2024", ACCOUNT, "Savings", "1,000", "Active"], ["2", "30/05/2024", ACCOUNT, "Savings", "2,000", ""]] }],
    ["category", "Miscellaneous payment"],
    ["block", { code: "SFT-006", description: "Payments made in respect of credit card (SFT-006)", source: "EXAMPLE CARDS LIMITED (AAACE4444Q.AC001)", layout: "unknown", rows: [["1", "28/05/2024", "1,200", "5,40,000", "Active"]] }],
    ["category", "Dividend"],
    ["block", { serial: 7, code: "SFT-015", description: "Dividend income (SFT-015)", source: "SAMPLE TRADING COMPANY LIMITED (AAACS5678L.AZ002)", layout: "dividend", rows: [["1", "28/05/2024", "60", "Active"]] }],
    ["break"],
    ["part", "Part B5-Information relating to something new"],
    ["category", "Something new"],
    ["block", { code: "NEW-001", description: "Something new (NEW-001)", source: BANK, layout: "dividend", rows: [["1", "28/05/2024", "999", "Active"]] }],
    ["part", B3],
    ["empty", "challans"],
    ["part", B4],
    ["category", "Refund"],
    ["empty", "refunds"],
  ],
});
