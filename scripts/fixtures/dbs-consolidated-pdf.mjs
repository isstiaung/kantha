// Generates fixtures/dbs/dbs_consolidated_january_like.pdf, dbs_consolidated_empty_like.pdf, dbs_consolidated_like.pdf and
// dbs_consolidated_misread_like.pdf: DBS Bank (Singapore) monthly "Consolidated Statement" PDFs in the bank's two printings.
// The first page's head and "ACCOUNT SUMMARY | As at <day>", then per account its name beside "Account No. …", the table
// "Date | Description | Withdrawal | Deposit | Balance", "CURRENCY: SINGAPORE DOLLAR", "Balance Brought Forward", the entries
// (a day with no year, the kind of entry, the amount set against the right edge of its column, a balance on the last entry of
// a day, detail lines under it), "Balance Carried Forward" at a page's foot and the heading again on the next page, "Total"
// and the last "Balance Carried Forward", then the bank's table of eligible transactions and its messages. The three good
// statements are three months of one account and follow on from one another:
//   - january_like: the older printing; its first entry is dated 31 Dec, the year before;
//   - empty_like: February in the later printing ("Consolidated Statement", "Withdrawal (-) | Deposit (+)", days as
//     29/02/2024, one "Total Balance Carried Forward in SGD:" line): no entries at all;
//   - like: March in the older printing, its table over two pages: a first entry dated in February, days with several
//     entries and one balance, a credit by GIRO, a transfer out, a charge, and a last line with the month's last
//     day and the balance only.
// The fourth prints totals and a closing balance its lines do not reach. All data is synthetic: no real names, numbers or payees.
//
//   node scripts/fixtures/dbs-consolidated-pdf.mjs

import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "dbs");
mkdirSync(outDir, { recursive: true });

