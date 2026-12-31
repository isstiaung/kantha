// Generates fixtures/cards/axis_*.pdf: Axis Bank credit card statements in the bank's layout. Page 1: the card's name as the
// first line, a "PAYMENT SUMMARY" (total due, minimum due, period, due date, the day the statement was made), the card's number,
// seven figures under "Previous Balance - Payments - Credits + Purchase + Cash Advance + Other Debit&Charges = Total Payment
// Due", then "Account Summary": lines under "DATE | TRANSACTION DETAILS | MERCHANT CATEGORY | AMOUNT (Rs.)", each card's
// under a "Card No: … Name …" line, to "**** End of Statement ****"; the page's foot (a cheque note, messages, a rewards box).
// The last page is the bank's notes, with an illustration that has dates and figures of its own.
//
//   axis_myzone_like.pdf      the layout of 2020 to early 2022: a link under the heading, the merchant, city and country as
//                             separate pieces, Dr printed apart from the previous balance. Its table runs onto a second page;
//                             it has a line dated on the day the statement before was made, a refund, a foreign purchase with
//                             the bank's fee and tax, a wrapped cell, an annual fee, a merchant whose name reads like a charge.
//   axis_privilege_like.pdf   the layout since mid 2022: everything a few points higher, the merchant and its place run
//                             together, "8,200.00 Dr" in one piece. Two cards of one account; it ends with the bank owing.
//   axis_quiet_like.pdf       the month after it: no lines at all, the same credit balance before and after.
//   axis_unsummed_like.pdf    a summary that does not add up: "Payments" printed 0.00 in a month with a payment among its lines.
//   axis_misread_like.pdf     a summary that adds up and says 1,000.00 more was bought than the lines show.
// The rewards box at the page's foot has two shapes, and the bank's address runs on to the right of both:
//   - the earlier (my zone; quiet): "eDGE REWARD | BALANCE AS | CUSTOMER" over "POINTS | ON DATE | ID", the points, the day and
//     the customer's id 20 points under the first; quiet_like prints the headings with nothing under them;
//   - the later (privilege and the two made from it): "CUSTOMER ID" in one piece, the figures 22 points under, further right.
// All data is synthetic: no real names, numbers or merchants.
//
//   node scripts/fixtures/axis-card-pdf.mjs

import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "cards");
mkdirSync(outDir, { recursive: true });

const fig = (n) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const FONT = 7;
const RIGHT = 576;
/** The last line of a page's table before it runs on to the next. */
const LAST_ROW_Y = 534;

