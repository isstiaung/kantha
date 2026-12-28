// Generates fixtures/axis/axis_relationship_like.pdf (+ .expected.json). Mimics the layout of an
// Axis Bank e-mailed monthly *relationship* statement (the later generator): page 1 relationship
// summary, the savings table split over pages 2–3 with the account block and header repeated,
// followed by Deposit(s) and Interest Earned sections, then a Forex card table on page 4.
// Quirks reproduced: "date narration" and "deposit balance" printed as single text runs, a
// section title in a larger face right above a header, the UPI ID line right above the header,
// right-aligned amounts, an Opening Balance / Closing Balance / Total line. All data synthetic.
//
//   node scripts/fixtures/axis-pdf.mjs

import { createWriteStream, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "axis");

/** Indian grouping: 12,34,567.89 */
function inr(n) {
  const [int, frac] = n.toFixed(2).split(".");
  const last3 = int.slice(-3);
  const rest = int.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + last3 : last3;
  return `${grouped}.${frac}`;
}

const OPENING = 412968.35;
const ledger = [
  ["01-10-2022", "123456789012345:INT.PD:01-07-2022 TO 30-09-2022", "", 0, 2746],
  ["04-10-2022", "NEFT TRANSFER FROM A N OTHER (P22277000012345)", "", 0, 23475],
  ["05-10-2022", "UPI TRANSFER FROM SOME FRIEND (227812345678)", "", 0, 120],
  ["07-10-2022", "UPI TRANSFER TO SOMEONE ELSE (228012345678)", "", 1750, 0],
  ["09-10-2022", "UPI TO MERCHANT : CRED (228212345678)", "", 2416.19, 0],
  ["12-10-2022", "CLG/SAMPLE TRADERS/A N OTHER", "000123", 0, 36500],
  ["13-10-2022", "UPI TO MERCHANT : CRED (228612345678)", "", 11268, 0],
  ["14-10-2022", "UPI TRANSFER FROM SOMEONE WITH A VERY LONG NAME INDEED (228712345678)", "", 0, 1875],
  ["16-10-2022", "UPI TO MERCHANT : SAMPLE TE (228912345678)", "", 706.82, 0],
  ["17-10-2022", "UPI TRANSFER TO A FRIEND (229012345678)", "", 80, 0],
  ["19-10-2022", "UPI TRANSFER TO ANOTHER (229212345678)", "", 65, 0],
  ["19-10-2022", "UPI TRANSFER FROM YET ANOTHER (229212345679)", "", 0, 3140],
  ["20-10-2022", "DEBIT VIA SI TO- RD/9XXXXXXXXX0002/A N OTHER", "", 4000, 0],
  ["21-10-2022", "UPI TRANSFER FROM SOME PAYER (229412345678)", "", 0, 1960],
  ["22-10-2022", "UPI TRANSFER TO SOME PAYEE (229512345678)", "", 4250, 0],
  ["23-10-2022", "UPI TRANSFER TO SOME OTHER PAYEE (229612345678)", "", 1085, 0],
  ["25-10-2022", "ATM-CASH-AXIS/SOME BRANCH/229800001234/0", "", 8000, 0],
  ["26-10-2022", "UPI TO MERCHANT : SWIGGY (229912345678)", "", 637, 0],
  ["27-10-2022", "PCD/4000XXXXXXXX1234/SOME SUPERMARKET/CITY", "", 1893.45, 0],
  ["28-10-2022", "ECOM PUR/SOME WEBSITE/CITY/120900001234", "", 2199, 0],
  ["29-10-2022", "IMPS/P2A/121012345678/A N OTHER/UTIB/XXXXXX0001", "", 0, 12500],
  ["31-10-2022", "SMS ALERT CHARGES FOR 01-07-2022 TO 30-09-2022", "", 17.7, 0],
];
let bal = OPENING;
const rows = ledger.map(([date, narration, chq, withdrawal, deposit]) => {
  bal = Math.round((bal - withdrawal + deposit) * 100) / 100;
  return { date, narration, chq, withdrawal, deposit, balance: bal };
});
const totalW = rows.reduce((n, r) => n + r.withdrawal, 0);
const totalD = rows.reduce((n, r) => n + r.deposit, 0);

