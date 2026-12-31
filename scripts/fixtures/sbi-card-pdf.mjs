// Generates fixtures/cards/sbi_card_like.pdf, sbi_card_credit_like.pdf, sbi_card_empty_like.pdf and
// sbi_card_misread_like.pdf: SBI Card monthly statements in the issuer's layout. The first page's head ("Credit Card Number"
// over a number masked to its last two digits, "Statement Date" over the date), the "ACCOUNT SUMMARY" (previous balance,
// credits, debits, fees/taxes/interest, total outstanding printed to the whole rupee, a credit balance ending in "CR"), then
// the lines under "Date | Transaction Details | Amount": the account's own lines first, a cardholder's after "TRANSACTIONS FOR
// <name>", each ending in C or D, a tax line with no date under a fee. The three good statements are three months of one card
// and follow on from one another:
//   - credit_like: the first, the older heading ("for Statement dated …"), one payment that leaves the card 0.64 in credit;
//   - empty_like: the second, no lines at all, the credit balance carried;
//   - like: the third, the newer heading ("for Statement Period: … to …"), lines over two pages: lines dated on the day before the
//     period, a payment, a waiver, a fee with its tax, a refund, a purchase abroad, a second cardholder.
// The fourth prints debits its lines do not reach. Each statement also prints what the card gave: a line of points under
// "SHOP & SMILE SUMMARY" (its third heading "Redeemed/Expired" over "/Forfeited" in the first two months, over "/Reversed" in
// the third; each figure centred under its heading, five digits with no comma) and the "SAVINGS AND BENEFITS SECTION" on the
// page after the lines (cash back, petrol surcharge waiver, reward points: for this statement, this year, since the card was
// issued). The points follow on from month to month. All data is synthetic: no real names, numbers or merchants.
//
//   node scripts/fixtures/sbi-card-pdf.mjs

import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "cards");
mkdirSync(outDir, { recursive: true });

