// Generates fixtures/cards/amex_charge_like.pdf, amex_credit_like.pdf and amex_misread_like.pdf: American Express (India)
// "Statement of Account" PDFs in the issuer's layout. Every page's head ("Prepared for | Membership Number | Date"), a summary
// (previous − credits + debits = closing), then lines under "Details | Foreign Spending | Amount Rs": a date with no year, the
// merchant and its place, a foreign amount where there is one, the rupee amount, and under a row a "CR", the currency's name
// or the card that paid. The charge-card fixture is made in January with December lines, runs onto a second page, and has a
// refund, foreign purchases with their mark-up and tax, a second card in an office's name and the issuer's fees: each group of
// lines under "New domestic transactions for <cardmember>" (or "New overseas …") and the card's number, with "Total of new
// transactions for …" and the group's sum under it. The credit-card fixture prints a statement period, single-digit days and
// a credit balance ("1,250.00CR"), and its groups as a credit card's statement does: no line above a group, and "New domestic
// transactions for <cardmember>" with the group's sum beside it under the group, the payments first and in neither group.
// The third prints debits its lines do not reach. All data is synthetic: no real names, numbers or merchants.
//
//   node scripts/fixtures/amex-card-pdf.mjs

import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "cards");
mkdirSync(outDir, { recursive: true });

const fig = (n) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const RIGHT = 525;
const FONT = 8;

// A row: [date, merchant, place | null, foreign | null, amount, under] where `under` is the lines printed under it:
// "CR", "CARD" (the card that paid, with CR), or a currency's name, optionally "<name>|CR".
// A string is a heading or total line, "<words>|<sum>" where it prints a sum (a group's lines with its refunds taken off; the
// overseas spend is the sums of the groups bought abroad); ["PAGE"] starts a new page.
function build(file, s) {
  const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false, info: { Title: "Statement of Account" } });
  doc.pipe(createWriteStream(join(outDir, file)));
  const text = (str, x, y) => doc.font("Helvetica").fontSize(FONT).text(str, x, y, { lineBreak: false });
  const right = (str, y) => text(str, RIGHT - doc.font("Helvetica").fontSize(FONT).widthOfString(str), y);
  let y = 0;
  let pageNo = 0;
  const head = () => {
    doc.addPage();
    pageNo += 1;
    let x = 71;
    for (const part of s.product) {
      text(part, x, 44);
      x += doc.widthOfString(part) + 6;
    }
    if (pageNo === 1) text("Corp.", 417, 44);
    text("Statement of Account", 71, 63);
    text(`Page ${pageNo} of ${s.pages}`, 352, 97);
    text("Prepared for", 14, 118);
    text("Membership Number", 345, 118);
    text("Date", 520, 118);
    text(s.holder, 14, 129);
    text(s.number, 301, 129);
    text(s.date, 475, 129);
    y = 141;
  };
  const tableHead = () => {
    text("Details", 14, y);
    text("Foreign Spending", 344, y);
    text("Amount Rs", 490, y);
    y += 16;
  };
  head();
  // the summary
  const [prevLabel, payLabel] = s.credit ? ["Opening Balance Rs", "Minimum Payment Rs"] : ["Previous Balance Rs", "Amount Payable Rs"];
  [
    [prevLabel, 47],
    ["New Credits Rs", 167],
    ["New Debits Rs", 276],
    ["Closing Balance Rs", 370],
    [payLabel, 475],
  ].forEach(([str, x]) => text(str, x, y));
  y += 18;
  const owed = (n) => (n < 0 ? `${fig(-n)}CR` : fig(n));
  [
    [owed(s.previous), 51],
    ["-", 112],
    [fig(s.credits), 158],
    ["+", 217],
    [fig(s.debits), 265],
    ["=", 324],
    [owed(s.closing), 371],
    [fig(Math.max(s.pay, 0)), 475],
  ].forEach(([str, x]) => text(str, x, y));
  y += 26;
  text(`Statement includes payments and charges received by ${s.longDate}`, 14, y);
  text(s.dueLong, 433, y);
  y += 24;
  if (s.period) {
    text("Statement Period", 14, y);
    text(s.period, 158, y);
    y += 18;
    text("Credit Summary", 14, y);
    text("Credit Limit Rs", 153, y);
    text("Available Credit Limit Rs", 227, y);
    y += 11;
    text(`At ${s.longDate}`, 14, y);
    text("400,000.00", 168, y);
    text("386,250.00", 282, y);
    y += 20;
  }
  tableHead();
  for (const row of s.lines) {
    if (typeof row === "string") {
      const [label, total] = row.split("|");
      text(label, 14, y);
      if (total) right(total, y);
      y += label.startsWith("Card Number") ? 15 : 12;
      continue;
    }
    if (row[0] === "PAGE") {
      // the page's foot, far under its last row: an address that must not be read as the row's currency
      text("SAMPLE CITY", 380, y + 60);
      head();
      y = 156;
      tableHead();
      continue;
    }
    const [date, merchant, place, foreign, amount, under] = row;
    text(date, 14, y);
    text(merchant, 86, y);
    if (place) text(place, 86 + doc.widthOfString(merchant) + 12, y);
    if (foreign !== null) text(fig(foreign), 385, y);
    right(fig(amount), y);
    for (const u of under ?? []) {
      y += 9;
      if (u === "CR") text("CR", 512, y + 2);
      else if (u === "CARD") {
        text(`Card Number ${s.number}`, 14, y);
        text("CR", 512, y);
      } else {
        const [name, cr] = u.split("|");
        text(name, name.length > 3 ? 329 : 387, y);
        if (cr) text("CR", 512, y);
      }
    }
    y += 18;
  }
  // a page of the issuer's notes: sentences that start with a date, an illustration with figures
  head();
  text("The Base Rate of Sample Banking Corp. stands revised from 10.00% to 9.50% with effect from 15th", 14, 160);
  text("March 2024.", 14, 170);
  text("December 20, 2023", 433, 185);
  text("1. Interest on Rs. 10,000, from 15th July – 22nd July (8 days) = Rs. 93.33", 14, 200);
  text("Standard Annual Fee: Rs. 48,000* + taxes", 14, 212);
  doc.end();
}

