// Generates fixtures/cards/hdfc_*.pdf: HDFC Bank credit card statements in the bank's two layouts.
//
// The older layout ("Account Summary": Opening Balance | Payment/Credits | Purchase/Debits | Finance Charges | Total Dues, tables
// under "Date | Transaction Description | Amount (in Rs.)", a credit printed with "Cr"):
//   hdfc_older_like.pdf        two pages of lines: charges dated on the statement before's day, a purchase with its time and
//                              reward points, a merchant whose name says FEES, a payment, a refund, finance charges, an
//                              instalment's principal, interest and processing fee, a cashback, a foreign purchase
//                              after the layout's "null", a foreign refund, the mark-up fee; then the summaries, whose lines
//                              are not the statement's: "Reward Points Summary" (its figures after a loose digit), the bonus
//                              points ("Rewards Program Points Summary", a reversal among them, a total printed with
//                              paise), "Cash back Summary", GST and instalments
//   hdfc_older_first_like.pdf  the layout's first form: marks and a run of loose figures above the name, dates with no time,
//                              no reward points, "null" as a piece of its own; a card's first statement (opening 0.00); its
//                              "Reward Points Summary" under the plain headings ("Earned"), no bonus points
//   hdfc_older_stays_like.pdf  a co-branded card: an empty column of the partner's points, "<Partner> Summary" (points
//                              earned, transferred to the partner, adjusted), the partner's bonus points, and the notes that
//                              say the points are those earned in the previous statement cycle
// The newer layout ("PREVIOUS STATEMENT DUES − PAYMENTS/CREDITS RECEIVED + PURCHASES/DEBIT + FINANCE CHARGES = TOTAL AMOUNT
// DUE", tables under "DATE & TIME | TRANSACTION DESCRIPTION | REWARDS | AMOUNT | PI", a "+" before a credit's amount, a long
// description printed above and below its row):
//   hdfc_newer_like.pdf        two pages of lines, the first page's table set to the right, with the same kinds of line; on
//                              page one the points balance (what is left under "Reward Points", then opening, earned,
//                              disbursed, adjusted, and the points expiring), under the tables the bonus points ("pts")
//   hdfc_newer_credit_like.pdf a co-branded card with its own points column, one payment, and a credit balance ("-0.18");
//                              the partner's balance on page one (what is left alone under the others), its bonus points
//                              and the note of the previous statement cycle
//   hdfc_newer_empty_like.pdf  the same card a month on, with no table at all: the credit balance carried; no balance of
//                              points and no bonus points, only the note about them
//   hdfc_newer_miles_like.pdf  the same card a month later still, as the layout then was: no balance of points, the bonus
//                              points with their total, and the note of the previous calendar month
//   hdfc_misread_like.pdf      the newer layout printing purchases its lines do not reach
// What is owed is carried to the paisa and the total to pay is printed to the rupee, as the bank prints them.
// All data is synthetic: no real names, numbers or merchants.
//
//   node scripts/fixtures/hdfc-card-pdf.mjs

import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "cards");
mkdirSync(outDir, { recursive: true });

// Indian grouping: 1,23,456.50
const fig = (n) => {
  const [whole, paise] = Math.abs(n).toFixed(2).split(".");
  const head = whole.length > 3 ? whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," : "";
  return `${n < 0 ? "-" : ""}${head}${whole.slice(-3)}.${paise}`;
};
const paise = (n) => Math.round(n * 100);
const GSTIN = "HDFC Bank Credit Cards GSTIN : 00AAAAA0000A0Z0";

function pen(doc, size) {
  const text = (str, x, y, font = "Helvetica") => doc.font(font).fontSize(size).text(str, x, y, { lineBreak: false });
  const width = (str) => doc.font("Helvetica").fontSize(size).widthOfString(str);
  return { text, width, line: (pieces, y) => pieces.forEach(([x, str]) => text(str, x, y)) };
}

/** What a statement's rows come to: [credits, debits other than finance charges, finance charges], in paise. */
function sums(rows) {
  let credits = 0;
  let debits = 0;
  let finance = 0;
  for (const r of rows) {
    if (!r.amount) continue;
    if (r.cr) credits += paise(r.amount);
    else if (/^FINANCE CHARGES/.test(r.desc ?? r.wrap?.[0] ?? "")) finance += paise(r.amount);
    else debits += paise(r.amount);
  }
  return { credits, debits, finance };
}

// ---------------------------------------------------------------------------
// The older layout. A row: { date, desc, place?, foreign?, points?, amount, cr?, lead? } (lead: the "null" before the date,
// "glued" or "piece"); { holder } a cardholder's name; { section } a table's heading (and its column headings); { page } a new page.