// amounts are kept in cents, so the sums are exact
const fig = (cents) => (Math.abs(cents) / 100).toLocaleString("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const HOLDER = ["A B SAMPLE", "1 SAMPLE ROAD", "#01-01 SAMPLE COURT", "SINGAPORE 000001"];
const ACCOUNT = "DBS Autosave Account";
const NUMBER = "012-34567-8";
const CARD = "4000-0000-0000-1007";
const LEGAL = "SG0000000 (08/2014) DBS Co. Reg. No. 000000000E GST Reg No: MR-0000000-0 / POSB Biz Reg No. 00000000A";

function open(file) {
  const doc = new PDFDocument({ size: [594, 792], margin: 0, autoFirstPage: false, info: { Title: "Consolidated Statement" } });
  doc.pipe(createWriteStream(join(outDir, file)));
  // `y` is the text's baseline, as the reader sees it
  const text = (str, x, y, size = 9) => doc.font("Helvetica").fontSize(size).text(str, x, y, { lineBreak: false, baseline: "alphabetic" });
  const right = (str, edge, y, size = 9) => text(str, edge - doc.font("Helvetica").fontSize(size).widthOfString(str), y, size);
  return { doc, text, right };
}

// An entry: [day, kind, "W" | "D", cents, printed balance or null, detail lines]. A detail line is a string or pieces of one line.
// ["BREAK"] ends the page; [day, null, null, 0, balance] is a line with a day and a balance only.
function older(file, s) {
  const { doc, text, right } = open(file);
  const pages = s.pages;
  let pageNo = 0;
  const head = () => {
    doc.addPage();
    pageNo += 1;
    text("DBS Bank Ltd", 42.5, 26.5, 6);
    text("12 Marina Boulevard, Marina Bay Financial Centre Tower 3, Singapore 018982", 42.5, 33.4, 6);
    text("www.dbs.com.sg | www.posb.com.sg", 42.5, 40.3, 6);
    text(`Page ${pageNo} of ${pages}`, 261, 752.8, 8);
    text(LEGAL, 15.9, 765.4, 5);
    text("PDS1.DFILE.SAMPLE.ONSH.ESTM.0-00.D000000T000000.01", 198.4, 766.1, 7);
  };
  const tableHead = (y) => {
    text(ACCOUNT, 48.2, y, 10);
    right(`Account No. ${NUMBER}`, 575.4, y, 10);
    text("Date", 48.2, y + 27.4);
    text("Description", 114.4, y + 27.4);
    text("Withdrawal", 333.6, y + 27.4);
    text("Deposit", 445.2, y + 27.4);
    text("Balance", 542.9, y + 27.4);
    text("CURRENCY:", 48.2, y + 47.2);
    text("SINGAPORE DOLLAR", 114.4, y + 47.2);
    return y + 62.3;
  };

  head();
  text("S/N: EN0000000", 72.2, 80.9, 8);
  text("CONSOLIDATED STATEMENT", 377.2, 81.7, 12);
  HOLDER.forEach((l, i) => text(l, 72.3, 112.7 + 10.3 * i));
  text("For enquiries, please call our 24-Hour Hotline", 417.2, 164.8, 8);
  text("at 1800- 111 1111 (in Singapore) or (65) 6327", 417.2, 174.1, 8);
  text("2265 (outside Singapore)", 417.2, 183.2, 8);
  text("ACCOUNT SUMMARY", 48.2, 263.5, 12);
  text("|", 190.2, 263.5, 12);
  text(`As at ${s.asAt}`, 210.2, 263.5, 12);
  text("DEPOSITS", 48.2, 301.2, 11);
  text("MULTI CURRENCY", 48.9, 340.6, 10);
  text("Balance", 540.9, 368.1);
  text("Account", 48.2, 378.4);
  text("Account Number", 313.9, 378.4);
  text("(S$ Equivalent)", 510.4, 378.4);
  text(ACCOUNT, 48.2, 403.0);
  text(NUMBER, 313.9, 403.0);
  text(`SGD ${fig(s.printedClosing)}`, 48.2, 413.3);
  right(fig(s.printedClosing), 558.5, 413.3);
  text("TOTAL DEPOSITS", 287.0, 449.1);
  text("–", 370.0, 449.1);
  text("CREDIT", 377.5, 449.1);
  right(fig(s.printedClosing), 558.4, 449.1);

  head();
  text("S/N: EN0000000", 48.2, 71, 8);
  text("ACCOUNT DETAILS", 48.2, 92.6, 12);
  text("|", 179.5, 92.6, 12);
  text(`As at ${s.asAt}`, 199.6, 92.6, 12);
  text("DEPOSITS", 48.2, 130.4, 11);
  let y = tableHead(169.5);
  let balance = s.opening;
  let w = 0;
  let d = 0;
  text("Balance Brought Forward", 114.4, y);
  right(fig(balance), 558.4, y);
  y += 18;
  for (const e of s.entries) {
    if (e[0] === "BREAK") {
      text("Balance Carried Forward", 114.4, y - 3);
      right(fig(balance), 558.4, y - 3);
      head();
      text("S/N: EN0000000", 48.2, 71, 8);
      text("DEPOSITS", 48.2, 96.9, 11);
      y = tableHead(136);
      text("Balance Brought Forward", 114.4, y);
      right(fig(balance), 558.4, y);
      y += 18;
      continue;
    }
    const [day, kind, side, cents, printed, details = []] = e;
    text(day, 48.2, y);
    if (kind) text(kind, 114.4, y);
    if (side === "W") {
      right(fig(cents), 371.5, y);
      balance -= cents;
      w += cents;
    } else if (side === "D") {
      right(fig(cents), 470.2, y);
      balance += cents;
      d += cents;
    }
    if (printed !== null) right(fig(printed === true ? balance : printed), 558.4, y);
    for (const line of details) {
      y += 10.3;
      let x = 114.4;
      for (const piece of Array.isArray(line) ? line : [line]) {
        text(piece, x, y);
        x += doc.widthOfString(piece) + 10;
      }
    }
    y += 16.2;
  }
  y += 9;
  text("Total", 114.4, y);
  right(fig(w + (s.extra ?? 0)), 371.5, y);
  right(fig(d), 470.2, y);
  y += 12.8;
  text("Balance Carried Forward", 114.4, y);
  right(fig(s.printedClosing), 558.4, y);
  // the bank's own table of what counted towards its bonus interest: dated lines that are no entries of the account
  y += 56;
  text(`ELIGIBLE TRANSACTIONS FOR ${s.eligibleFor}`, 48.2, y);
  y += 22;
  text("DATE", 48.2, y);
  text("DESCRIPTION", 110, y);
  text("DETAILS", 334, y);
  text("AMOUNT (S$)", 517, y);
  y += 25;
  text("CREDIT CARD SPEND", 48.2, y);
  text("There are no eligible transactions.", 48.2, y + 13.5);
  y += 32;
  text("OTHER CREDITS", 48.2, y);
  if (s.eligible) {
    text(s.eligible[0], 48.2, y + 13.5);
    text(s.eligible[1], 110, y + 13.5);
    text(s.eligible[2], 334, y + 13.5);
    right(fig(s.eligible[3]), 575.4, y + 13.5);
  } else text("There are no eligible transactions.", 48.2, y + 13.5);
  y += 30;
  text("TOTAL TRANSACTION AMOUNT", 48.2, y);
  right(fig(s.eligible ? s.eligible[3] : 0), 575.4, y);
  text("Important Note:", 48.2, y + 19, 7);
  text("Only eligible transactions within the stated period are reflected in the table above. Interest is credited at month end of the stated period.", 48.2, y + 26, 7);

  head();
  text("S/N: EN0000000", 48.2, 71, 8);
  text("MESSAGE FOR YOU", 48.2, 92.6, 12);
  text("●", 66, 115);
  text("Update your personal particulars", 78, 115);
  text("If there is any change to your personal particulars or contact details, please update us via Internet Banking or visit any branch.", 78, 124, 7);
  text("●", 66, 144);
  text("Revision of Terms and Conditions Governing Accounts (Applicable for Individuals)", 78, 144);
  text("With effect from 1 May 2024, selected clauses in the Terms and Conditions Governing Accounts will be updated.", 78, 153, 7);
  text("FOR YOUR INFORMATION", 48.2, 314, 12);
  text("Please examine this statement. Subject to any other applicable terms, please notify us of any error or discrepancy within fourteen (14) days", 42.5, 396, 7);
  text("from the date of receipt of this statement.", 42.5, 404, 7);
  doc.end();
  return { closing: balance, withdrawals: w, deposits: d };
}

// The later printing, a month in which nothing happened.
function laterEmpty(file, s) {
  const { doc, text, right } = open(file);
  const foot = (n, label) => {
    text(LEGAL, 15.9, 764, 5);
    if (label) text(`${label} as of ${s.asAt}`, 41, 771, 7);
    text(`Page ${n} of 3`, 511, 771, 7);
    text("PDS_MMCON_X_ONSH_000a000000_00000", 252, 787, 6);
  };
  doc.addPage();
  text("S/N: EN0000000", 72, 75, 8);
  text("Consolidated Statement", 401, 75, 14);
  HOLDER.forEach((l, i) => text(l, 72.3, 107 + 10.3 * i));
  text("Account Summary", 34, 283.6, 22);
  text(`as at ${s.asAt}`, 230.9, 283.6);
  text("Deposits", 55.4, 315, 12);
  text("Current and Savings Account", 45.4, 343.7);
  right(`Total: SGD Equivalent ${fig(s.balance)}`, 552.8, 343.7);
  text("Summary of Currency Breakdown:", 45.4, 372.7);
  text("SGD", 46.1, 395.4);
  text(fig(s.balance), 110.8, 395.4);
  text("Account", 45.4, 430.9);
  text("Account No.", 271.3, 430.9);
  text("Balance", 442, 430.9);
  text("Balance", 515.4, 430.9);
  right("(Base Currency)", 476.5, 439.4, 7);
  right("(SGD Equivalent)", 549.9, 439.4, 7);
  text(ACCOUNT, 45.4, 459.2);
  text(NUMBER, 271.3, 459.2);
  text("SGD", 397.8, 459.2);
  right(fig(s.balance), 479.4, 459.2);
  right(fig(s.balance), 550.2, 459.2);
  foot(1, "Account Summary");

  doc.addPage();
  text("Transaction Details", 34, 100.2, 23);
  text(`as at ${s.asAt}`, 252.6, 100.2, 10);
  text("Deposits", 54.7, 137.6, 12);
  text(ACCOUNT, 45.4, 166.4);
  right(`Account No. ${NUMBER}`, 552.8, 166.4);
  text("Date", 45.4, 187.6);
  text("Description", 113.1, 187.6);
  right("Withdrawal (-)", 397.4, 187.6);
  right("Deposit (+)", 476.5, 187.6);
  right("Balance", 549.9, 187.6);
  text("CURRENCY: SINGAPORE DOLLAR", 52.6, 218.2);
  text("Balance Brought Forward", 113.1, 243);
  right(`SGD ${fig(s.balance)}`, 547.8, 243);
  text(s.day, 45.4, 261.1);
  right(fig(s.balance), 547.8, 261.1);
  text("Total Balance Carried Forward in SGD:", 113.1, 284.3);
  right("0.00", 394.9, 284.3);
  right("0.00", 474, 284.3);
  right(fig(s.balance), 547.8, 284.3);
  foot(2, "Transaction Details");

  doc.addPage();
  text("Messages For You", 51, 97, 12);
  text("l", 48, 126);
  text("Update your personal particulars", 62, 126);
  text("Simply log in to digibank (mobile and online) to update any changes in your personal particulars from 1 March 2024.", 62, 136);
  text("For Your Information", 43, 243, 12);
  text("Please examine this statement and notify us of any error or discrepancy within fourteen (14) days from the date of receipt.", 34, 362);
  foot(3, null);
  doc.end();
}

// January, the older printing: a card purchase of 30 December posted on the 31st, after December's statement closed
const JANUARY = [
  ["31 Dec", "Debit Card Transaction", "W", 1840, true, [["BLUE MART PTE LTD", "SI NG 30DEC"], CARD]],
  ["04 Jan", "Point-of-Sale Transaction", "W", 4200, null, ["0000001,GREEN GROCER PTE LTD", "NETS"]],
  ["04 Jan", "ATM Cash Withdrawal", "W", 10000, true, ["0000002,SAMPLE JUNCTION B1"]],
  ["15 Jan", "GIRO Payments / Collections via GIRO", "D", 115000, true, [["SAMPLE TRADING", "CO PTE."], "LTD", "transfer 1", "Other"]],
  ["31 Jan", "Interest Earned", "D", 21, true],
];
const jan = older("dbs_consolidated_january_like.pdf", { asAt: "31 Jan 2024", pages: 3, opening: 180000, entries: JANUARY, printedClosing: 278981, eligibleFor: "DECEMBER 2023" });

// February, the later printing: nothing happened
laterEmpty("dbs_consolidated_empty_like.pdf", { asAt: "29 Feb 2024", day: "29/02/2024", balance: jan.closing });

// March, the older printing, over two pages
const MARCH = [
  ["29 Feb", "Debit Card Transaction", "W", 1250, true, ["SAMPLE TRANSIT SI NG 27FEB", CARD]],
  ["02 Mar", "Debit Card Transaction", "W", 900, null, [["BLUE CAB PTE LTD", "SI NG 01MAR"], CARD]],
  ["02 Mar", "Point-of-Sale Transaction", "W", 12750, null, ["0000003,RED BOOKS PTE LTD", "NETS"]],
  ["02 Mar", "Point-of-Sale Transaction", "W", 3070, true, [["0000004,GREEN", "GROCER", "&"], "SONS", "NETS"]],
  ["04 Mar", "GIRO Payments / Collections via GIRO", "D", 64000, true, [["SAMPLE TRADING", "CO PTE."], "LTD", "transfer 2", "Other"]],
  ["05 Mar", "Advice Funds Transfer", "W", 250000, true, ["MB0000000000A12", "0016OT0000000", "Value Date : 05 Mar"]],
  ["09 Mar", "Advice Funds Transfer", "W", 100, null, ["000-00000-1 : I-BANK"]],
  ["09 Mar", "Advice Funds Transfer", "D", 46000, true, ["I-BANK", "sample payer"]],
  ["BREAK"],
  ["12 Mar", "Service Charge", "W", 200, true],
  ["20 Mar", "Debit Card Transaction", "W", 2000, true, [["SAMPLE", "NOODLE", "BAR-SAMPLE", "SI", "NG"], "18MAR", CARD]],
  ["31 Mar", null, null, 0, true],
];
const eligible = ["04 Mar", "GIRO CREDIT", "SAMPLE TRADING CO PTE. LTD", 64000];
const march = { asAt: "31 Mar 2024", pages: 4, opening: jan.closing, entries: MARCH, eligibleFor: "FEBRUARY 2024", eligible };
const mar = older("dbs_consolidated_like.pdf", { ...march, printedClosing: 118711 });
// the totals and the closing balance say 100.00 more was withdrawn than the lines show
older("dbs_consolidated_misread_like.pdf", { ...march, entries: [...MARCH.slice(0, -1), ["31 Mar", null, null, 0, 108711]], printedClosing: 108711, extra: 10000 });
console.log(`wrote 4 statements to ${outDir}: January closing ${fig(jan.closing)}, March closing ${fig(mar.closing)} (withdrawals ${fig(mar.withdrawals)}, deposits ${fig(mar.deposits)})`);
