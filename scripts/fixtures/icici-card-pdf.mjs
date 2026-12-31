// Generates fixtures/cards/icici_card_like.pdf, icici_credit_like.pdf, icici_empty_like.pdf and icici_misread_like.pdf: ICICI
// Bank "CREDIT CARD STATEMENT" PDFs in the bank's layout. The first page holds the name and address, the statement date (the
// last day of its period) and the due date, the summary (total due = previous + purchases + cash advances − payments, the figures under a line of signs), the
// credit limits, then the lines under "Date | SerNo. | Transaction Details | Reward Points | Intl.# amount | Amount (in `)"
// with a pie chart's labels printed left of them, and at its foot the statement period. Left of the table's foot is the
// block of what the card earned: "EARNINGS", then "Earned" and "Earnings transfered to <a balance>*" (the bank's spelling)
// with a figure under each, both the points beside the lines added up, and the note that the earnings are paid as that
// balance. A masked card number heads each card's lines. The first fixture has two cards, a line dated before the period, a merchant that runs onto a second line, a
// refund with points taken back, a foreign purchase, a late fee with its tax, a cash advance, runs onto a second page, and
// prints a loan's table under the note that ends its lines; then come the terms (naming the card) and a page of worked
// examples that are not lines. The second ends in credit
// ("1,500.00 CR"); the third is the same card with nothing in the period; the fourth prints purchases its lines do not
// reach. All data is synthetic: no real names, numbers or merchants.
//
//   node scripts/fixtures/icici-card-pdf.mjs

import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "cards");
mkdirSync(outDir, { recursive: true });

// Indian grouping: 1,21,235.00
const fig = (n) => {
  const [whole, paise] = Math.abs(n).toFixed(2).split(".");
  const head = whole.length > 3 ? whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," : "";
  return `${head}${whole.slice(-3)}.${paise}`;
};
const owed = (n) => (n < 0 ? `${fig(n)} CR` : fig(n));
const RIGHT = 557;
// the type of the table; headings are larger
const FONT = 5.8;