function older(file, s) {
  const doc = new PDFDocument({ size: [595, 915], margin: 0, autoFirstPage: false, info: { Title: "Credit Card Statement" } });
  doc.pipe(createWriteStream(join(outDir, file)));
  const { text, width, line } = pen(doc, 8);
  const small = pen(doc, 6);
  const RIGHT = 562;
  const c = s.first ? { date: 38, desc: 112, amountHead: 499, foreign: 413 } : { date: 18, desc: 110, amountHead: 504, foreign: 387 };
  let pageNo = 0;
  let y = 0;
  const pageHead = () => {
    if (pageNo > 0) text(`Page ${pageNo} of ${s.pages}`, 278, 895);
    doc.addPage();
    pageNo += 1;
    if (s.first) {
      text("Default", 155, 18);
      line([[155, "E"], [260, `${s.product} Credit Card Statement`]], 26);
      text("HSN Code - 9971", 461, 36);
      text(GSTIN, 212, 40);
    } else {
      text(`${s.product} Credit Card Statement`, 281, 21);
      text("HSN Code : 9971", 404, 36);
      text(GSTIN, 146, 41);
    }
    y = 61;
  };
  const tableHead = (name) => {
    text(`${name} Transactions`, 249, y);
    const [above, under] = s.pointsHead ?? [[411, "Feature Reward"], [432, "Points"]];
    if (!s.first) text(above[1], above[0], y + 12);
    line([[48, "Date"], [110, "Transaction Description"], [c.amountHead, "Amount (in Rs.)"]], y + (s.first ? 15 : 18));
    if (!s.first) text(under[1], under[0], y + 23);
    y += 45;
  };

  pageHead();
  if (s.first) {
    // a run of loose figures the layout leaves above the name: the date, the product, limits, digits one at a time
    line([[0, "7"], [9, "1"], [18, s.date], [27, s.product], [36, s.due], [54, "163.00"], [63, "50,000"], [72, "46,741"], [81, "20,000"], [84, "."], [86, "0"], [123, "0.000.00"], [130, "."]], 47);
    line([[0, `000${s.product}`], [20, "Name"], [54, `: ${s.holder}`], [335, "Statement for HDFC Bank Credit Card"]], 58);
    line([[20, "Email"], [54, ": SAMPLE@EXAMPLE.COM"]], 69);
    line([[20, "Address"], [54, ": 1 SAMPLE STREET"], [252, `Statement Date:${s.date}`], [368, `Card No: ${s.number}`]], 80);
    text("SAMPLE CITY-000000 XX", 60, 89);
    line([[2, "0"], [20, "GST No"], [54, ":"]], 108);
    text(s.date.slice(3), 3, 120);
  } else {
    line([[20, "Name"], [52, `: ${s.holder}`], [336, "Statement for HDFC Bank Credit Card"]], 58);
    line([[20, "Email"], [52, ": SAMPLE@EXAMPLE.COM"]], 71);
    line([[20, "Address"], [52, ": 1 SAMPLE STREET"], [253, `Statement Date:${s.date}`], [369, `Card No: ${s.number}`]], 80);
    text("SAMPLE CITY-000000 XX", 57, 92);
    line([[20, "GST No"], [52, ":"]], 113);
  }
  const closing = s.previous + (s.debits + s.finance - s.credits) / 100;
  const total = Math.round(closing);
  line([[267, "Payment Due Date"], [396, "Total Dues"], [488, "Minimum Amount Due"]], 102);
  line([[285, s.due], [401, fig(total)], [517, fig(Math.round(total / 20))]], 124);
  line([[281, "Credit Limit"], [376, "Available Credit Limit"], [492, "Available Cash Limit"]], 146);
  line([[290, "3,00,000"], [403, "2,87,188"], [517, "1,20,000"]], 168);
  text("Account Summary", 379, 195);
  line([[265, "Opening"], [330, "Payment/"], [396, "Purchase/"], [469, "Finance"]], 207);
  text("Total Dues", 532, 212);
  line([[265, "Balance"], [335, "Credits"], [405, "Debits"], [469, "Charges"]], 217);
  line([[265, fig(s.previous)], [333, fig(s.credits / 100)], [401, fig((s.printedDebits ?? s.debits) / 100)], [476, fig(s.finance / 100)], [537, fig(total)]], 237);
  text("Past Dues (If any)", 380, 266);
  text("Minimum", 540, 277);
  line([[258, "Overlimit"], [311, "3 Months+"], [370, "2 Months"], [428, "1 Month"], [473, "Current Dues"]], 282);
  text("Amount Due", 533, 287);
  line([[268, "0.00"], [324, "0.00"], [380, "0.00"], [436, "0.00"], [485, fig(total / 20)], [543, fig(Math.round(total / 20))]], 307);
  text("IMPORTANT INFORMATION", 254, 334);
  line([[255, "1."], [266, "A SAMPLE NOTICE OF THE BANK'S, PRINTED OVER TWO LINES ABOVE THE"]], 346);
  text("TABLES OF THE STATEMENT", 266, 356);
  y = 426;
  let below = false;

  for (const r of s.rows) {
    if (r.page) {
      pageHead();
      below = false;
      continue;
    }
    if (r.section) {
      if (below) y += 25;
      tableHead(r.section);
      below = true;
      continue;
    }
    if (r.holder) {
      text(r.holder, c.desc + 2 - (s.first ? 2 : 0), y - 1);
      y += 12;
      continue;
    }
    if (r.lead === "piece") text("null", 12, y);
    text(r.lead === "glued" ? `null ${r.date}` : r.date, r.lead === "glued" ? 12 : r.lead === "piece" ? c.date + 1 : c.date, y);
    const descX = r.lead && !s.first ? 107 : c.desc;
    text(r.desc, descX, y);
    if (r.place) text(r.place, descX + width(r.desc) + 14, y);
    if (r.foreign) text(r.foreign, c.foreign, y);
    if (r.points) text(r.points, (r.foreign ? 474 : 448) - width(r.points), y);
    text(`${fig(r.amount)}${r.cr ? " Cr" : ""}`, RIGHT - width(fig(r.amount)), y);
    y += 11;
  }

  // what follows the tables: summaries with dated and figured lines that are not the statement's
  y += 40;
  const r = s.rewards;
  if (r.partner) {
    // a partner's programme: what was earned goes to the partner, and the notes say which days it was earned over
    const [one, two] = r.partner.split(" ");
    small.line([[10, "*Note:"], [32, `The above table will have the summary of ${r.partner} Points earned for the previous statement cycle. The ${r.partner} Points earned will be settled in previous`]], y);
    small.text(`calendar month that can be redeemed through your ${r.partner} Member Number. For more details on redemption and earnings, please download the ${r.partner} App.`, 10, y + 9);
    small.text("*All contents of the statement will be deemed to be correct and accepted by you, unless you inform us of any discrepancies within 30 days from the date of this statement. The", 10, y + 18);
    small.text("available credit limit showed herein takes into account charges incurred but not failed.", 10, y + 27);
    text(`${r.partner} Summary`, 243, y + 42);
    text(`Points Transferred to ${one}`, 267, y + 53);
    line([[28, "Opening Balance"], [123, `${r.partner} Points Earned`], [433, "Adjusted"], [514, "Closing Balance"]], y + 58);
    text(two, 310, y + 63);
    line([60, 173, 315, 448, 544].map((x, i) => [x, r.figures[i]]), y + 80);
    small.text("Note:", 10, y + 97);
    small.text(`1. The '${r.partner} Points Summary' will have the ${r.partner} Points earned in the previous statement cycle.`, 10, y + 106);
    small.text(`2. The ${r.partner} Points has already been transferred to your ${r.partner} Account. To learn more about redemption of points for stay at participating properties,`, 10, y + 115);
    small.text("Moments experiences, flights and other services visit: https://www.example.com/loyalty/terms#redeem", 10, y + 124);
    small.text(`3.${r.partner} Points reflecting in your ${r.partner} Account may differ from points reflecting on credit card statement.`, 10, y + 133);
    small.text(`4. Minimum transaction amount to qualify for earning ${r.partner} Points is Rs. 100.`, 10, y + 142);
  } else {
    text("Reward Points Summary", 246, y);
    if (r.plain) {
      // the layout's first form: "Earned" on the line of the other headings
      line([[427, "Points expiring in 30"], [509, "Points expiring in 60"]], y + 12);
      line([[17, "Opening Balance"], [120, "Earned"], [197, "Disbursed"], [267, "Adjusted/Lapsed"], [351, "Closing Balance"]], y + 17);
      line([[428, "days or next month"], [538, "days"]], y + 22);
      line([49, 128, 215, 298, 377, 463, 545].map((x, i) => [x, r.figures[i]]), y + 39);
    } else {
      line([[106, "Feature + Bonus"], [427, "Points expiring in 30"], [510, "Points expiring in 60"]], y + 12);
      line([[17, "Opening Balance"], [207, "Disbursed"], [276, "Adjusted/Lapsed"], [355, "Closing Balance"]], y + 17);
      line([[95, "Reward Points Earned"], [428, "days or next month"], [539, "days"]], y + 22);
      // a loose digit the layout leaves before the figures
      line([[1, "3"], ...[42, 132, 224, 307, 378, 463, 546].map((x, i) => [x, r.figures[i]])], y + 39);
    }
    small.text("* Note : All contents of the Statement will be deemed to be correct and accepted by you, unless you inform us of any discrepancies within 30 days", 10, y + 52);
    small.text("* The available credit limit showed herein takes into account charges incurred but not billed", 10, y + 60);
  }
  pageHead();
  y = 62;
  if (s.bonus) {
    // the bonus points: a line a programme of the bank's, as it labels each
    text(s.bonus.title, 221, y);
    line([[44, "Sr No."], [113, "Programs"], [473, "Bonus Points"]], y + 16);
    y += 41;
    s.bonus.lines.forEach(([label, points], i) => {
      line([[56, String(i + 1)], [109, label], [519 - width(points), points]], y);
      y += 11;
    });
    if (s.bonus.total) line([[108, "Total"], [519 - width(s.bonus.total), s.bonus.total]], y + 4);
    y += 31;
  }
  if (s.cashback) {
    // the cashback given: a loose digit and the programme's name again above the title, a loose digit beside the headings
    text("2", 1, y);
    text(s.cashback.label, 1, y + 14);
    text("Cash back Summary", 252, y + 21);
    line([[2, "1"], [46, "Sr No."], [112, "Transaction"], [485, "Amount"]], y + 37);
    line([[56, "1"], [109, s.cashback.label], [519 - width(s.cashback.amount), s.cashback.amount]], y + 59);
    line([[110, "Total"], [519 - width(s.cashback.amount), s.cashback.amount]], y + 77);
    y += 104;
  }
  line([[3, "1"], [266, "GST Summary"]], y);
  line([[58, "IGST"], [168, "CGST"], [281, "SGST"], [392, "Reversal"], [506, "Total GST"]], y + 15);
  line([[58, "0.00"], [168, "40.50"], [281, "40.50"], [392, "0.00"], [506, "81.00"]], y + 30);
  text("*GST levied on statement date is always billed in the subsequent statement.", 12, y + 66);
  text("Merchant EMI Loan Summary", 240, y + 88);
  line([[12, "Loan Number"], [100, "Loan Booked Date"], [190, "Loan Amount"], [260, "Loan Tenure"], [330, "Rate of Interest"], [410, "Balance Principal"], [500, "Balance Interest"]], y + 103);
  line([[12, "000012345678"], [100, "10/02/2024"], [190, "20,000.00"], [260, "6"], [330, "1.25"], [410, "13,500.00"], [500, "400.00"]], y + 118);
  line([[12, "09/01/2024"], [100, "000012345679"], [190, "9,000.00"], [260, "6"], [330, "1.5"], [410, "3,000.00"], [500, "60.00"]], y + 129);
  text("# Pre-closure charges as applicable", 12, y + 143);
  text("Offers on your Credit Card", 240, y + 178);
  line([[22, "•"], [30, "A sample offer on bookings. Valid till 18/09/2022."]], y + 198);
  text("Important Information", 250, y + 238);
  line([[22, "•"], [30, "If the minimum amount due is paid by 26/09/2022, interest of 3.60 per cent a month applies to the rest: 100.00 becomes 103.60"]], y + 253);
  text(`Page ${pageNo} of ${s.pages}`, 278, 895);
  doc.end();
  return closing;
}