// A line: [date, details, category | null, amount, "Dr" | "Cr", wrap?]. `details` is a string (one piece) or the pieces of
// merchant, city and country. `wrap` = { above: [details, category], below: category }: a cell too long for its column, its
// other lines printed 4 points above and below the dated one. { card: "…" } heads a card's lines.
function build(file, s) {
  const doc = new PDFDocument({ size: [612, 1100], margin: 0, autoFirstPage: false, info: { Title: "Credit Card Statement" } });
  doc.pipe(createWriteStream(join(outDir, file)));
  const text = (str, x, y) => doc.font("Helvetica").fontSize(FONT).text(str, x, y, { lineBreak: false });
  const right = (str, y) => text(str, RIGHT - doc.font("Helvetica").fontSize(FONT).widthOfString(str), y);
  const old = s.layout === "old";
  // the newer layout prints everything under the heading 7 points higher
  const up = old ? 0 : -7;
  const cols = old ? { details: 180, category: 383, amount: 512, card: 86 } : { details: 184, category: 387, amount: 514, card: 83 };
  let pageNo = 0;
  const head = () => {
    doc.addPage();
    pageNo += 1;
    text(s.heading, old ? 291 : 266, 67 + up);
    // the link is under the first page's heading only
    if (old && pageNo === 1) text("https://www.axisbank.com/digital-banking", 208, 84);
  };
  const tableHead = (y) => {
    text("DATE", 50, y);
    text("TRANSACTION DETAILS", cols.details, y);
    text("MERCHANT CATEGORY", cols.category, y);
    text("AMOUNT (Rs.)", cols.amount, y);
  };
  const foot = () => {
    const y = old ? 562 : 643;
    text(`Your cheque should be payable to Axis Bank Card No.${s.number} . Please write your NAME & TELEPHONE No. on the reverse of the cheque.`, 70, y);
    text("Axis Bank Maharashtra GST registration no.: 27AAAAA0000A1Z5.", 70, y + 16);
    text("I M P O R T A N T M E S S A G E", 33, y + 33);
    text("* Schedule of charges on your credit card is being revised w.e.f. 12th April 2024, please refer MITC for details", 33, y + 40);
    text("CONTACT US", 363, y + 63);
    // the rewards box: its figures are centred under "POINTS", and the bank's address is printed on its lines, to the right
    const centred = (str, middle, at) => text(str, middle - doc.font("Helvetica").fontSize(FONT).widthOfString(str) / 2, at);
    const blank = s.points === null;
    text("For any assistance please visit", 222, y + 92);
    if (s.box === "old") {
      text("eDGE REWARD", 41, y + 97);
      text("BALANCE AS", 109, y + 97);
      text("CUSTOMER", 166, y + 97);
      text("s a m p l e b a n k . e x a m p l e / s u p p o r t", 222, y + 97);
      text("POINTS", 54, y + 105);
      text("ON DATE", 116, y + 105);
      text("ID", 183, y + 105);
      text("Manager, Customer Care, Sample Bank Ltd,", 222, y + 109);
      text("n o d a l . o f f i c e r @ s a m p l e b a n k . e x a m p l e", 379, y + 109);
      if (!blank) {
        centred(String(s.points), 67, y + 117);
        text(s.rewardsOn, 111, y + 117);
        text("80012345", 166, y + 117);
      }
      text("1 4 t h F l o o r ,", 222, y + 117);
      text('" S a m p l e p l e x " , P l o t N o 1 ,', 222, y + 126);
    } else {
      text("eDGE REWARD", 43, y + 97);
      text("BALANCE AS", 112, y + 97);
      text("CUSTOMER ID", 164, y + 97);
      text("Manager, Customer Care, Sample Bank Ltd, 1st Floor,", 222, y + 101);
      text("POINTS", 57, y + 105);
      text("ON DATE", 117, y + 105);
      text('"Sampleplex", Plot No 1, Sample Park, Sample Town', 222, y + 110);
      text("Sample Bank Ltd, 1st Floor, Sample Park", 379, y + 110);
      if (!blank) {
        centred(String(s.points), 69, y + 119);
        text(s.rewardsOn, 114, y + 119);
        text("80012345", 170, y + 119);
      }
      text("Sample City-000001", 222, y + 119);
      text("Park, Sample Town, Sample City- 000001", 379, y + 119);
    }
    text(`Page : ${pageNo} of ${s.pages}`, 535, old ? 1001 : 1073);
  };

  head();
  text("A B", 31, 102 + up);
  text("SAMPLE", 44, 102 + up);
  text("12 SAMPLE STREET,", 31, 115 + up);
  text("SAMPLE CITY 000001", 31, 123 + up);
  text("PAYMENT SUMMARY", 251, 217 + up);
  [
    ["Total Payment Due", 45],
    ["Minimum Payment Due", 144],
    ["Statement Period", 265],
    ["Payment Due Date", 376],
    ["Statement Generation Date", 472],
  ].forEach(([str, x]) => text(str, x, 231 + up));
  // 0.00 is printed with no Dr or Cr beside it
  const owed = (n, x, y) => {
    text(fig(Math.abs(n)), x, y);
    if (n !== 0) text(n < 0 ? "Cr" : "Dr", x + doc.widthOfString(fig(Math.abs(n))) + 6, y);
  };
  owed(s.closing, 57, 244 + up);
  owed(Math.max(s.minimum, 0), 166, 244 + up);
  text(s.period, 252, 244 + up);
  text(s.due, 389, 244 + up);
  text(s.made, 507, 244 + up);
  [
    ["Credit Card Number", 43],
    ["Credit Limit", 168],
    ["Available Credit Limit", 257],
    ["Available Cash Limit", 372],
  ].forEach(([str, x]) => text(str, x, 260 + up));
  text("For hassle free payments register for", 485, 264 + up);
  text(s.number, 46, 271 + up);
  text("75,000.00", 169, 271 + up);
  text("41,250.00", 284, 271 + up);
  text("15,000.00", 396, 271 + up);
  text("Auto-Debit facility on your card", 487, 271 + up);
  text("Previous Balance - Payments - Credits + Purchase + Cash Advance + Other Debit&Charges =Total Payment Due", old ? 34 : 69, 287 + up);
  text("Making only the minimum payment every", 479, 287 + up);
  text("month would result in the repayment", 485, 294 + up);
  const y7 = 301 + up;
  if (s.previous !== 0 && s.previousInOnePiece) text(`${fig(Math.abs(s.previous))} ${s.previous < 0 ? "Cr" : "Dr"}`, 44, y7);
  else owed(s.previous, 44, y7);
  [
    [s.payments, 113],
    [s.credits, 167],
    [s.purchases, 207],
    [s.cash, 270],
    [s.other, 340],
  ].forEach(([n, x]) => text(fig(n), x, y7));
  owed(s.closing, 401, y7);
  text("stretching over years with consequent interest", 474, y7);
  text("Account Summary", 266, 314 + up);
  tableHead(326 + up);

  let y = 336 + up;
  const line = (row) => {
    const [date, details, category, amount, mark, wrap] = row;
    if (wrap) {
      // the dated line sits in the middle of the cell's lines
      y += 4;
      text(wrap.above[0], 90, y - 4);
      text(wrap.above[1], 360, y - 4);
      text(wrap.below, 360, y + 4);
    }
    text(date, 35, y);
    let x = 90;
    for (const piece of Array.isArray(details) ? details : [details]) {
      text(piece, x, y);
      x += doc.widthOfString(piece) + 8;
    }
    if (category) text(category, 360, y);
    right(`${fig(amount)} ${mark}`, y);
    y += wrap ? 14 : 10;
  };
  for (const row of s.lines) {
    if (!Array.isArray(row)) {
      text("Card No:", cols.card, y);
      text(row.card, 122, y);
      text("Name", 260, y);
      text("A B SAMPLE", 287, y);
      y += 10;
      continue;
    }
    if (y > LAST_ROW_Y + up) {
      // the table runs on: this page's foot, then the heading again on the next
      foot();
      head();
      tableHead(87 + up);
      y = 97 + up;
    }
    line(row);
  }
  text("**** End of Statement ****", 248, y + 4);
  foot();

  // the bank's notes: an illustration with dates, amounts and a total of its own
  head();
  text("Finance Charge calculation", 43, 92 + up);
  text("Schedule of charges", 329, 92 + up);
  text("Interest on Rs.25000 @ 3.6% p.m. from 12th June to 20th", 37, 249 + up);
  text("1172.40", 279, 253 + up);
  text("Txn Date", 37, 459 + up);
  text("Type", 78, 459 + up);
  text("Cr/Db MAD Contribution", 179, 459 + up);
  text("25th Sep", 37, 473 + up);
  text("Purchase", 78, 473 + up);
  text("Db", 179, 473 + up);
  text("5%", 272, 473 + up);
  text("5000", 296, 473 + up);
  text("Total Amount Due", 178, 548 + up);
  text("8243.15", 288, 548 + up);
  text(`Page : ${pageNo} of ${s.pages}`, 535, old ? 1001 : 1073);
  doc.end();
}