const sum = (lines, credit) =>
  lines
    .filter((r) => Array.isArray(r) && r[0] !== "PAGE" && (r[5] ?? []).some((u) => u === "CR" || u === "CARD" || u.endsWith("|CR")) === credit)
    .reduce((a, r) => a + r[4], 0);

const CHARGE = [
  ["December 20", "PAYMENT RECEIVED. THANK YOU", null, null, 43500, ["CARD"]],
  "New domestic transactions for A B SAMPLE",
  "Card Number XXXX-XXXXXX-41007",
  ["December 09", "GATEWAY*Blue Grocer", "Jaipur", null, 1276],
  ["December 09", "PAYCO*TINYCLOUD", "DEL", null, 5],
  ["December 09", "PAYCO*TINYCLOUD", "DEL", null, 5, ["CR"]],
  ["December 24", "Blue Books 8", "Nagpur", null, 1940.65],
  ["January 01", "SAMPLE AIRPORT SERV 000300", null, null, 3],
  ["December 17", "CORNER STORE #0142", "TORONTO", 27.35, 1698.15, ["CANADIAN DOLLAR"]],
  ["PAGE"],
  ["January 03", "GATEWAY*Green Dairy Jaipur", null, null, 4200],
  "Total of new transactions for A B SAMPLE|9,117.80",
  "New overseas transactions for A B SAMPLE",
  "Card Number XXXX-XXXXXX-41007",
  ["December 13", "LINEWORK.APP", "SAN FRANCISCO", null, 2874.36],
  ["December 16", "SKYFLARE", "SAN FRANCISCO", 4.15, 386.92, ["USD"]],
  ["December 16", "ISSUER MARKUP ASSESSMENT", null, null, 13.54],
  ["December 16", "GST/IGST@18%", null, null, 2.44],
  ["December 17", "FOREX MARKUP", null, null, 59.44],
  ["December 17", "GST/IGST@18%", null, null, 10.70],
  ["December 18", "RECORD SHOP PL", "TORONTO", 24.5, 1521.25, ["CANADIAN DOLLAR|CR"]],
  "Total of new overseas transactions for A B SAMPLE|1,826.15",
  "New domestic transactions for SAMPLE OFFICE",
  "Card Number XXXX-XXXXXX-41015",
  ["January 05", "Blue Cinema", "LUCKNOW", null, 575],
  "Total of new transactions for SAMPLE OFFICE|575.00",
  "OTHER ACCOUNT TRANSACTIONS",
  ["January 3", "1% CONVENIENCE FEE ON FUEL", null, null, 28.6],
  ["January 04", "GST/IGST@18%", null, null, 5.15],
  ["January 08", "MEMBERSHIP FEE", null, null, 5000],
  ["January 08", "GST/IGST@18%", null, null, 900],
  "Total of other account transactions|5,933.75",
  "TOTAL OVERSEAS SPEND IN CURRENT MONTH|1,826.15",
];