// ---------------------------------------------------------------------------
// The newer layout. A row: { date, desc | wrap: [above, below], emi?, foreign?, points?, amount, cr? }; { holder }; { section };
// { page }; { foot } the lines that end a table.

function newer(file, s) {
  const doc = new PDFDocument({ size: [595, 842], margin: 0, autoFirstPage: false, info: { Title: "Credit Card Statement" } });
  doc.pipe(createWriteStream(join(outDir, file)));
  const { text, width, line } = pen(doc, 7);
  const small = pen(doc, 6);
  const RIGHT = 562;
  // the rupee sign is a glyph of its own font, read as "C"; the purchase indicator a dot, read as "l"
  const sign = (x, y) => text("C", x, y, "Helvetica-Bold");
  const money = (x, str, y) => {
    sign(x - 4, y);
    text(str, x, y);
  };
  let pageNo = 0;
  let y = 0;
  let c = { date: 170, desc: 251, points: 463, foreign: 400 };
  const pageHead = () => {
    if (pageNo > 0) text(`Page ${pageNo} of ${s.pages}`, 27, pageNo === 1 ? 835 : 824);
    doc.addPage();
    pageNo += 1;
    if (pageNo === 1) {
      // a title with a registered mark is printed in pieces, the mark a glyph of its own
      if (s.titlePieces) s.titlePieces.forEach(([x, str, font]) => text(str, x, 63, font));
      else text(`${s.title} Credit Card Statement`, 27, 63);
      line([[27, "HSN Code: 997113"], [102, GSTIN.replace(" :", ":")]], 75);
    } else {
      text("HSN Code: 997113", 509, 30);
      line([[30, `${s.title} Credit Card Statement`], [402, GSTIN.replace(" :", ":")]], 36);
      c = { date: 26, desc: 136, points: 428, foreign: 338 };
      y = 256;
    }
  };
  const tableHead = (name) => {
    text(`${name} Transactions`, c.date, y);
    if (s.ownPoints) text(s.ownPoints[0], c.points + 2, y + 11);
    line([[c.date, "DATE & TIME"], [c.desc, "TRANSACTION DESCRIPTION"], ...(s.ownPoints ? [] : [[c.points, "REWARDS"]]), [528, "AMOUNT"], [566, "PI"]], y + 15);
    if (s.ownPoints) text(s.ownPoints[1], c.points - 6, y + 19);
    y += 30;
  };

  pageHead();
  line([[27, s.holder], [198, "Credit Card No."], [318, s.number]], 98);
  line([[27, "1 SAMPLE STREET"], [198, "Alternate Account Number"], [310, "0001000000000000"]], 113);
  text("SAMPLE CITY 000000 XX", 27, 124);
  line([[198, "Statement Date"], [339, s.date]], 127);
  text("Email : SAMPLE@EXAMPLE.COM", 27, 137);
  line([[198, "Billing Period"], [300, s.period]], 142);
  line([[26, "To update your personal details, please write a letter to"], [190, ": The Manager, Sample Cards Division, Sample City - 000000"]], 176);
  const closing = s.previous + (s.debits + s.finance - s.credits) / 100;
  // a credit balance is printed as it stands, an amount to pay to the rupee
  const total = closing < 0 ? closing : Math.round(closing);
  line([[156, "PAYMENTS/CREDITS"], [258, "PURCHASES/DEBIT"]], 222);
  line([[40, "PREVIOUS STATEMENT DUES"], [354, "FINANCE CHARGES"], [446, "TOTAL AMOUNT DUE"]], 227);
  line([[171, "RECEIVED"], [254, "(Current Billing Cycle)"]], 231);
  text("_", 133, 246);
  money(64, fig(s.previous), 250);
  money(168, fig(s.credits / 100), 250);
  text("+", 233, 250);
  money(272, fig((s.printedDebits ?? s.debits) / 100), 250);
  text("+", 334, 250);
  money(376, fig(s.finance / 100), 250);
  text("=", 424, 250);
  money(453, fig(total), 250);
  text("TOTAL CREDIT LIMIT", 65, 274);
  line([[183, "AVAILABLE CREDIT LIMIT"], [318, "AVAILABLE CASH LIMIT"], [446, "MINIMUM DUE"], [512, "DUE DATE"]], 278);
  text("(Including Cash)", 71, 282);
  money(450, fig(Math.max(Math.round(total / 20), 0)), 298);
  text(total > 0 ? s.due : "Nil", 512, 298);
  money(82, "4,00,000", 302);
  money(207, "3,75,897", 302);
  money(339, "1,60,000", 302);
  line([[24, "Past Dues"], [103, "OVER LIMIT"], [183, "3 MONTHS +"], [263, "2 MONTHS"], [343, "1 MONTH"], [423, "CURRENT DUES"], [505, "MINIMUM DUES"]], 341);
  text("(if any)", 24, 350);
  [106, 186, 267, 347, 427, 508].forEach((x) => money(x, "0.00", 350));
  text("IMPORTANT INFORMATION", 175, 391);
  line([[175, "1."], [185, "THE BANK WILL REPORT A MISSED MINIMUM PAYMENT 3 DAYS FROM THE DUE DATE"]], 410);
  const b = s.balance;
  if (b?.partner) {
    // a partner's programme: what is left is printed alone, under the other figures
    const two = b.partner;
    small.line([[198, `${two} Points`], [300, "Opening Balance"], [370, `${two} Points`], [437, "Point Transferred to"], [513, "Adjusted"]], 464);
    small.line([[370, "Earned"], [437, two]], 471);
    line([300, 370, 437, 513].map((x, i) => [x, b.figures[i + 1]]), 480);
    doc.font("Helvetica-Bold").fontSize(9).text(b.figures[0], 198, 491, { lineBreak: false });
  } else if (b) {
    // the bank's own: what is left under the programme's name, on the line of the other figures
    line([[198, "Reward Points"], [300, "Opening Balance"], [369, "Feature + Bonus Reward"], [442, "Disbursed"], [516, "Adjusted/Lapsed"]], 481);
    text("Points Earned", 369, 488);
    line([198, 300, 369, 442, 516].map((x, i) => [x, b.figures[i]]), 497);
    small.line([[300, "POINTS EXPIRING"], [369, "IN 30 DAYS"], [442, "IN 60 DAYS"]], 515);
    line([[408, b.expiring[0]], [481, b.expiring[1]]], 515);
    text("REDEEM REWARDS", 202, 519);
  }
  small.text("* All contents of the statement will be deemed to be correct and accepted by you, unless you inform us of any discrepancies within 30 days from the date of this statement.", 160, b?.partner ? 521 : 538);
  small.text("* The available credit limit showed herein takes into account charges incurred but not billed.", 160, b?.partner ? 528 : 546);
  line([[170, "Your Card Control Setting"], [255, `As on : ${s.date}`]], 563);
  line([[169, "Domestic Transaction"], [321, "International Transaction"]], 577);
  line([[179, "ENABLED"], [229, "ENABLED"], [328, "ENABLED"], [428, "DISABLED"]], 609);
  y = 699;
  let below = false;

  for (const r of s.rows) {
    if (r.page) {
      pageHead();
      below = false;
      continue;
    }
    if (r.section) {
      if (below) y += 33;
      tableHead(r.section);
      below = true;
      continue;
    }
    if (r.holder) {
      text(r.holder, c.desc, y - 1);
      y += r.gap ?? 11;
      continue;
    }
    if (r.foot) {
      y += 15;
      text("*Transaction time captured in IST Zone.", 20, y);
      continue;
    }
    if (r.wrap) {
      // the description starts above its row and ends under it
      text(r.wrap[0], c.desc, y);
      y += 4.5;
      if (r.wrap[1]) text(r.wrap[1], c.desc, y + 4);
    }
    text(r.date, c.date, y);
    if (r.emi) text("EMI", c.desc - 20, y);
    if (r.desc) text(r.desc, c.desc, y);
    if (r.foreign) text(r.foreign, c.foreign, y);
    if (r.points) text(r.points, c.points + 9, y);
    const x = RIGHT - width(fig(r.amount));
    if (r.cr) text("+", x - 12, y);
    money(x, fig(r.amount), y);
    text("l", 566, y, "Helvetica-Bold");
    y += r.wrap ? 11 : 14;
  }

  // the notes of a partner's programme: which days the points in its summary were earned over
  const notes = (x, top) => {
    const p = s.partner;
    const lines =
      s.note === "month"
        ? [
            [x, `1. The '${p} Points Summary' will have the ${p} Points earned in the previous calendar month. For Eg. In November month's statement, the`],
            [x, "Reward points will be for transactions made from 1st October"],
            [x + 6, "to 31st October."],
            [x, `2. The ${p} Points will be transferred to your ${p} Account. To learn more about redemption of points for stay at participating properties,`],
          ]
        : [
            [x, `1. The '${p} Points Summary' will have the ${p} Points earned in the previous statement cycle.`],
            [x, `2. The ${p} Points has already been transferred to your ${p} Account. To learn more about redemption of points for stay at participating properties,`],
          ];
    lines.push([x, "Moments experiences, flights and other services visit:"], [x + 7, "https://www.example.com/loyalty/terms#redeem"]);
    lines.push([x, `3. ${p} Points reflecting in your ${p} Account may differ from points reflecting on credit card statement.`], [x, `4. Minimum transcation amount to qualify for earning ${p} Points is Rs.100.`]);
    small.text("Note:", x, top);
    lines.forEach(([at, str], i) => small.text(str, at, top + 8 + i * 7.3));
    return top + 8 + lines.length * 7.3;
  };
  if (s.rows.length > 0) {
    // under the tables: the purchases that can be converted, the points and instalment summaries
    y += 25;
    line([[196, "TRANSACTIONS"], [349, "TOTAL AMOUNT"]], y);
    line([[54, "Eligible for"], [107, "EMI"], [494, "CONVERT TO EMI"]], y + 6);
    text("3", 226, y + 12);
    money(365, "19,030.00", y + 12);
    y += 43;
    if (s.bonus) {
      // the bonus points: a line a programme of the bank's, as it labels each, each figure with "pts"
      text(s.bonus.title, 26, y);
      line([[26, "SR NO."], [78, "PROGRAMS"], [524, "BONUS POINTS"]], y + 15);
      y += 29;
      s.bonus.lines.forEach(([label, points], i) => {
        line([[26, String(i + 1)], [78, label], [568 - width(`${points} pts`), `${points} pts`]], y);
        y += 14.3;
      });
      line([[78, "Total"], [568 - width(`${s.bonus.total} pts`), `${s.bonus.total} pts`]], y);
      y += 13;
      if (s.partner) y = notes(18, y);
      y += 12;
    }
    text("Smart EMI Loan Summary", 26, y);
    line([[26, "LOAN NUMBER"], [97, "BOOKED DATE"], [162, "AMOUNT"], [232, "LOAN TENURE"], [302, "INTEREST%"], [358, "OUTSTANDING"], [442, "PAYABLE"], [527, "BALANCE TENURE"]], y + 16);
    line([[26, "000012345678"], [97, "12/08/2025"], [232, "6 Months"], [302, "1.25 %"], [527, "1 Month"]], y + 33);
    money(165, "18,000.00", y + 33);
    money(361, "3,100.00", y + 33);
    line([[26, "13/09/2025"], [97, "000012345679"], [232, "3 Months"], [302, "1.25 %"], [527, "2 Months"]], y + 47);
    money(165, "9,000.00", y + 47);
    money(361, "6,000.00", y + 47);
    text("*Pre-closure charges as applicable.", 21, y + 61);
    text("GST Summary", 26, y + 80);
    line([[26, "IGST"], [135, "CGST"], [247, "SGST"], [359, "REVERSAL"], [472, "TOTAL GST"]], y + 95);
    [[29, "0"], [138, "16.20"], [251, "16.20"], [363, "0"], [475, "32.40"]].forEach(([x, str]) => money(x, str, y + 109));
  } else if (s.partner && s.note) {
    // no table and no points: the notes alone, where the table would have ended
    notes(162, 666);
  }
  pageHead();
  text("Important Information", 23, 373);
  line([[21, "l"], [33, "Making only the minimum payment every month would result in the repayment stretching over months/years"]], 387);
  line([[21, "l"], [33, "10/01/2026 is the day this statement was made; 100.00 unpaid for a month becomes 103.60"]], 399);
  text(`Page ${pageNo} of ${s.pages}`, 27, 824);
  doc.end();
  return closing;
}

