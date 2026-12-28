// Generates fixtures/retirement/canara_ppf_like.pdf and canara_ppf_unknown_like.pdf: a Canara Bank "PPF Statement" in the
// bank's layout (a details block, then Transaction Date | Transaction ID | Narration | DR or CR | Cheque Number | Cheque Date |
// Credit Amount | Debit Amount | Balance, the header printed on two lines and repeated on every page, narrations wrapping onto
// the lines below their row, Indian digit grouping). The first fixture opens with money already in the account (its first
// balance exceeds its first credit), has a penalty credit and the equal penalty debit on one day, and runs onto a second page.
// The second holds narrations the reader does not know and a balance that does not follow. All data is synthetic: no real
// names, branches or account numbers.
//
//   node scripts/fixtures/canara-ppf-pdf.mjs

import { createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "retirement");

/** Indian grouping: 1,50,000.00 */
function inr(n) {
  const [int, frac] = n.toFixed(2).split(".");
  const last3 = int.slice(-3);
  const rest = int.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + last3 : last3;
  return `${grouped}.${frac}`;
}

// [date, id, narration lines, C/D, credit, debit, balance]
const MAIN = [
  ["10-Jun-2018", "7100001", ["ACCOUNT", "SUBSCRIPTION"], "C", 15000, 0, 40000],
  ["31-Mar-2019", "7100002", ["PPF interest", "Paid"], "C", 2900, 0, 42900],
  ["05-Apr-2019", "7100003", ["PPF", "Subscription", "through Net", "Banking"], "C", 5000, 0, 47900],
  ["31-Mar-2020", "7100004", ["PPF interest", "Paid"], "C", 3750, 0, 51650],
  ["08-Apr-2020", "7100005", ["PPF", "Subscription", "through Mobile", "Banking"], "C", 5000, 0, 56650],
  ["31-Mar-2021", "7100006", ["PPF interest", "Paid"], "C", 4000, 0, 60650],
  // page 2
  ["31-Mar-2022", "7100007", ["PPF interest", "Paid"], "C", 4300, 0, 64950],
  ["09-May-2022", "7100008", ["PPF", "Subscription", "through Net", "Banking"], "C", 1000, 0, 65950],
  ["09-May-2022", "7100009", ["PPF Penalty"], "C", 50, 0, 66000],
  ["09-May-2022", "7100010", ["PPF Penalty"], "D", 0, 50, 65950],
  ["31-Mar-2023", "7100011", ["PPF interest", "Paid"], "C", 4650, 0, 70600],
  ["12-Dec-2023", "7100012", ["PPF", "Subscription", "through Mobile", "Banking"], "C", 20000, 0, 90600],
  ["31-Mar-2024", "7100013", ["PPF interest", "Paid"], "C", 5350, 0, 95950],
];

const UNKNOWN = [
  ["02-Jan-2017", "7200001", ["ACCOUNT", "SUBSCRIPTION"], "C", 5000, 0, 5000],
  ["20-Feb-2017", "7200002", ["PPF Transfer", "In"], "C", 2000, 0, 7000],
  ["14-Mar-2017", "7200003", ["PPF Loan", "Disbursed"], "D", 0, 1000, 6000],
  // the balance should read 6,500.00
  ["28-Mar-2017", "7200004", ["ACCOUNT", "SUBSCRIPTION"], "C", 500, 0, 6600],
];

const FONT = 7;
const HEAD = [
  // first header line: [text, x]
  [["Transaction", 63], ["Transaction", 125], ["Narration", 193], ["DR or CR", 255], ["Cheque", 321], ["Cheque Date", 372], ["Credit", 449], ["Debit Amount", 492], ["Balance", 545]],
  [["Date", 78], ["ID", 146], ["Number", 320], ["Amount", 445]],
];
const X = { date: 60, id: 123, narration: 185, drcr: 247, credit: 434, debit: 494, balance: 533 };

function build(file, rows, { from, to, account, firstPage }) {
  const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false, info: { Title: "PPF Statement" } });
  doc.pipe(createWriteStream(join(outDir, file)));
  const text = (s, x, y, bold = false) => doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(FONT).text(s, x, y, { lineBreak: false });
  let y = 0;
  const header = (top) => {
    y = top;
    for (const [s, x] of HEAD[0]) text(s, x, y, true);
    y += 20;
    for (const [s, x] of HEAD[1]) text(s, x, y, true);
    y += 24;
  };
  const page = (first) => {
    doc.addPage();
    text(`Date : ${to.replace(/-/g, " ")}`, 520, 32);
    if (!first) return header(108);
    doc.font("Helvetica-Bold").fontSize(11).text("PPF Statement", 262, 136, { lineBreak: false });
    const details = [
      ["Bank Name", "CANARA BANK"],
      ["Branch Name", "SAMPLE NAGAR"],
      ["Module Name", "PUBLIC PROVIDENT FUND"],
      ["Customer Name", "A N OTHER"],
      ["Customer Id", "900000001"],
      ["Address", "1 SAMPLE STREET, SAMPLE CITY"],
      ["Full Name", "A N OTHER"],
      ["Nominee", "B N OTHER"],
      ["Maturity Date", "31-MAR-2033"],
      ["Date Range", `From ${from} to ${to}`],
    ];
    let dy = 168;
    for (const [k, v] of details) {
      text(k, 60, dy);
      text(v, 202, dy);
      dy += 17;
    }
    text(`PPF Account Number - ${account}`, 167, dy + 19, true);
    header(dy + 57);
  };
  page(true);
  rows.forEach((r, i) => {
    // the first page holds `firstPage` rows, the second the rest (the header printed again above them)
    if (i === firstPage) page(false);
    const [date, id, narr, dc, credit, debit, balance] = r;
    text(date, X.date, y);
    text(id, X.id, y);
    text(narr[0], X.narration, y);
    text(dc, X.drcr, y);
    text(inr(credit), X.credit, y);
    text(inr(debit), X.debit, y);
    text(inr(balance), X.balance, y);
    for (const more of narr.slice(1)) {
      y += 20;
      text(more, X.narration, y);
    }
    y += 24;
  });
  doc.end();
}

build("canara_ppf_like.pdf", MAIN, { from: "10-Jun-2018", to: "30-Jun-2024", account: "PPF0000098765432", firstPage: 6 });
build("canara_ppf_unknown_like.pdf", UNKNOWN, { from: "2-Jan-2017", to: "28-Mar-2017", account: "PPF0000011112222", firstPage: 20 });
console.log(`wrote ${MAIN.length} + ${UNKNOWN.length} rows to ${outDir}`);