const CREDIT = [
  ["October 2", "PAYMENT RECEIVED. THANK YOU", null, null, 8400, ["CARD"]],
  ["October 16", "PAYMENT RECEIVED. THANK YOU", null, null, 3436, ["CARD"]],
  ["September 20", "Blue Cafe", "Indore", null, 912],
  ["September 29", "Blue Cafe", "Indore", null, 733],
  "New domestic transactions for A B SAMPLE|1,645.00",
  ["October 4", "SKYFLARE", "SAN FRANCISCO", 12.5, 1040.5, ["UNITED STATES DOLLAR"]],
  ["October 9", "LINEWORK.APP", "SAN FRANCISCO", 6, 499.5, ["UNITED STATES DOLLAR|CR"]],
  "New overseas transactions for A B SAMPLE|541.00",
  "TOTAL OVERSEAS SPEND IN CURRENT MONTH|541.00",
];

const charge = { previous: 43500, credits: sum(CHARGE, true), debits: sum(CHARGE, false) };
build("amex_charge_like.pdf", {
  product: ["American Express® Platinum Card"],
  holder: "A B SAMPLE",
  number: "XXXX-XXXXXX-41007",
  date: "08/01/2023",
  longDate: "January 8, 2023",
  dueLong: "January 26, 2023",
  pages: 3,
  ...charge,
  closing: charge.previous - charge.credits + charge.debits,
  pay: charge.previous - charge.credits + charge.debits,
  lines: CHARGE,
});

// the same card the month after, under a new number: it starts owing what the old number's statement ended on
const RENUMBERED = [
  ["January 20", "PAYMENT RECEIVED. THANK YOU", null, null, 17452.70, ["CARD"]],
  "New domestic transactions for A B SAMPLE",
  "Card Number XXXX-XXXXXX-51013",
  ["January 13", "Blue Books 8", "Nagpur", null, 1200],
  "Total of new transactions for A B SAMPLE|1,200.00",
];
const renumbered = { previous: charge.previous - charge.credits + charge.debits, credits: sum(RENUMBERED, true), debits: sum(RENUMBERED, false) };
build("amex_renumbered_like.pdf", {
  product: ["American Express® Platinum Card"],
  holder: "A B SAMPLE",
  number: "XXXX-XXXXXX-51013",
  date: "08/02/2023",
  longDate: "February 8, 2023",
  dueLong: "February 26, 2023",
  pages: 2,
  ...renumbered,
  closing: renumbered.previous - renumbered.credits + renumbered.debits,
  pay: renumbered.previous - renumbered.credits + renumbered.debits,
  lines: RENUMBERED,
});

const credit = { previous: 8400, credits: sum(CREDIT, true), debits: sum(CREDIT, false) };
const creditBase = {
  product: ["American Express® Platinum Reserve", "SM", "Credit Card"],
  credit: true,
  holder: "A B SAMPLE",
  number: "XXXX-XXXXXX-71003",
  date: "19/10/2023",
  longDate: "October 19, 2023",
  dueLong: "November 6, 2023",
  period: "From September 20 to October 19, 2023",
  pages: 2,
  pay: 0,
  lines: CREDIT,
};
build("amex_credit_like.pdf", { ...creditBase, ...credit, closing: credit.previous - credit.credits + credit.debits });
// the summary says 1,000.00 more was charged than the lines show
build("amex_misread_like.pdf", { ...creditBase, ...credit, debits: credit.debits + 1000, closing: credit.previous - credit.credits + credit.debits + 1000 });
console.log(`wrote 4 statements to ${outDir}: charge closing ${fig(charge.previous - charge.credits + charge.debits)}, credit closing ${fig(credit.previous - credit.credits + credit.debits)}`);