const W = 595.28;
const H = 841.89;
const PITCH = 15.85;
const RIGHT = 573; // right edge of the Balance column
const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false, pdfVersion: "1.7", info: { Title: "Relationship Statement" } });
doc.pipe(createWriteStream(join(outDir, "axis_relationship_like.pdf")));

const t = (s, x, y, size = 9, opts = {}) => doc.font("Helvetica").fontSize(size).text(s, x, y, { lineBreak: false, ...opts });
const r = (s, y, right, size = 9) => doc.font("Helvetica").fontSize(size).text(s, right - 300, y, { width: 300, align: "right", lineBreak: false });
let pageNo = 0;
const foot = (n) => t(`Page ${pageNo} of ${n}`, 533, 810.7, 8);

// ---- page 1: relationship summary --------------------------------------------------------
doc.addPage();
pageNo++;
t("Registered Mobile No: XXXXXX0000", 309, 74.3);
t("A N OTHER", 26, 74.3);
t("PAN: XXXXX0000X", 309, 87.3);
t("Cust ID: XXXXX0000", 26, 87.3);
t("Registered Email ID: someone@example.com", 309, 100.4);
t("12, SOME STREET, SOME AREA", 26, 100.4);
t("CITY, STATE, INDIA", 26, 123.5);
t("Relationship Statement for the period from: 01-10-2022 to 31-10-2022", 111, 223.1, 11);
t("Relationship Summary", 25, 239.9, 11);
t("Account Type", 78, 256.3);
t("Crn", 181, 256.3);
t("Assets", 230, 256.3);
t("Liabilities", 297, 256.3);
t("Asset Relationship Share (INR value)", 387, 256.3);
t("Savings Account(s)", 45, 272.2);
t("INR", 182, 272.2);
t(inr(rows[rows.length - 1].balance), 226, 272.2);
t("Deposit(s)^", 45, 319.7);
t("INR", 182, 319.7);
t("92,694.00", 234, 319.7);
t("Credit Card#", 45, 446.5);
t("INR", 182, 446.5);
t("7,318.64 (DR)", 297, 446.5);
t("Forex Card", 45, 462.4);
t("SGD", 180, 462.4);
t("462.15", 247, 462.4);
t("Axis EDGE Reward Points Summary", 22, 543.8, 11);
t("Summary", 25, 560.6, 11);
t("Points Earned this month", 25, 577.0);
t("Total Points Balance", 235, 577.0);
t("As on Date", 425, 577.0);
t("215", 25, 592.9);
t("3580", 235, 592.9);
t("25-10-2022", 425, 592.9);
foot(4);

// ---- pages 2–3: savings table ----------------------------------------------------------------
const header = (y) => {
  t("Date", 24.5, y);
  t("Transaction Details", 78.5, y);
  t("Chq No.", 319, y);
  t("Withdrawal", 420.2, y);
  t("Deposits", 481.1, y);
  t("Balance", 539.2, y);
};
const accountBlock = (y, withSummary) => {
  if (withSummary) {
    t("Savings Account(s)", 21.7, y, 11);
    t("Summary", 24.5, y + 16.8, 11);
    t("Account No.", 24.5, y + 33.2);
    t("Branch", 132.7, y + 33.2);
    t("IFSC Code", 241.9, y + 33.2);
    t("MICR Code", 323.4, y + 33.2);
    t("CRN", 389.7, y + 33.2);
    t("Balance Type", 488.5, y + 33.2);
    t("9XXXXXXXXX0001", 24.5, y + 49.1);
    t("CITY [ST]", 132.7, y + 49.1);
    t("UTIB0000001", 223.1, y + 49.1);
    t("000000001", 310.1, y + 49.1);
    t("INR", 389.7, y + 49.1);
    r(`${inr(rows[rows.length - 1].balance)} Cr.`, y + 49.1, 538.6);
    t("Total", 417.9, y + 64.7, 8.7);
    r(inr(rows[rows.length - 1].balance), y + 64.7, 523.1, 8.7);
    y += 99.1;
  }
  t("Statement for Account No. 9XXXXXXXXX0001 for the period from 01-10-2022 to 31-10-2022", 24.5, y, 11);
  t("Scheme Name:", 24.5, y + 16.4);
  t("SB-SAMPLE SCHEME", 92.6, y + 16.4);
  t("Joint Holder:", 360, y + 16.4);
  t("-", 418.3, y + 16.4);
  t("Lien amount:", 24.5, y + 31.5);
  t("0.00", 83.8, y + 31.5);
  t("Nominee:", 360, y + 31.5);
  t("Nomination Registered", 405.4, y + 31.5);
  t("Average balance maintained:", 24.5, y + 46.5);
  t("4,31,772.26", 154.5, y + 46.5);
  t("UPI ID:", 360, y + 46.5);
  t("someone@axisbank", 393.1, y + 46.5);
  return y + 62.4;
};
const row = (rw, y) => {
  // the generator prints the date and narration as ONE run, and a deposit together with the balance
  t(`${rw.date} ${rw.narration}`, 24.5, y);
  if (rw.chq) t(rw.chq, 319, y);
  if (rw.withdrawal) {
    r(inr(rw.withdrawal), y, 470.2);
    r(inr(rw.balance), y, RIGHT);
  } else {
    r(`${inr(rw.deposit)} ${inr(rw.balance)}`, y, RIGHT);
  }
};