// ---------------------------------------------------------------------------

const REF = (n) => `(Ref# 0999999998${String(n).padStart(10, "0")})`;

const OLDER = [
  { section: "Domestic" },
  { holder: "A B SAMPLE" },
  // charged on the day the statement before was made, billed in this one
  { date: "06/08/2022", desc: `SGST-VPS2221812345678-RATE 9.0 -27 ${REF(1)}`, amount: 13.5 },
  { date: "06/08/2022", desc: `CGST-VPS2221812345678-RATE 9.0 -27 ${REF(1)}`, amount: 13.5 },
  { date: "06/08/2022 20:14:09", desc: "THE SAMPLE KITCHEN", place: "PUNE", points: "44", amount: 1640 },
  { date: "09/08/2022 19:02:41", desc: "PAY*Blue Grocer MUMBAI", points: "96", amount: 3725.5 },
  { date: "14/08/2022 11:47:30", desc: "1234 SAMPLE MAIN ROAD", place: "PUNE", amount: 3000 },
  { date: "15/08/2022", desc: `CASH ADVANCE FEE ${REF(2)}`, amount: 300 },
  { date: "15/08/2022", desc: `CGST-VPS2222712345678-RATE 9.0 -27 ${REF(2)}`, amount: 27 },
  { date: "15/08/2022", desc: `SGST-VPS2222712345678-RATE 9.0 -27 ${REF(2)}`, amount: 27 },
  // a merchant, whatever its name says
  { date: "20/08/2022 09:18:55", desc: "GREEN CLUB FEES COUNTER", place: "NAGPUR", points: "8", amount: 320 },
  { date: "22/08/2022", desc: "PETRO SURCHARGE WAIVER", amount: 9, cr: true },
  { date: "24/08/2022 10:42:17", desc: `IMPS PMT 000000000000 0000 ${REF(3)}`, amount: 8412, cr: true },
  { date: "27/08/2022 08:05:00", desc: "Blue Stays India", place: "Jaipur", points: "- 32", amount: 1250, cr: true },
  { date: "06/09/2022", desc: `FINANCE CHARGES ${REF(4)}`, amount: 41.3 },
  { date: "06/09/2022", desc: `MER EMI ,INT NBR:02,000012345678 ${REF(5)}`, amount: 187.45 },
  { date: "06/09/2022", desc: "M-SAMPLE PAYMENTS", place: `,P:02,0000123 ${REF(6)}`, amount: 3410.25 },
  { page: true },
  { section: "Domestic" },
  { holder: "A B SAMPLE" },
  { date: "06/09/2022", desc: `MER EMI ,PROCNG FEE,000012345678 ${REF(7)}`, amount: 149 },
  { date: "28/08/2022 17:33:26", desc: "RED CINEMA", place: "PUNE", points: "12", amount: 480 },
  // the cashback the statement's own summary of it prints again
  { date: "06/09/2022", desc: `5% Cashback Sample Business Spends ${REF(9)}`, amount: 50, cr: true },
  { section: "International" },
  { holder: "A B SAMPLE" },
  { lead: "glued", date: "02/09/2022 13:26:48", desc: "SKYFLARE", place: "SAN FRANCISCO", foreign: "USD 18.00", points: "40", amount: 1512.9 },
  { date: "04/09/2022", desc: "RECORD SHOP PL BERLIN", foreign: "EUR 15.00", points: "- 20", amount: 830, cr: true },
  { date: "06/09/2022", desc: `CONSOLIDATED FCY MARKUP FEE (Ref# MT222490000000008)`, amount: 52.95 },
];

