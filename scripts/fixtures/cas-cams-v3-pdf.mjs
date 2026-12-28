// Generates fixtures/cas/cams_cas_v3_like.pdf: a CAMS / KFintech detailed consolidated account statement in the layout CAMS
// has sent since its "V3" template. The scheme heading reads "CODE-Name (Demat|Non Demat) - ISIN: INF…(Advisor: …)",
// with "Registrar :" at the right and the registrar's name on the line under it; a long heading runs its ISIN's last character
// and the advisor onto the next line. Schemes held in demat form sit among the folio ones. Rows: purchase with transaction
// charges, redemption with STT, SIP with stamp duty, an IDCW reinvested, IDCW paid out across a page break, a redemption whose
// description wraps. All data is synthetic.
//
//   node scripts/fixtures/cas-cams-v3-pdf.mjs

import { createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "..", "fixtures", "cas", "cams_cas_v3_like.pdf");

const FONT = 7;
const PITCH = 9.4;
// right edges of the four figure columns
const R = { amount: 382, units: 436, price: 497, balance: 566 };

/** A block is a fund house, a folio and one scheme. `head` is the heading's lines: [text, text at x=533][]. */
const blocks = [
  {
    amc: "Sample Mutual Fund",
    folio: "11223344 / 0",
    head: [["101MCGPG-Sample Mid Cap Fund - Regular Growth (Non Demat) - ISIN: INF123A01111(Advisor: ARN-0005)", "Registrar :"], ["", "KFINTECH"]],
    rows: [
      ["17-Oct-2013", "Purchase", "9,900.00", "440.000", "22.5000", "440.000"],
      ["17-Oct-2013", "*** Transaction charges ***", "100.00"],
      ["05-Feb-2015", "Redemption Directly credited to your Bank account (DC-BANK) less TDS, STT", "(6,249.94)", "(200.000)", "31.2500", "240.000"],
      ["05-Feb-2015", "*** STT Paid ***", "0.06"],
    ],
    closing: ["240.000", "30-Jun-2025", "71.5000", "5,400.00", "17,160.00"],
    load: "Entry Load: NIL, Exit Load: 1.00% if redeemed before 365 days from the date of investment.",
  },
  {
    folio: "11223355 / 0",
    head: [["101LCDGG-Sample Large Cap Fund - Direct Growth (Demat) - ISIN: INF123A01AA2(Advisor: INZ000012345)", "Registrar : CAMS"]],
    rows: [
      ["10-Jan-2023", "Systematic Investment New Purchase with SIP (1/12)", "1,399.93", "29.014", "48.2500", "29.014"],
      ["10-Jan-2023", "*** Stamp Duty ***", "0.07"],
      ["10-Feb-2023", "Systematic Investment (1)", "1,399.93", "29.398", "47.6200", "58.412"],
      ["10-Feb-2023", "*** Stamp Duty ***", "0.07"],
    ],
    closing: ["58.412", "30-Jun-2025", "68.9000", "2,799.86", "4,024.59"],
    load: "Entry Load: Nil and Exit Load : Nil.",
  },
  {
    amc: "Demo Global Mutual Fund",
    folio: "22334455 / 0",
    head: [["DTF111-Demo Global Multi Asset Allocation Fund of Funds with Quarterly Rebalancing-Direct-Growth (Demat) - ISIN: INF456B01BB", "Registrar : CAMS"], ["9(Advisor: INZ000012345)", ""]],
    rows: [
      ["22-May-2023", "Purchase", "7,999.60", "499.975", "16.0000", "499.975"],
      ["22-May-2023", "*** Stamp Duty ***", "0.40"],
    ],
    closing: ["499.975", "30-Jun-2025", "17.5000", "7,999.60", "8,749.56"],
    load: "Entry Load: Nil and Exit Load : Nil.",
  },
  {
    amc: "Demo India Mutual Fund",
    folio: "401122334455 / 0",
    head: [["DMFMMDDR-DEMO INDIA MONEY MARKET FUND - DAILY IDCW 2233445566 PLAN (Non Demat) - ISIN: INF789C01CC6 - Reinvest(Advisor: ARN-0007)", "Registrar :"], ["", "KFINTECH"]],
    rows: [
      ["11-Nov-2019", "Purchase(NAV Dt : 10/11/2019)", "10,000.00", "10.000", "1,000.0000", "10.000"],
      ["18-Nov-2019", "IDCW Reinvestment @ Rs.0.20000000 per unit", "2.00", "0.002", "1,000.0000", "10.002"],
      ["25-Nov-2019", "Redemption Directly credited to your Bank account (SAMPLE BANK-DCB)", "(10,002.00)", "(10.002)", "1,000.0000", "0.000"],
      [null, "(NAV Dt : 25/11/2019)"],
    ],
    closing: ["0.000", "30-Jun-2025", "1,000.0000", "0.00", "0.00"],
    load: "Entry load - NIL; Exit load - NIL",
  },
  {
    // the same scheme in a second folio: its first row differs only by the folio
    folio: "401122334466 / 0",
    head: [["DMFMMDDR-DEMO INDIA MONEY MARKET FUND - DAILY IDCW 2233445566 PLAN (Non Demat) - ISIN: INF789C01CC6 - Reinvest(Advisor: ARN-0007)", "Registrar :"], ["", "KFINTECH"]],
    rows: [
      ["11-Nov-2019", "Purchase(NAV Dt : 10/11/2019)", "10,000.00", "10.000", "1,000.0000", "10.000"],
      ["18-Nov-2019", "Redemption Directly credited to your Bank account (SAMPLE BANK-DCB)", "(4,000.00)", "(4.000)", "1,000.0000", "6.000"],
      [null, "(NAV Dt : 18/11/2019)"],
    ],
    closing: ["6.000", "30-Jun-2025", "1,000.0000", "6,000.00", "6,000.00"],
    load: "Entry load - NIL; Exit load - NIL",
  },
  {
    folio: "499887766554 / 0",
    head: [["DMFBAADD-DEMO INDIA BALANCED ADVANTAGE FUND - DIRECT PLAN IDCW 2233445577 PLAN (Non Demat) - ISIN: INF789C01D40 - Payout", "Registrar :"], ["", "KFINTECH"]],
    rows: [
      ["06-May-2014", "Purchase Trxn.Ref.No.123456789/SAMPLE Bank Limited", "18,000.00", "1,200.000", "15.0000", "1,200.000"],
      ["12-Mar-2015", "***IDCW Payout @ Rs.0.40000000 per unit***", "480.00"],
      ["19-Jan-2018", "***IDCW Payout @ Rs.0.65000000 per unit***", "780.00"],
      "page",
      ["08-Aug-2024", "***IDCW Payout @ Rs.1.10000000 per unit***", "1,320.00"],
    ],
    closing: ["1,200.000", "30-Jun-2025", "24.6000", "18,000.00", "29,520.00"],
    load: "Entry load - NIL; Exit load - NIL",
  },
  {
    amc: "Sample MF",
    folio: "5566778899 / 0",
    head: [["199SCDGG-sample Small Cap Fund - Direct Plan (Non Demat) - ISIN: INF321D01222(Advisor: INA000012345)", "Registrar :"], ["", "KFINTECH"]],
    rows: [
      ["07-Sep-2021", "Systematic Investment New Purchase with SIP (1)", "1,999.90", "22.726", "88.0000", "22.726"],
      ["07-Sep-2021", "*** Stamp Duty ***", "0.10"],
      ["07-Oct-2021", "Systematic Investment Existing Folio with SIP (2)", "1,999.90", "21.857", "91.5000", "44.583"],
      ["07-Oct-2021", "*** Stamp Duty ***", "0.10"],
      ["12-Oct-2021", "***Updation of KYC***"],
      ["08-Nov-2021", "Systematic Investment Existing Folio with SIP (3)", "1,999.90", "21.504", "93.0000", "66.087"],
      ["08-Nov-2021", "*** Stamp Duty ***", "0.10"],
      ["15-Apr-2024", "Redemption less TDS, STT", "(9,252.09)", "(66.087)", "140.0000", "0.000"],
      ["15-Apr-2024", "*** STT Paid *** ", "0.09"],
    ],
    closing: ["0.000", "30-Jun-2025", "152.0000", "0.00", "0.00"],
    load: "Entry Load NIL, Exit Load - 1.00% if redeemed with in 365 days from the date of allotment.",
  },
];