/** The seven figures as the lines give them: every credit with no category that says PAYMENT is a payment, a debit with none the bank's own charge. */
function sums(lines) {
  const out = { payments: 0, credits: 0, purchases: 0, cash: 0, other: 0 };
  for (const r of lines) {
    if (!Array.isArray(r)) continue;
    const [, details, category, amount, mark] = r;
    const words = Array.isArray(details) ? details.join(" ") : details;
    if (mark === "Cr") out[/PAYMENT/.test(words) ? "payments" : "credits"] += amount;
    else out[category || r[5] ? "purchases" : "other"] += amount;
  }
  return out;
}
const closingOf = (previous, f) => Math.round((previous - f.payments - f.credits + f.purchases + f.cash + f.other) * 100) / 100;

const MYZONE = [
  { card: "40000000****1007" },
  // bought on the day the statement before was made, and the day after: both before the printed first day
  ["07/06/2021", ["BLUE MEDICALS", "SAMPLE CITY", "IN"], "MEDICAL", 1240, "Dr"],
  ["08/06/2021", ["24680XY01", "GREEN STREAMING", "SAMPLE TOWN"], "MISCELLANEOUS", 399, "Dr"],
  ["10/06/2021", "NEFT PAYMENT RECEIVED", null, 15000, "Cr"],
  ["11/06/2021", ["BLUE FUELS", "SAMPLE CITY", "IN"], "FUEL", 3150.5, "Dr"],
  ["12/06/2021", "FUEL CASHBACK REBATES", null, 31.2, "Cr"],
  ["12/06/2021", "SURCHARGE WAIVER", null, 12.6, "Cr"],
  ["14/06/2021", ["GREEN GROCER", "SAMPLE CITY", "IN"], "DEPT STORES", 2310, "Dr"],
  ["16/06/2021", ["BLUE CLOTHING", "SAMPLE TOWN", "IN"], "CLOTH STORES", 4620, "Dr"],
  ["17/06/2021", ["BLUE CLOTHING", "SAMPLE TOWN", "IN"], "CLOTH STORES", 1100, "Cr"],
  ["21/06/2021", ["0", "20210621"], null, 149, "Dr", { above: ["GATEWAY*GREEN BROADBAND SERVICES", "ELECTRONIC"], below: "PAYMENTS" }],
  ["24/06/2021", ["TINYCLOUD.COM", "SAN FRANCISCO", "US"], "RETAIL STORES", 1946.2, "Dr"],
  ["25/06/2021", "FOREIGN CURRENCY TRANSACTION FEE", null, 68.12, "Dr"],
  ["25/06/2021", "GST", null, 12.26, "Dr"],
  ["26/06/2021", ["LINEWORK.APP", "LONDON", "GB"], "MISC STORE", 1438.5, "Dr"],
  ["27/06/2021", "DCC MARKUP", null, 14.39, "Dr"],
  ["27/06/2021", "GST", null, 2.59, "Dr"],
  ["27/06/2021", ["TAX HELPERS", "SAMPLE CITY", "IN"], "GOVT SERVICES", 750, "Dr"],
  ["28/06/2021", ["BLUE CAFE", "SAMPLE CITY", "IN"], "RESTAURANTS", 386, "Dr"],
  ["30/06/2021", "IMPS PAYMENT 118112233445", null, 620, "Cr"],
  // the table's second page
  ["02/07/2021", "ANNUAL FEE", null, 2000, "Dr"],
  ["02/07/2021", "GST", null, 360, "Dr"],
  ["07/07/2021", ["GREEN BOOKS", "SAMPLE CITY", "IN"], "BOOKS AND STATIONERY", 812.35, "Dr"],
];