const OLDER_FIRST = [
  { section: "Domestic" },
  { holder: "A B SAMPLE" },
  { date: "19/03/2019", desc: "Blue Sports Store NAGPUR", amount: 1875 },
  { date: "20/03/2019", desc: `CGST-VPS1907912345678-RATE 9.0 -27 (Ref# MT190790000000001)`, amount: 2.25 },
  { date: "20/03/2019", desc: "THE SAMPLE CORNER", place: "PUNE", amount: 640 },
  { date: "20/03/2019", desc: `SGST-VPS1907912345678-RATE 9.0 -27 (Ref# MT190790000000001)`, amount: 2.25 },
  { date: "02/04/2019", desc: `CONSOLIDATED FCY MARKUP FEE (Ref# MT190920000000002)`, amount: 25 },
  { page: true },
  { section: "International" },
  { holder: "A B SAMPLE" },
  { lead: "piece", date: "18/03/2019", desc: "SKYFLARE", place: "415-0000000", foreign: "USD 9.50", amount: 714.3 },
];

const NEWER = [
  { section: "Domestic" },
  { holder: "A B SAMPLE" },
  { date: "10/12/2025| 00:00", wrap: ["CGST-VPS2534412345678-RATE 9.0 -27 (Ref#", "ST253450000000001)"], amount: 16.20 },
  { date: "10/12/2025| 00:00", wrap: ["SGST-VPS2534412345678-RATE 9.0 -27 (Ref#", "ST253450000000001)"], amount: 16.20 },
  { date: "14/12/2025| 09:20", desc: "BLUE GROCERMUMBAI", points: "+ 20", amount: 745.8 },
  { date: "14/12/2025| 15:06", desc: "GREEN DAIRYPUNE", amount: 1320.45 },
  { date: "14/12/2025| 01:12", emi: true, desc: "PAY*Sample Fitness CoMumbai", amount: 5890 },
  { page: true },
  { section: "Domestic" },
  { date: "15/12/2025| 20:51", desc: "RED CAFEPUNE", points: "+ 48", amount: 1836 },
  { date: "27/12/2025| 10:27", wrap: ["CREDIT CARD PAYMENTNet Banking (Ref#", "ST253610000000002)"], amount: 41208, cr: true },
  { date: "30/12/2025| 09:00", desc: "PETRO SURCHARGE WAIVER", amount: 9, cr: true },
  { date: "02/01/2026| 13:40", desc: "BLUE STAYSJAIPUR", points: "- 32", amount: 1250, cr: true },
  { date: "06/01/2026| 19:18", emi: true, desc: "SAMPLE HANDLOOMSNAGPUR", points: "+ 208", amount: 8340 },
  { date: "10/01/2026| 00:00", desc: "RENEWAL MEMBERSHIP FEE (Ref# 000000000000003)", amount: 1500 },
  { holder: "SAMPLE OFFICE", gap: 15 },
  { date: "16/12/2025| 16:22", emi: true, desc: "M S SAMPLE CLINICPUNE", points: "+ 120", amount: 4800 },
  { section: "International" },
  { holder: "A B SAMPLE", gap: 14 },
  { date: "22/12/2025 | 08:31", desc: "SKYFLARE.COMDUBLIN", foreign: "USD 10.00", points: "+ 20", amount: 872.5 },
  { date: "10/01/2026 | 00:00", wrap: ["CONSOLIDATED FCY MARKUP FEE (Ref#", "MT260100000000004)"], amount: 30.54 },
  { foot: true },
];