doc.addPage();
pageNo++;
let y = accountBlock(67.7, true);
header(y);
y += PITCH;
t("Opening Balance", 162.3, y);
r(inr(OPENING), y, RIGHT);
y += PITCH;
const firstPage = rows.slice(0, 12);
for (const rw of firstPage) {
  row(rw, y);
  y += PITCH;
}
foot(4);

doc.addPage();
pageNo++;
y = accountBlock(67.7, false);
header(y);
y += PITCH;
for (const rw of rows.slice(12)) {
  row(rw, y);
  y += PITCH;
}
t("Closing Balance", 165, y);
r(inr(rows[rows.length - 1].balance), y, RIGHT);
y += PITCH;
t("Total", 337, y);
r(inr(totalW), y, 470.2);
r(inr(totalD), y, 528);
y += 26;
t("To know your Tariff Plan,Click Here", 22, y);
y += 26;
t("Deposit(s)", 22, y, 11);
t("Summary", 25, y + 16.8, 11);
y += 33.3;
t("Deposit Number", 25, y);
t("Type of", 106, y);
t("Interest Rate", 167, y);
t("CRN Principal", 227, y);
t("Maturity", 318, y);
t("Outstanding", 378, y);
t("Term Period", 461, y);
t("End Date", 524, y);
t("Deposit", 106, y + 10.8);
t("(%)", 167, y + 10.8);
t("Amount", 251, y + 10.8);
t("Value", 318, y + 10.8);
t("Balance*", 378, y + 10.8);
t("(Month/Days)", 461, y + 10.8);
y += 26.6;
t("9XXXXXXXXX0003 TDGRI", 25, y);
t("6.75", 167, y);
t("INR", 227, y);
t("80,000.00", 270, y);
t("1,11,800.00", 323, y);
t("92,694.00 60/0", 413, y);
t("19-08-2025", 524, y);
y += 15.9;
t("9XXXXXXXXX0004 RD", 25, y);
t("6.1", 167, y);
t("INR", 227, y);
t("4,000.00", 274, y);
t("1,58,304.00", 323, y);
t("20,281.00 36/0", 413, y);
t("08-06-2025", 524, y);
y += 25;
t("* Outstanding Balance represents Closing Balance as on month end.", 22, y);
y += 26;
t("Interest Earned", 22, y, 11);
t("Summary", 25, y + 16.8, 11);
y += 33.3;
t("This is to certify that following are the details of interest, paid/accrued on your account/s with us, during period 01-10-2022 to", 25, y);
t("31-10-2022", 25, y + 10.8);
y += 26.6;
t("Account Details", 121, y);
t("Interest", 415, y);
y += 15.9;
t("CRN", 25, y);
t("Account Number", 82, y);
t("Scheme Code", 197, y);
t("Earned", 289, y);
t("Net Paid", 503, y);
t("Adjusted", 364, y);
t("(Premature Withdrawal)", 364, y + 11.9);
y += 27.9;
t("INR", 25, y);
t("9XXXXXXXXX0001", 82, y);
t("SBSMP", 197, y);
t("2,746.00", 322, y);
t("0.00", 479, y);
t("2,746.00", 536, y);
y += 15.7;
t("Total for INR", 84, y);
t("2,746.00", 536, y);
foot(4);

