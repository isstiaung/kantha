// Generates fixtures/retirement/nps_protean_like.csv and .pdf: an NPS (Protean CRA)
// transaction statement flattened to one table: Date, Particulars, Scheme Name,
// Units, NAV, Amount, Charges. Synthetic PRAN and amounts.
//
//   node scripts/fixtures/retirement-nps.mjs

import { createWriteStream, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "retirement");

const HEADERS = ["Date", "Particulars", "Scheme Name", "Units", "NAV", "Amount", "Charges"];
const E = "UTI PENSION FUND SCHEME E - TIER I";
const C = "UTI PENSION FUND SCHEME C - TIER I";
const G = "UTI PENSION FUND SCHEME G - TIER I";

const ROWS = [
  ["09-04-2020", "By Contribution - Employer", E, "123.4193", "40.5123", "5000.00", "0.00"],
  ["09-04-2020", "By Contribution - Employer", C, "78.9012", "31.6888", "2500.00", "0.00"],
  ["09-04-2020", "By Contribution - Employer", G, "95.1234", "26.2817", "2500.00", "0.00"],
  ["16-04-2020", "Unit redemption towards CRA charges", E, "-0.9876", "40.5012", "-40.00", "40.00"],
  ["12-06-2020", "By Contribution - Self", E, "120.0000", "41.6667", "5000.00", "0.00"],
  ["22-06-2020", "POP charges", "", "", "", "", "15.00"],
  ["31-03-2021", "Closing Balance", E, "242.4317", "45.1000", "10933.67", ""],
  ["31-03-2021", "Closing Balance", C, "78.9012", "33.0000", "2603.74", ""],
  ["31-03-2021", "Closing Balance", G, "95.1234", "27.5000", "2615.89", ""],
];

const PREAMBLE = [
  "Protean eGov Technologies Limited - Central Recordkeeping Agency",
  "Transaction Statement for Tier I account",
  "PRAN : 100000000001    Subscriber Name : SAMPLE SUBSCRIBER",
  "Statement Period : 01-04-2020 to 31-03-2021",
];

// --- CSV --------------------------------------------------------------------
{
  const q = (s) => (/[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const lines = [...PREAMBLE.map((l) => q(l)), "", HEADERS.join(","), ...ROWS.map((r) => r.map(q).join(","))];
  writeFileSync(join(outDir, "nps_protean_like.csv"), lines.join("\n") + "\n");
}

// --- PDF --------------------------------------------------------------------
const COLS = [
  { x: 28, w: 56, align: "left" },
  { x: 88, w: 150, align: "left" },
  { x: 242, w: 170, align: "left" },
  { x: 416, w: 44, align: "right" },
  { x: 464, w: 40, align: "right" },
  { x: 508, w: 46, align: "right" },
  { x: 558, w: 34, align: "right" },
];
const FONT = 7;
const PITCH = 11;
{
  const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false, info: { Title: "Transaction Statement" } });
  doc.pipe(createWriteStream(join(outDir, "nps_protean_like.pdf")));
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
  doc.moveTo(28, y + 9).lineTo(594, y + 9).lineWidth(0.3).stroke();
  y += PITCH + 3;
  doc.font("Helvetica");
  for (const r of ROWS) {
    r.forEach((c, i) => {
      if (c !== "") doc.text(c, COLS[i].x, y, { width: COLS[i].w, align: COLS[i].align, lineBreak: false });
    });
    y += PITCH;
  }
  y += PITCH;
  doc.fontSize(6).text("This is a computer generated statement.", 28, y, { lineBreak: false });
  doc.text("Page 1 of 1", 28, 800, { lineBreak: false });
  doc.end();
}
console.log(`wrote ${outDir}/nps_protean_like.{csv,pdf}`);