const NEWER_CREDIT = [
  { section: "Domestic" },
  { holder: "A B SAMPLE" },
  { date: "18/10/2025| 22:15", wrap: ["BPPY CC PAYMENT DP015291000000AbCdE (Ref#", "ST252910000000005)"], amount: 6205, cr: true },
  // the summaries are on the page after
  { page: true },
];

const NEWER_MILES = [
  { section: "Domestic" },
  { holder: "A B SAMPLE" },
  { date: "20/12/2025| 13:05", emi: true, desc: "BLUE STAYSJAIPUR", amount: 6400 },
  { date: "02/01/2026| 09:44", desc: "GREEN DAIRYPUNE", amount: 380.5 },
  { date: "05/01/2026| 21:30", wrap: ["CREDIT CARD PAYMENTNet Banking (Ref#", "ST260050000000006)"], amount: 2000, cr: true },
  { page: true },
];

const OLDER_STAYS = [
  { section: "Domestic" },
  { holder: "A B SAMPLE" },
  { date: "25/03/2025 12:10:05", desc: "BLUE GROCER", place: "MUMBAI", amount: 2450 },
  { date: "02/04/2025 18:42:11", desc: "RED CAFE", place: "PUNE", amount: 860 },
  { date: "10/04/2025", desc: `NETBANKING TRANSFER ${REF(11)}`, amount: 5000, cr: true },
  { date: "12/04/2025", desc: `FIRST YEAR MEMBERSHIP FEE ${REF(12)}`, amount: 2500 },
  { date: "12/04/2025", desc: `CGST-VPS2510212345678-RATE 9.0 -27 ${REF(12)}`, amount: 225 },
  { date: "12/04/2025", desc: `SGST-VPS2510212345678-RATE 9.0 -27 ${REF(12)}`, amount: 225 },
];