// A row: [date, merchant, points, foreign | null, amount, { cr, wrap, chart }] where `wrap` is the rest of a long merchant
// printed under the row and `chart` a label of the pie chart printed left of it, a little off its line.
// "CARD:<number>" heads a card's lines; ["PAGE"] carries the table onto a new page.
function build(file, s) {
  const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false, bufferPages: true, info: { Title: "Credit Card Statement" } });
  doc.pipe(createWriteStream(join(outDir, file)));
  const text = (str, x, y, size = FONT) => doc.font("Helvetica").fontSize(size).text(str, x, y, { lineBreak: false });
  const right = (str, y, size = FONT) => text(str, RIGHT - doc.font("Helvetica").fontSize(size).widthOfString(str), y, size);
  let pageNo = 0;
  let serial = 7300000000 + s.serialFrom;
  const foot = () => text(`Page ${pageNo} of ${s.pages}`, 525, 821);
  const page = () => {
    doc.addPage();
    pageNo += 1;
    foot();
  };
  const tableHead = (y) => {
    text("Date", 208, y);
    text("SerNo.", 262, y);
    text("Transaction Details", 305, y);
    text("Reward", 443, y);
    text("Intl.", 486, y);
    text("#", 496, y - 2, 3.4);
    text("Amount (in", 522, y);
    text("`", 554, y);
    text(")", 557, y);
    text("Points", 445, y + 9);
    text("amount", 481, y + 9);
  };

  page();
  text("CREDIT CARD STATEMENT", 38, 50, 9);
  ["MR A B SAMPLE", "12 SAMPLE STREET", "SAMPLE NAGAR", "SAMPLE CITY 000001"].forEach((l, i) => text(l, 38, 88 + i * 9));
  text("Download the bank's app to -", 276, 88);
  text("View statement instantly", 285, 96);
  text("Scan the code, to know about the Credit Card services,", 277, 149);
  text("on ICICI Bank's app.", 277, 155);
  // each label is printed twice in one place (the bank's bold), beside a note of the bank's
  text("STATEMENT DATE", 79, 187);
  text("STATEMENT DATE", 79, 187);
  text("All communications are being sent to your registered contact details", 215, 187);
  text(s.date, 73, 199);
  text("PAYMENT DUE DATE", 75, 217);
  text("PAYMENT DUE DATE", 75, 217);
  text(s.due, 72, 228);
  text("Scan to Pay using", 440, 228);
  text("any UPI Application", 440, 240);
  text("STATEMENT SUMMARY", 205, 248);
  [
    ["Total Amount due", 81],
    ["Previous Balance", 221],
    ["Purchases / Charges", 306],
    ["Cash Advances", 404],
    ["Payments / Credits", 488],
  ].forEach(([str, x]) => text(str, x, 268));
  [
    ["=", 189],
    ["+", 285],
    ["+", 378],
    ["-", 471],
  ].forEach(([str, x]) => text(str, x, 277));
  [
    [owed(s.due_), 92],
    [owed(s.previous), 243],
    [fig(s.purchases), 322],
    [fig(s.cash), 422],
  ].forEach(([str, x]) => {
    text("`", x - 5, 283);
    text(str, x, 283);
  });
  text("`" + fig(s.payments), 496, 283);
  text("Minimum Amount due", 73, 308);
  text("CREDIT SUMMARY", 205, 308);
  text("`", 96, 322);
  text(fig(Math.max(s.due_, 0) * 0.05), 101, 322);
  [
    ["Credit Limit", 208],
    ["(Including cash)", 246],
    ["Available Credit", 291],
    ["(Including cash)", 343],
    ["Cash Limit", 412],
    ["Available Cash", 496],
  ].forEach(([str, x]) => text(str, x, 328, 5));
  text("Interest will be charged if your", 72, 338, 5);
  text("total amount due is not paid", 76, 345, 5);
  [
    ["3,00,000.00", 226],
    ["2,80,000.00", 315],
    ["30,000.00", 413],
    ["30,000.00", 504],
  ].forEach(([str, x]) => {
    text("`", x - 5, 349);
    text(str, x, 349);
  });
  tableHead(368);
  text("SPENDS OVERVIEW", 89, 373);
  let y = 392;
  const legend = () => {
    text("#", 205, y - 5, 3.4);
    text("International Spends", 209, y - 4, 5);
  };
  for (const row of s.lines) {
    if (typeof row === "string") {
      text(row.replace(/^CARD:/, ""), 208, y - 2, 7.7);
      y += 14;
      continue;
    }
    if (row[0] === "PAGE") {
      text("For any query, you may write to us or call us at 1800 000 0000.", 205, 693);
      page();
      tableHead(60);
      y = 84;
      continue;
    }
    const [date, merchant, points, foreign, amount, o = {}] = row;
    // a label of the chart, its baseline two points above the row's: near enough to read as one line with it
    if (o.chart) text(o.chart, 150, y - 2.2);
    text(date, 208, y);
    text(String(serial++), 252, y);
    text(merchant, 305, y);
    text(String(points), 454 - doc.font("Helvetica").fontSize(FONT).widthOfString(String(points)) / 2, y);
    if (foreign) text(foreign, 472, y);
    right(o.cr ? `${fig(amount)} CR` : fig(amount), y);
    if (o.wrap) {
      y += 7;
      text(o.wrap, 305, y);
    }
    y += 13;
  }
  legend();
  // another table under the note that ends the lines: a dated line of it is not a line of the statement
  if (s.loan) {
    text("EMI / PERSONAL LOAN ON CREDIT CARD", 208, y + 20);
    text("Creation Date", 208, y + 32);
    text("Loan Details", 305, y + 32);
    text("Outstanding", 522, y + 32);
    text("11/09/2024", 208, y + 44);
    text("SAMPLE LOAN 3 OF 12", 305, y + 44);
    right("9,000.00", y + 44);
  }
  if (pageNo === 1) text("For any query, you may write to us or call us at 1800 000 0000.", 205, 693);
  // the chart's legend, the earnings and the foot of the first page are printed there whatever the table ran onto
  doc.switchToPage(0);
  text("Others-83%", 53, 523);
  text("Dining-17%", 126, 523);
  // what the lines earned, and the same paid out: each figure centred under its label
  const earned = String(rowsOf(s.lines).reduce((a, r) => a + r[2], 0));
  const centred = (str, x, y) => text(str, x - doc.font("Helvetica").fontSize(FONT).widthOfString(str) / 2, y);
  text("EARNINGS", 91, 656);
  text("Earned", 59, 676);
  text("Earnings transfered to", 112, 672);
  text(`${s.balance}*`, 113, 679);
  centred(earned, 74, 697);
  centred(earned, 151, 697);
  text(`*Earnings will be in the form of ${s.balance} and can be`, 36, 710, 5);
  text("used for purchasing at the partner's shop and at its partner merchants.", 36, 717, 5);
  text("IMPORTANT MESSAGES", 211, 710);
  text("Mark-up fee and corresponding GST levied is included in the transaction amount displayed.", 223, 776, 5);
  text("ICICI Bank Credit Card GST Number: 27AAAAA0000A1Z5", 40, 765, 5);
  text(`Statement period : ${s.period}`, 40, 783, 5);
  text("Place of supply: Sample State", 40, 789, 5);
  text("Invoice No: 730000000000", 40, 821, 5);
  doc.switchToPage(pageNo - 1);

  // the terms: the way to them names the card
  page();
  text("MOST IMPORTANT TERMS AND CONDITIONS (MITC)", 40, 60, 9);
  text("To get the complete version of Credit Cards – Most Important Terms and Conditions (MITC), please visit:", 37, 87);
  text("ICICI Bank Website > Products >", 426, 87);
  text(`Credit Cards> ${s.product} > Quick links for your reference > MITC, T&C and FAQs`, 37, 97);
  text("GREAT OFFERS ON YOUR CARD", 159, 166, 9);
  text("EARN", 221, 255);
  text("3%", 207, 277);
  text("BACK", 221, 292);

  // worked examples: numbered lines with figures, never the statement's own
  page();
  text("Interest will be charged if the Total Amount Due (TAD) is not paid by the payment due date.", 28, 83);
  text("SL. No", 42, 641);
  text("Transaction", 268, 641);
  text("`", 534, 641);
  [
    ["1", "Purchase on Sep 20, 2023", "2,000"],
    ["2", "Total Amount Due on statement dated Oct 08, 2023 (1)", "2,000"],
    ["3", "Minimum Amount Due on statement dated Oct 08, 2023 (5% of TAD)", "100"],
    ["4", "Payment due date - Oct 26, 2023", ""],
    ["5", "Convenience Fee on Rent Pay on Oct 15, 2023", "20"],
    ["6", "GST on Convenience Fee", "3.60"],
    ["7", "Interest on 20th Sep 2023 Transaction for 50 days (20 Sep - 8 Nov)", "111.78"],
  ].forEach(([n, what, amount], i) => {
    text(n, 34, 658 + i * 17);
    text(what, 87, 658 + i * 17);
    if (amount) text(amount, 535, 658 + i * 17);
  });
  doc.end();
}