// ---- page 4: forex card table, notes, legends ---------------------------------------------------
doc.addPage();
pageNo++;
t("Forex Cards", 22, 67.7, 11);
t("Summary", 25, 84.5, 11);
t("Card No. / Acc No.", 25, 100.9);
t("Branch", 144, 100.9);
t("IFSC Code", 215, 100.9);
t("MICR Code CRN", 340, 100.9);
t("Balance Type", 483, 100.9);
t("XXXXXXXXXXXX0002", 25, 116.8);
t("City", 144, 116.8);
t("UTIB0000001", 215, 116.8);
t("000000001 SGD", 341, 116.8);
t("462.15 Cr.", 487, 116.8);
t("Statement for Card/Acc No. XXXXXXXXXXXX0002 for the period from 01-10-2022 to 31-10-2022", 25, 161.9, 11);
t("Prime CRN :", 25, 178.3);
t("SGD", 97, 178.3);
t("Nominee :", 326, 178.3);
t("Nomination Registered", 392, 178.3);
t("Date", 25, 194.2);
t("Transaction Detail", 97, 194.2);
t("Txn CRN", 268, 194.2);
t("Withdrawal", 354, 194.2);
t("Deposits", 459, 194.2);
t("Balance", 539, 194.2);
t("Txn", 347, 210);
t("Prime", 408, 210);
t("Txn", 445, 210);
t("Prime", 494, 210);
t("CRN", 347, 220.8);
t("CRN", 408, 220.8);
t("CRN", 445, 220.8);
t("CRN", 494, 220.8);
t("Opening Balance", 146, 236.7);
t("540.00", 544, 236.7);
const fx = [
  ["05-10-2022", "1-Purchase", "SGD", "45.25", "45.25", "0.00", "0.00", "494.75"],
  ["14-10-2022", "2-ATM Cash", "SGD", "20.00", "20.00", "0.00", "0.00", "474.75"],
  ["25-10-2022", "3-Cross Border Conversion Fee", "SGD", "12.60", "12.60", "0.00", "0.00", "462.15"],
];
let fy = 252.5;
for (const f of fx) {
  const xs = [25, 97, 268, 368, 414, 500, 471, 544];
  f.forEach((v, i) => t(v, xs[i], fy));
  fy += 15.9;
}
t("Closing Balance", 149, fy);
t("462.15", 544, fy);
fy += 15.6;
t("Total", 303, fy);
t("77.85", 415, fy);
t("0.00", 501, fy);
fy += 34;
t("Important Message", 25, fy, 11);
fy += 12;
for (const m of [
  "The savings account now comes with a redesigned bouquet of enhanced benefits. To know more visit www.example.com/savings",
  "All reward points earned by customers have a validity of 3 years, the points will expire automatically after a lapse of 3 years from the date of",
  "allotment. This is in accordance with the terms and conditions of the program.",
]) {
  t("•", 25, fy);
  t(m, 33, fy);
  fy += 9.6;
}
fy += 30;
t("Legends used in the Statement", 25, fy, 11);
fy += 16.5;
for (const [a, b, c, d] of [
  ["ICONN", "Transaction through Iconnect", "PUR", "Purchase using the debit card"],
  ["CWDR", "Cash withdrawal through ATM", "Int. Pd.", "Interest paid to customer"],
  ["TD", "Term Deposit", "INT", "Interest"],
]) {
  t(a, 25, fy);
  t(b, 80, fy);
  t(c, 359, fy);
  t(d, 404, fy);
  fy += 15.9;
}
foot(4);
doc.end();

writeFileSync(
  join(outDir, "axis_relationship_like.expected.json"),
  JSON.stringify(
    {
      openingBalance: OPENING,
      rows: rows.map((rw) => ({
        date: rw.date,
        narration: rw.narration,
        chq: rw.chq,
        withdrawal: rw.withdrawal ? rw.withdrawal.toFixed(2) : null,
        deposit: rw.deposit ? rw.deposit.toFixed(2) : null,
        balance: rw.balance.toFixed(2),
      })),
    },
    null,
    2,
  ),
);
console.log(`wrote ${rows.length} rows to ${outDir}`);