const olderBase = { product: "Sample Gold MasterCard", holder: "A B SAMPLE", number: "4000 12XX XXXX 3401", date: "06/09/2022", due: "26/09/2022", pages: 3, previous: 8412.35 };
// 1,200 + 299 − 100 − 72 = 1,327: the 299 earned are the 200 beside the purchases and the bonus lines above nought (58 + 1 +
// 40); the 72 adjusted are the 52 beside the refunds and the reversal of 20; the total under the bonus lines is their sum, 79
const a = older("hdfc_older_like.pdf", {
  ...olderBase,
  ...sums(OLDER),
  rows: OLDER,
  rewards: { figures: ["1,200", "299", "100", "72", "1,327", "15", "0"] },
  bonus: { title: "Rewards Program Points Summary", lines: [["Rev Sample Points_on_Grocery", "-20"], ["Sample Points_on_Grocery", "58"], ["SAMPLE LOUNGE ELIGIBLE", "1"], ["2X RP Sample_Air _Hotels", "40"]], total: "79.00" },
  cashback: { label: "5% Cashback Sample Business Spends", amount: "50.00" },
});
const b = older("hdfc_older_first_like.pdf", { first: true, product: "Sample Gold Start MasterCard", holder: "A B SAMPLE", number: "4000 12XX XXXX 3400", date: "02/04/2019", due: "22/04/2019", pages: 3, previous: 0, ...sums(OLDER_FIRST), rows: OLDER_FIRST, rewards: { plain: true, figures: ["0", "84", "0", "0", "84", "0", "0"] } });
// a co-branded card in the older layout: every point earned has gone to the partner, so nothing is left
const stays = older("hdfc_older_stays_like.pdf", {
  product: "Sample Stays Hdfc Bank",
  holder: "A B SAMPLE",
  number: "4000 1234 XXXX 3404",
  date: "18/04/2025",
  due: "08/05/2025",
  pages: 2,
  previous: 5000,
  ...sums(OLDER_STAYS),
  rows: OLDER_STAYS,
  pointsHead: [[428, "Sample"], [412, "Stays Points*"]],
  rewards: { partner: "Sample Stays", figures: ["0", "1,480", "1,480", "0", "0"] },
  bonus: { title: "Sample Stays Points Summary", lines: [["2_Sample_Stays_Grocery_Core", "71"], ["Retail Spends Greater 15K", "1"], ["4_Sample_Stays_All_spends", "1408"]], total: "1480" },
});