const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false, info: { Title: "Consolidated Account Statement" } });
doc.pipe(createWriteStream(out));
let y = 0;
let pageNo = 0;
const at = (s, x, font = "Helvetica", size = FONT) => doc.font(font).fontSize(size).text(s, x, y, { lineBreak: false });
const right = (s, edge) => doc.font("Helvetica").fontSize(FONT).text(s, edge - 80, y, { width: 80, align: "right", lineBreak: false });
const nl = (n = 1) => (y += PITCH * n);

function tableHead() {
  at("Date", 29, "Helvetica-Bold");
  at("Transaction", 74, "Helvetica-Bold");
  at("Amount", 346, "Helvetica-Bold");
  at("Units", 413, "Helvetica-Bold");
  at("Price", 470, "Helvetica-Bold");
  at("Unit", 539, "Helvetica-Bold");
  nl(0.9);
  at("(INR)", 359, "Helvetica-Bold");
  at("(INR)", 474, "Helvetica-Bold");
  at("Balance", 539, "Helvetica-Bold");
  nl(1.2);
}
function footer() {
  doc.font("Helvetica").fontSize(FONT).text(`Page ${pageNo} of 3`, 520, 778, { lineBreak: false });
  doc.font("Helvetica").fontSize(5).text("CAMSCASWS-00000000 Version:V3.5 Live-1018", 440, 798, { lineBreak: false });
}
function page() {
  if (pageNo > 0) footer();
  pageNo++;
  doc.addPage();
  y = 58;
  at("Consolidated Account Statement", 160, "Helvetica-Bold", 14);
  y = 72;
  at("01-Jan-2010 To 30-Jun-2025", 239, "Helvetica", 9);
  y = 102;
}