const rowsOf = (lines) => lines.filter((r) => Array.isArray(r) && r[0] !== "PAGE");
const sum = (lines, pick) => Math.round(rowsOf(lines).filter(pick).reduce((a, r) => a + r[4], 0) * 100) / 100;
const isCredit = (r) => Boolean(r[5]?.cr);
const isCash = (r) => /CASH ADVANCE/.test(r[1]);
const totals = (previous, lines) => {
  const purchases = sum(lines, (r) => !isCredit(r) && !isCash(r));
  const cash = sum(lines, (r) => !isCredit(r) && isCash(r));
  const payments = sum(lines, isCredit);
  return { previous, purchases, cash, payments, due_: Math.round((previous + purchases + cash - payments) * 100) / 100 };
};

const CARD = [
  "CARD:4000XXXXXXXX1001",
  ["02/10/2024", "BLUE GROCER LUCKNOW IN", 12, null, 1240],
  ["04/10/2024", "CLICK TO PAY PAYMENT RECEIVED", 0, null, 15000, { cr: true }],
  ["05/10/2024", "SKYLINE BOOKS HTTP://WWW.SK IN", 59, null, 1180],
  ["09/10/2024", "GREEN DAIRY PRIVATE LIM JAIPUR", 63, null, 6320, { wrap: "IN" }],
  ["12/10/2024", "TINYCLOUD SAN FRANCISCO US", 21, "25.00 USD", 2150.75, { chart: "17%" }],
  ["17/10/2024", "SKYLINE BOOKS HTTP://WWW.SK IN", 624, null, 12480],
  ["24/10/2024", "SKYLINE BOOKS HTTP://WWW.SK IN", -624, null, 12480, { cr: true }],
  ["PAGE"],
  ["25/10/2024", "Late Payment Fee", 0, null, 500],
  ["25/10/2024", "IGST-CI@18%", 0, null, 90],
  "CARD:4000XXXXXXXX1028",
  ["27/10/2024", "BLUE CINEMA LUCKNOW IN", 6, null, 640],
  ["28/10/2024", "BBPS Payment received", 0, null, 1000, { cr: true }],
  ["31/10/2024", "PARKING FEE DESK LUCKNOW IN", 30, null, 3000],
  ["03/11/2024", "ATM CASH ADVANCE LUCKNOW IN", 0, null, 2000],
];

const CREDIT = [
  "CARD:4000XXXXXXXX2003",
  ["06/05/2025", "CLICK TO PAY PAYMENT RECEIVED", 0, null, 1250, { cr: true }],
  ["24/05/2025", "BBPS Payment received", 0, null, 600, { cr: true }],
  ["31/05/2025", "BLUE GROCER LUCKNOW IN", -45, null, 900, { cr: true }],
];

const card = totals(15000, CARD);
build("icici_card_like.pdf", { product: "Skyline Credit Card", balance: "Skyline Pay balance", date: "November 3, 2024", due: "November 21, 2024", period: "October 4, 2024 to November 3, 2024", pages: 4, serialFrom: 100, loan: true, ...card, lines: CARD });

const credit = totals(1250, CREDIT);
const creditBase = { product: "Harbour Credit Card", balance: "Harbour Pay balance", date: "June 3, 2025", due: "June 21, 2025", period: "May 4, 2025 to June 3, 2025", pages: 3, serialFrom: 500, lines: CREDIT };
build("icici_credit_like.pdf", { ...creditBase, ...credit });
// the months after it, with nothing bought or paid: the credit balance carried
build("icici_empty_like.pdf", { ...creditBase, date: "August 3, 2025", due: "August 21, 2025", period: "June 4, 2025 to August 3, 2025", ...totals(credit.due_, []), lines: [] });
// the summary says 1,000.00 more was charged than the lines show
build("icici_misread_like.pdf", { ...creditBase, ...credit, purchases: credit.purchases + 1000, due_: credit.due_ + 1000 });
console.log(`wrote 4 statements to ${outDir}: card total due ${owed(card.due_)}, credit total due ${owed(credit.due_)}`);