const newerBase = { title: "Sample Gold", holder: "A B SAMPLE", number: "400012XXXXXX3402", date: "10 Jan, 2026", period: "11 Dec, 2025 - 10 Jan, 2026", due: "30 Jan, 2026", pages: 3, previous: 41208.4 };
// 2,160 + 650 − 400 − 32 = 2,378: the 650 earned are the 416 beside the purchases and the 234 of bonus points
const ownPoints = { balance: { figures: ["2,378", "2,160", "650", "400", "32"], expiring: ["120", "0"] }, bonus: { title: "Rewards Program Points Summary", lines: [["FCYConversion", "1"], ["Sample Points_on_Grocery", "133"], ["Sample Points_on_Utility", "100"]], total: "234" } };
const c = newer("hdfc_newer_like.pdf", { ...newerBase, ...ownPoints, ...sums(NEWER), rows: NEWER });
// a co-branded card: the partner's name with its registered mark, then the bank's
const MARKED = [[25, "Sample Miles"], [108, "®", "Helvetica-Bold"], [117, "HDFC Bank Credit Card Statement"]];
const coBrand = { title: "Sample Miles® HDFC Bank", partner: "Sample Miles", ownPoints: ["Sample", "Miles Points"], holder: "A B SAMPLE", number: "000012XXXXXX3403", pages: 2 };
// 0 + 4,260 − 1,520 − 740 = 2,000 left, printed alone under the other figures; the points are the cycle before's
const d = newer("hdfc_newer_credit_like.pdf", {
  ...coBrand,
  pages: 3,
  titlePieces: MARKED,
  date: "12 Nov, 2025",
  period: "13 Oct, 2025 - 12 Nov, 2025",
  due: "01 Dec, 2025",
  previous: 6204.82,
  ...sums(NEWER_CREDIT),
  rows: NEWER_CREDIT,
  balance: { partner: "Sample Miles", figures: ["2,000", "0", "4,260", "1,520", "740"] },
  bonus: { title: "Sample Miles Points Summary", lines: [["2_Sample_Miles_All_spends", "1258"], ["Sample Miles campaign 3L", "3000"], ["Retail Spends Greater15K", "1"], ["Sample_Fresh_2L_Milestone", "1"]], total: "4260" },
  note: "cycle",
});
// the month after: nothing bought or paid, the credit balance carried; of the points, only the notes
const e = newer("hdfc_newer_empty_like.pdf", { ...coBrand, date: "12 Dec, 2025", period: "13 Nov, 2025 - 12 Dec, 2025", due: "31 Dec, 2025", previous: d, credits: 0, debits: 0, finance: 0, rows: [], note: "month" });
// a month later still: no balance of points is printed any more, the bonus points are the calendar month before's
const miles = newer("hdfc_newer_miles_like.pdf", {
  ...coBrand,
  pages: 3,
  date: "12 Jan, 2026",
  period: "13 Dec, 2025 - 12 Jan, 2026",
  due: "31 Jan, 2026",
  previous: e,
  ...sums(NEWER_MILES),
  rows: NEWER_MILES,
  bonus: { title: "Sample Miles Points Summary", lines: [["2_Sample_Miles_All_spends", "168"], ["4_Sample Miles Core_Tra_Ent_Din", "45"]], total: "213" },
  note: "month",
});
// the summary says 1,000.00 more was bought than the lines show
const n = sums(NEWER);
newer("hdfc_misread_like.pdf", { ...newerBase, ...ownPoints, ...n, debits: n.debits + 100000, rows: NEWER });
console.log(`wrote 8 statements to ${outDir}: closing ${[a, b, stays, c, d, e, miles].map((v) => v.toFixed(2)).join(", ")}`);