page();
at("Email Id: sample.investor@example.com", 35);
at("This Consolidated Account Statement is brought to you as an investor", 306);
nl();
at("SAMPLE INVESTOR", 35, "Helvetica-Bold");
at("friendly initiative by CAMS and KFintech, and lists the transactions,", 306);
nl();
at("FLAT 4B, SOME APARTMENTS", 35);
at("balances and valuation of Mutual Funds in which you are holding investments.", 306);
nl();
at("SAMPLE CITY - 000001", 35);
nl();
at("Mobile: +91XXXXXX7890", 35);
nl(2);
at("PORTFOLIO SUMMARY", 254, "Helvetica-Bold", 9);
nl(1.6);
at("Mutual Fund", 96, "Helvetica-Bold");
at("Cost Value", 278, "Helvetica-Bold");
at("Market Value", 454, "Helvetica-Bold");
nl(1.4);
for (const [name, cost, value] of [["Sample Mutual Fund", "8,199.86", "21,184.59"], ["Demo Global Mutual Fund", "7,999.60", "8,749.56"], ["Demo India Mutual Fund", "24,000.00", "35,520.00"], ["Sample MF", "0.00", "0.00"]]) {
  at(name, 41);
  right(cost, 320);
  right(value, 500);
  nl(1.5);
}
at("Total", 110, "Helvetica-Bold");
right("40,199.46", 320);
right("65,454.15", 500);
nl(2.2);
tableHead();

for (const b of blocks) {
  // a block that would not fit starts the next page, under the table's heading again
  if (y + (b.rows.length + 9) * PITCH > 760) {
    page();
    tableHead();
  }
  if (b.amc) {
    nl(0.8);
    at(b.amc, 29, "Helvetica-Bold", 8);
    nl(1.4);
  }
  at(`Folio No: ${b.folio}`, 29);
  at("PAN: XXXXX1234X", 200);
  at("KYC: OK  PAN: OK", 300);
  nl(1.1);
  at("SAMPLE INVESTOR", 29);
  nl(1.1);
  for (const [text, side] of b.head) {
    if (text) at(text, 29, "Helvetica", 6.2);
    if (side) at(side, side.startsWith("Registrar") ? 533 : 535, "Helvetica", 6.2);
    nl(0.9);
  }
  nl(0.3);
  at("Nominee 1: SAMPLE NOMINEE", 29);
  nl(1.1);
  at("Opening Unit Balance: 0.000", 477);
  nl();
  for (const r of b.rows) {
    if (r === "page") {
      page();
      tableHead();
      continue;
    }
    const [date, description, amount, units, price, balance] = r;
    if (date) at(date, 29);
    at(description, 74);
    if (amount) right(amount, R.amount);
    if (units) right(units, R.units);
    if (price) right(price, R.price);
    if (balance) right(balance, R.balance);
    nl(date ? 1 : 0.9);
  }
  const [units, date, nav, cost, value] = b.closing;
  at(`Closing Unit Balance: ${units}`, 29);
  at(`NAV on ${date}: INR ${nav}`, 164);
  at(`Total Cost Value: ${cost}`, 291);
  at(`Market Value on ${date}: INR ${value}`, 425);
  nl(1.2);
  at(b.load, 29, "Helvetica", 6);
  nl(2);
}
footer();
doc.end();
console.log(`wrote ${out}`);
