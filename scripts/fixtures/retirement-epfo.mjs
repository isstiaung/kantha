// Generates fixtures/retirement/epfo_passbook_like.xlsx and .pdf: an EPFO member
// passbook for one financial year in the portal's column layout (Wage Month,
// Transaction Date, Transaction Type, Particulars, Employee Share, Employer Share,
// Pension Share, Withdrawals). Synthetic member, establishment and amounts.
//
//   node scripts/fixtures/retirement-epfo.mjs

import { createWriteStream, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import * as XLSX from "xlsx";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "retirement");

const HEADERS = ["Wage Month", "Transaction Date", "Transaction Type", "Particulars", "Employee Share", "Employer Share", "Pension Share", "Withdrawals"];

// [wageMonth, date, type, particulars, employee, employer, pension, withdrawals]
const ROWS = [
  ["", "01-04-2018", "OB", "OB Int. Updated upto 31/03/2018", 96000, 64000, 0, ""],
  ["Apr-2018", "17-05-2018", "CR", "Cont. For Due-Month 042018", 1800, 550, 1250, ""],
  ["May-2018", "12-06-2018", "CR", "Cont. For Due-Month 052018", 1800, 550, 1250, ""],
  ["Jun-2018", "13-07-2018", "CR", "Cont. For Due-Month 062018", 1800, 550, 1250, ""],
  ["Jul-2018", "14-08-2018", "CR", "Cont. For Due-Month 072018", 1800, 550, 1250, ""],
  ["", "25-09-2018", "DR", "Advance Claim Form-31 (Housing)", "", "", "", 20000],
  ["Aug-2018", "16-10-2018", "CR", "Cont. For Due-Month 082018", 1800, 550, 1250, ""],
  ["", "31-03-2019", "INT", "Int. Updated upto 31/03/2019", 7400, 5000, 0, ""],
  ["", "31-03-2019", "", "Closing Balance", 92400, 71750, 6250, ""],
];

const PREAMBLE = [
  "EMPLOYEES' PROVIDENT FUND ORGANISATION",
  "Member Passbook",
  "UAN : 100000000000    Member Id : XXAAA00000000000001",
  "Member Name : SAMPLE MEMBER    Establishment : SAMPLE SOFTWARE PVT LTD",
  "Financial Year : 2018-2019",
];

// --- XLSX -------------------------------------------------------------------
{
  const aoa = [...PREAMBLE.map((l) => [l]), [], HEADERS, ...ROWS];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Passbook");
  writeFileSync(join(outDir, "epfo_passbook_like.xlsx"), XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
}

// --- PDF --------------------------------------------------------------------
/** Indian grouping: 1,64,150 */
function inr(n) {
  if (n === "" || n === null || n === undefined) return "";
  const [int, frac] = Number(n).toFixed(2).split(".");
  const last3 = int.slice(-3);
  const rest = int.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + last3 : last3;
  return `${grouped}.${frac}`;
}

const COLS = [
  { x: 28, w: 52, align: "left" },
  { x: 84, w: 62, align: "left" },
  { x: 150, w: 52, align: "left" },
  { x: 206, w: 150, align: "left" },
  { x: 360, w: 56, align: "right" },
  { x: 420, w: 56, align: "right" },
  { x: 480, w: 52, align: "right" },
  { x: 536, w: 54, align: "right" },
];
const FONT = 7;
const PITCH = 11;

{
  const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false, info: { Title: "Member Passbook" } });
  doc.pipe(createWriteStream(join(outDir, "epfo_passbook_like.pdf")));
  doc.addPage();
  let y = 40;
  doc.font("Helvetica-Bold").fontSize(9).text(PREAMBLE[0], 28, y, { lineBreak: false });
  y += PITCH * 1.4;
  doc.font("Helvetica").fontSize(FONT);
  for (const l of PREAMBLE.slice(1)) {
    doc.text(l, 28, y, { lineBreak: false });
    y += PITCH;
  }
  y += PITCH;
  doc.font("Helvetica-Bold").fontSize(FONT);
  HEADERS.forEach((h, i) => doc.text(h, COLS[i].x, y, { width: COLS[i].w, align: COLS[i].align, lineBreak: false }));
  doc.moveTo(28, y + 9).lineTo(590, y + 9).lineWidth(0.3).stroke();
  y += PITCH + 3;
  doc.font("Helvetica");
  for (const r of ROWS) {
    const cells = [r[0], r[1], r[2], r[3], inr(r[4]), inr(r[5]), inr(r[6]), inr(r[7])];
    cells.forEach((c, i) => {
      if (c !== "") doc.text(String(c), COLS[i].x, y, { width: COLS[i].w, align: COLS[i].align, lineBreak: false });
    });
    y += PITCH;
  }
  y += PITCH;
  doc.fontSize(6).text("Note: Pension share is credited to the Employees' Pension Scheme and is not part of the PF balance.", 28, y, { lineBreak: false });
  y += PITCH;
  doc.text("Page 1 of 1", 28, 800, { lineBreak: false });
  doc.end();
}
console.log(`wrote ${outDir}/epfo_passbook_like.{xlsx,pdf}`);