const PRIVILEGE = [
  { card: "400000******2003" },
  ["16/09/2023", "BLUE CAFE,SAMPLE CITY", "RESTAURANTS", 1860, "Dr"],
  ["22/09/2023", "BBPS PAYMENT RECEIVED - DP013265ABCDE1", null, 8200, "Cr"],
  ["27/09/2023", "GREEN AIRWAYSSAMPLE TOWNIN", "AIRLINES", 4275, "Dr"],
  // the card it replaced still pays what was set up on it
  { card: "400000******2019" },
  ["04/09/2023", "24680XY01 GREEN STREAMING", "MISCELLANEOUS", 399, "Dr"],
  ["20/09/2023", "TINYCLOUD.COMSAN FRANCISCOUS", "RETAIL STORES", 2088.6, "Dr"],
  ["21/09/2023", "FOREIGN CURRENCY TRANSACTION FEE", null, 73.1, "Dr"],
  ["21/09/2023", "GST", null, 13.16, "Dr"],
  ["28/09/2023", "GREEN AIRWAYSSAMPLE TOWNIN", "AIRLINES", 4275, "Cr"],
  ["01/10/2023", "UPI PAYMENT RECEIVED - 327412345678", null, 5683.86, "Cr"],
];

const base = { cash: 0, minimum: 100, box: "old", points: 1200, rewardsOn: "02-07-2021" };

const myzone = sums(MYZONE);
build("axis_myzone_like.pdf", {
  ...base,
  layout: "old",
  heading: "MY ZONE CREDIT CARD STATEMENT",
  number: "40000000****1007",
  period: "09/06/2021 - 08/07/2021",
  due: "28/07/2021",
  made: "08/07/2021",
  pages: 3,
  previous: 15000,
  ...myzone,
  closing: closingOf(15000, myzone),
  lines: MYZONE,
});

const privilege = sums(PRIVILEGE);
const privilegeBase = {
  ...base,
  layout: "new",
  heading: "Axis Bank Visa Privilege Credit Card Statement",
  number: "400000******2003",
  period: "05/09/2023 - 04/10/2023",
  due: "25/10/2023",
  // made a day before the printed period ends
  made: "03/10/2023",
  pages: 2,
  previous: 8200,
  previousInOnePiece: true,
  minimum: 0,
  box: "new",
  points: 12480,
  rewardsOn: "28-09-2023",
  lines: PRIVILEGE,
};
const owing = closingOf(8200, privilege);
build("axis_privilege_like.pdf", { ...privilegeBase, ...privilege, closing: owing });
build("axis_quiet_like.pdf", {
  ...privilegeBase,
  period: "05/10/2023 - 04/11/2023",
  due: "25/11/2023",
  made: "04/11/2023",
  // the earlier box, with nothing under its headings
  box: "old",
  points: null,
  previous: owing,
  payments: 0,
  credits: 0,
  purchases: 0,
  other: 0,
  closing: owing,
  lines: [{ card: "400000******2003" }],
});
// the bank's own slip: no payment counted in "Payments", the balances right all the same
build("axis_unsummed_like.pdf", { ...privilegeBase, ...privilege, payments: 0, closing: owing });
// 1,000.00 more bought than the lines show, the summary adding up
build("axis_misread_like.pdf", { ...privilegeBase, ...privilege, purchases: privilege.purchases + 1000, closing: owing + 1000 });
console.log(`wrote 5 statements to ${outDir}: my zone closing ${fig(closingOf(15000, myzone))}, privilege closing ${fig(owing)}`);