// amounts are kept in paise, so the sums are exact
const fig = (paise) => (Math.abs(paise) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const owed = (paise) => (paise < 0 ? `${fig(paise)} CR` : fig(paise));
const rupee = (paise) => (paise < 0 ? -Math.round(-paise / 100) : Math.round(paise / 100)) * 100;
const FONT = 7;
const AMOUNT_RIGHT = 410;

// A line: [date | null, pieces of its details, paise, "C" | "D"]. A string is a heading; ["PAGE"] starts a new page.
function build(file, s) {
  const doc = new PDFDocument({ size: [595, 1010], margin: 0, autoFirstPage: false, info: { Title: "Statement" } });
  doc.pipe(createWriteStream(join(outDir, file)));
  const text = (str, x, y) => doc.font("Helvetica").fontSize(FONT).text(str, x, y, { lineBreak: false });
  const right = (str, edge, y) => text(str, edge - doc.font("Helvetica").fontSize(FONT).widthOfString(str), y);
  const put = (y, ...pieces) => pieces.forEach(([str, x]) => text(str, x, y));
  const tableHead = (y) => put(y, ["Date", 35], ["Transaction Details", 178], ["Amount", 371], ["( ` )", 403]);
  const legend = () => {
    put(863, ["Transactions highlighted in grey color, if any, do not form part of Purchases & Other Debits; #Transactions fully/partially converted to Flexipay/Encash/Merchant EMI.", 21]);
    put(870, ["C=Credit; D=Debit; EN=Encash; FP=Flexipay; EMD=Easy Money Draft; BT=Balance Transfer; M=Monthly Installments; TAD=Total Amount Due; T=Temporary Credit.", 20]);
  };

  const closing = s.previous - s.credits + s.purchases + s.charges;
  const total = owed(rupee(closing)).replace(/^0\.00$/, "0.00 CR");
  doc.addPage();
  put(47, ["GSTIN of SBI Card : 00AAAAA0000A1Z0", 19], ["Stmt/Debit Note/Credit Note/Tax Invoice", 207], ["(ORIGINAL FOR RECIPIENT)", 391]);
  put(61, [s.holder, 47], ["Credit Card Number", 323]);
  put(83, [s.number, 317]);
  put(104, ["*Total Amount Due", 322], ["( ` )", 396]);
  put(122, [total, 336]);
  put(135, ["PLACE OF SUPPLY", 49], [":", 111], ["SMP/00/SAMPLE STATE", 117]);
  put(146, ["**Minimum Amount Due", 314], ["( ` )", 407]);
  put(153, ["STMT No.", 49], [":", 111], ["S000000001", 117]);
  put(163, [fig(Math.max(rupee(closing), 0)), 340]);
  put(189, ["Credit Limit", 43], ["( ` )", 87], ["(including cash)", 104], ["Cash Limit", 173], ["( ` )", 214], ["(as part of credit limit)", 226], ["Statement Date", 331]);
  put(206, ["50,000.00", 66], ["15,000.00", 197], [s.date, 334]);
  put(233, ["Available Credit Limit", 44], ["( ` )", 125], ["Available Cash Limit", 186], ["( ` )", 262], ["Payment Due Date", 328]);
  put(248, ["41,870.00", 66], ["15,000.00", 197], [s.due, 331]);
  put(278, ["ACCOUNT SUMMARY", 184]);
  put(301, ["Additions", 250]);
  put(305, ["Payments,", 124]);
  put(311, ["Previous Balance", 30], ["Reversals & other", 112], ["Total Outstanding", 357]);
  put(314, ["Purchases & Other", 191], ["Fee, Taxes &", 279]);
  put(321, ["( ` )", 51], ["Credits", 130], ["( ` )", 156], ["Debits", 212], ["Interest Charges", 274], ["( ` )", 328], ["( ` )", 380]);
  put(324, ["( ` )", 236]);
  put(341, [owed(s.previous), 38], [fig(s.credits), 120], [fig(s.purchases + (s.printedExtra ?? 0)), 204], [fig(s.charges), 281], [s.printedExtra ? owed(rupee(closing + s.printedExtra)) : total, 370]);
  // each figure centred under its heading: where it starts moves with its width
  const centred = (str, middle, y) => text(str, middle - doc.font("Helvetica").fontSize(FONT).widthOfString(str) / 2, y);
  const [before, earned, redeemed] = s.points;
  put(372, ["SHOP & SMILE SUMMARY", 175]);
  put(393, ["Redeemed/Expired", 160]);
  put(398, ["Previous Balance", 28], ["Earned", 108], [s.redeemedHeading, 172], ["Closing Balance", 230], ["Points Expiry Details", 326]);
  [before, earned, redeemed, before + earned - redeemed].forEach((n, i) => centred(String(n), [47, 114, 181, 248][i], 413));
  put(413, ["NONE", 342]);
  tableHead(439);
  put(448, [s.heading, 157]);
  let y = 468;
  for (const row of s.lines) {
    if (typeof row === "string") {
      text(row, 71, y);
    } else if (row[0] === "PAGE") {
      legend();
      doc.addPage();
      tableHead(47);
      y = 76 - 11.7;
    } else {
      const [date, pieces, paise, mark] = row;
      if (date) text(date, 26, y);
      let x = 71;
      for (const piece of pieces) {
        text(piece, x, y);
        x += doc.widthOfString(piece) + 9;
      }
      right(fig(paise), AMOUNT_RIGHT, y);
      text(mark, 415, y);
    }
    y += 11.7;
  }
  legend();
  put(883, ["Important Messages", 266]);
  put(890, [">Please note that the details related to your card will appear in Credit Bureau records against a Unique ID ending with the last 3 digits of your card number.", 27]);
  // the pages after the lines: tables of figures and sentences with dates in them, none of them lines
  doc.addPage();
  put(71, ["SAVINGS AND BENEFITS SECTION", 235]);
  put(93, ["For this statement", 220], ["For this year", 354], ["From the card issue date", 456]);
  // [for this statement, for this year, from the card issue date], each centred under its heading
  const across = (y, values, show) => values.forEach((n, i) => centred(show(n), [257, 376, 506][i], y));
  put(106, ["Cash Back", 37], ["( ` )#", 75]);
  across(106, s.cashBack, fig);
  put(117, ["Petrol Surcharge Waiver", 38], ["( ` )#", 128]);
  across(117, s.waiver, fig);
  put(129, ["Reward Points", 38]);
  across(129, [earned, ...s.pointsSince], String);
  put(141, ["# with effect from transactions dated 17-Nov-2011.", 43]);
  put(532, ["DSTMT XXXX Statement Period in MMYY", 402]);
  doc.addPage();
  put(13, ["Schedule of Charges", 239]);
  put(38, ["Credit Card Name", 57], ["Fee (Rs.)", 224], ["Renewal Fee (Rs.)", 377]);
  put(71, ["SAMPLE Card ELITE", 18], ["4,999", 234], ["4,999 (Waived off on annual spends of 10 Lakh or more in the preceding year)", 287]);
  put(95, ["SAMPLE Card PRIME", 18], ["2,999", 234], ["2,999", 287]);
  put(130, ["•Statement Date is 2nd of every Month and Payment Due Date is 22nd of every month.", 18]);
  put(145, ["•The interest free period is from the 3rd of every month to 22nd of the next month provided the previous", 18]);
  put(160, ["01 Jan 24 onwards the fee on a cash advance is 2.5% of the amount, subject to a minimum of 500.00 D", 18]);
  doc.end();
}

const sum = (lines, pick) => lines.filter((r) => Array.isArray(r) && r[0] !== "PAGE" && pick(r)).reduce((a, r) => a + r[2], 0);
const totals = (lines, isCharge) => ({ credits: sum(lines, (r) => r[3] === "C"), purchases: sum(lines, (r) => r[3] === "D" && !isCharge(r)), charges: sum(lines, (r) => r[3] === "D" && isCharge(r)) });

const HOLDER = "A B SAMPLE";
const NUMBER = "XXXX XXXX XXXX XX42";

// the first month: a payment a little over what was owed
const CREDIT = [["16 Jun 23", ["PAYMENT RECEIVED 000AB012345CDEFGH"], 281800, "C"]];
const one = { previous: 281736, ...totals(CREDIT, () => false) };
// what the card gave: `points` is [previous balance, earned, redeemed], `pointsSince` the points earned [this year, since the
// card was issued], `cashBack` and `waiver` paise [for this statement, this year, since the card was issued]
const GAVE_ONE = { redeemedHeading: "/Forfeited", points: [1200, 340, 0], pointsSince: [1900, 15200], cashBack: [0, 0, 0], waiver: [0, 12000, 129000] };
const GAVE_TWO = { redeemedHeading: "/Forfeited", points: [1540, 0, 0], pointsSince: [1900, 15200], cashBack: [0, 0, 0], waiver: [0, 12000, 129000] };
// the later wording of the third heading; points redeemed, a waiver among the lines, a cash back
const GAVE_THREE = { redeemedHeading: "/Reversed", points: [1540, 10460, 1000], pointsSince: [12360, 25660], cashBack: [15000, 15000, 15000], waiver: [2000, 14000, 131000] };
build("sbi_card_credit_like.pdf", { holder: HOLDER, number: NUMBER, date: "07 Jul 2023", due: "27 Jul 2023", heading: "for Statement dated 07 Jul 2023", ...one, ...GAVE_ONE, lines: CREDIT });
const oneClosing = one.previous - one.credits + one.purchases + one.charges;

// the second month: nothing bought, nothing paid
build("sbi_card_empty_like.pdf", { holder: HOLDER, number: NUMBER, date: "07 Aug 2023", due: "27 Aug 2023", heading: "for Statement dated 07 Aug 2023", previous: oneClosing, credits: 0, purchases: 0, charges: 0, ...GAVE_TWO, lines: [] });

// the third month
const LINES = [
  ["07 Aug 23", ["FUEL SURCHARGE WAIVER EXCL TAX"], 2000, "C"],
  ["19 Aug 23", ["POINTS + PAY AMOUNT DR"], 24900, "D"],
  ["24 Aug 23", ["PAYMENT RECEIVED 000AB067890JKLMNP"], 550000, "C"],
  ["03 Sep 23", ["ANNUAL FEE CHARGED", "(EXCL TAX 179.82)"], 99900, "D"],
  [null, ["IGST DB @ 18.00%"], 17982, "D"],
  `TRANSACTIONS FOR ${HOLDER}`,
  ["07 Aug 23", ["BLUE FUELS", "SAMPLEPUR", "IN"], 236840, "D"],
  ["11 Aug 23", ["GREEN GROCER SAMPLEPUR", "IN"], 178615, "D"],
  ["14 Aug 23", ["GATEWAY*BLUE BOOKS", "SAMPLE CITY", "IN"], 89900, "D"],
  ["17 Aug 23", ["GATEWAY*BLUE BOOKS", "SAMPLE CITY", "IN"], 89900, "C"],
  ["23 Aug 23", ["LINEWORK.APP", "SAN FRANCISCO", "US"], 195128, "D"],
  ["PAGE"],
  ["29 Aug 23", ["SAMPLE TAX SERVICES", "SAMPLEPUR", "IN"], 300000, "D"],
  "TRANSACTIONS FOR C D SAMPLE",
  ["01 Sep 23", ["BLUE CINEMA", "SAMPLE CITY IN"], 64000, "D"],
];
const isCharge = (r) => r[0] === null || /^ANNUAL FEE/.test(r[1][0]);
const three = { holder: HOLDER, number: NUMBER, date: "07 Sep 2023", due: "27 Sep 2023", heading: "for Statement Period: 08 Aug 23 to 07 Sep 23", previous: oneClosing, ...totals(LINES, isCharge), ...GAVE_THREE, lines: LINES };
build("sbi_card_like.pdf", three);
// the summary says 1,000.00 more was bought than the lines show
build("sbi_card_misread_like.pdf", { ...three, printedExtra: 100000 });
console.log(`wrote 4 statements to ${outDir}: first closing ${owed(oneClosing)}, third closing ${owed(three.previous - three.credits + three.purchases + three.charges)}`);
