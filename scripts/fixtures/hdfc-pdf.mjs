// Generates fixtures/hdfc/hdfc_savings_like.pdf (+ .expected.json) and an
// encrypted twin. Mimics the layout of an HDFC Bank NetBanking account
// statement: preamble block, 7-column table with wrapped narrations, header
// repeated per page, page footers, a STATEMENT SUMMARY block. All data is
// synthetic — no real names or account numbers.
//
//   node scripts/fixtures/hdfc-pdf.mjs

import { createWriteStream, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "hdfc");

const PASSWORD = "SAMP1234";

// ---------------------------------------------------------------------------
// Synthetic ledger (deterministic)

const narrations = [
  "UPI-ONE SAMPLE-onesample@samplebank-SMPL0000001-600000000001-PAYMENT FROM PHONE",
  "NEFT CR-SMPL0000002-ACME SOFTWARE PVT LTD-A N OTHER-SMPL600000000002",
  "POS 123456XXXXXX7890 SAMPLE SELLER SERVICES CITY NAME",
  "ACH D- INDIAN CLEARING CORP-0000000012345678",
  "IMPS-600000000003-ZERODHA BROKING LTD-HDFC-XXXXXXXXXXXX1234-FUND TRANSFER",
  "ATW-512345XXXXXX1234-S1SAMP01-SAMPLE",
  "INT.PD:01-07-2019 TO 30-09-2019",
  "CHQ DEP - MICR CLG - HDFC BANK LTD",
  "UPI-SWIGGY-swiggy@samplbnk-SMPL0000003-600000000004-UPI",
  "BIL/ONL/001234567890/VODAFONE IDEA/MOBILE BILL PAYMENT FOR THE MONTH",
  "CC 000412345678XXXX AUTOPAY SI-TAD",
  "FD BOOKED 50300000000011 FROM SAVINGS ACCOUNT",
  "ME DC SI 512345XXXXXX1234 NETFLIX.COM",
  "NEFT DR-SMPL0000004-A N OTHER-NETBANK, SMP-N600000000000005-TRANSFER TO AXIS",
];

const rows = [];
let bal = 125430.5;
let d = new Date(Date.UTC(2019, 6, 2));
let refCounter = 1;
for (let i = 0; i < 46; i++) {
  d = new Date(d.getTime() + 86400000 * ((i * 7) % 5 + 1));
  const n = narrations[i % narrations.length];
  const credit = /CR-|INT\.PD|CHQ DEP/.test(n);
  const amt = credit ? 10000 + ((i * 7919) % 90000) + 0.25 : 121 + ((i * 2731) % 24000) + 0.5;
  bal = credit ? bal + amt : bal - amt;
  const ref = String(refCounter++).padStart(16, "0");
  rows.push({
    date: fmtDate(d),
    narration: n,
    ref,
    valueDate: fmtDate(d),
    withdrawal: credit ? null : amt,
    deposit: credit ? amt : null,
    balance: Math.round(bal * 100) / 100,
  });
}

function fmtDate(dt) {
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const yy = String(dt.getUTCFullYear()).slice(2);
  return `${dd}/${mm}/${yy}`;
}

/** Indian grouping: 12,34,567.89 */
function inr(n) {
  const [int, frac] = n.toFixed(2).split(".");
  const last3 = int.slice(-3);
  const rest = int.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + last3 : last3;
  return `${grouped}.${frac}`;
}

function wrap(text, max) {
  const out = [];
  let s = text;
  while (s.length > max) {
    out.push(s.slice(0, max));
    s = s.slice(max);
  }
  out.push(s);
  return out;
}

// ---------------------------------------------------------------------------
// Layout

const COLS = [
  { key: "date", header: "Date", x: 28, w: 42, align: "left" },
  { key: "narration", header: "Narration", x: 74, w: 190, align: "left" },
  { key: "ref", header: "Chq./Ref.No.", x: 268, w: 86, align: "left" },
  { key: "valueDate", header: "Value Dt", x: 358, w: 42, align: "left" },
  { key: "withdrawal", header: "Withdrawal Amt.", x: 404, w: 60, align: "right" },
  { key: "deposit", header: "Deposit Amt.", x: 468, w: 56, align: "right" },
  { key: "balance", header: "Closing Balance", x: 528, w: 62, align: "right" },
];
const FONT = 7;
const PITCH = 9.5;
const TOP = 40;
const BOTTOM = 60;

function build(path, encrypt) {
  const doc = new PDFDocument({
    size: "A4",
    margin: 0,
    autoFirstPage: false,
    pdfVersion: "1.7",
    ...(encrypt ? { userPassword: PASSWORD, ownerPassword: "owner-" + PASSWORD, permissions: { printing: "highResolution", copying: true } } : {}),
    info: { Title: "Account Statement" },
  });
  doc.pipe(createWriteStream(path));
  const pageH = 841.89;
  let pageNo = 0;
  let y = 0;

  const text = (s, x, yy, opts = {}) => doc.font("Helvetica").fontSize(FONT).text(s, x, yy, { lineBreak: false, ...opts });

  const pageHeader = (first) => {
    pageNo++;
    doc.addPage();
    y = TOP;
    doc.font("Helvetica-Bold").fontSize(9).text("HDFC-LIKE BANK LTD", 28, 20, { lineBreak: false });
    doc.font("Helvetica").fontSize(7).text(`Page No .: ${pageNo}`, 500, 20, { lineBreak: false });
    if (first) {
      const lines = [
        "MR A N OTHER",
        "1 SAMPLE APARTMENTS, SAMPLE STREET",
        "SAMPLE CITY 000001",
        "SAMPLE STATE, INDIA",
        "",
        "Account Branch : SAMPLE NAGAR        Account No : 50100XXXXXX1234",
        "Statement of account    From : 01/07/2019    To : 30/11/2019",
        "Currency : INR          Nomination : Registered",
      ];
      for (const l of lines) {
        if (l) text(l, 28, y);
        y += PITCH;
      }
      y += PITCH;
    }
    // table header
    doc.font("Helvetica-Bold").fontSize(FONT);
    for (const c of COLS) doc.text(c.header, c.x, y, { width: c.w, align: c.align === "right" ? "right" : "left", lineBreak: false });
    doc.moveTo(28, y + 8).lineTo(590, y + 8).lineWidth(0.3).stroke();
    y += PITCH + 3;
    doc.font("Helvetica");
  };

  const pageFooter = () => {
    doc.font("Helvetica").fontSize(6).text(`Page ${pageNo}`, 28, pageH - 30, { lineBreak: false });
    doc.text("Contents of this statement will be considered correct if no error is reported within 30 days.", 150, pageH - 30, { lineBreak: false });
  };

  const ensureSpace = (linesNeeded) => {
    if (y + linesNeeded * PITCH > pageH - BOTTOM) {
      pageFooter();
      pageHeader(false);
    }
  };

  pageHeader(true);

  let splitAcrossPages = false;
  rows.forEach((r, idx) => {
    const narrLines = wrap(r.narration, 44);
    // Force one row to split across the page boundary to exercise cross-page folding.
    if (!splitAcrossPages && narrLines.length > 1 && y + PITCH * 2 > pageH - BOTTOM - PITCH * 2 && y + PITCH <= pageH - BOTTOM) {
      splitAcrossPages = true;
    } else {
      ensureSpace(narrLines.length);
    }
    const cellsFirst = {
      date: r.date,
      narration: narrLines[0],
      ref: r.ref,
      valueDate: r.valueDate,
      withdrawal: r.withdrawal === null ? "" : inr(r.withdrawal),
      deposit: r.deposit === null ? "" : inr(r.deposit),
      balance: inr(r.balance),
    };
    for (const c of COLS) {
      const v = cellsFirst[c.key];
      if (v) doc.text(v, c.x, y, { width: c.w, align: c.align === "right" ? "right" : "left", lineBreak: false });
    }
    y += PITCH;
    for (const extra of narrLines.slice(1)) {
      if (y + PITCH > pageH - BOTTOM) {
        pageFooter();
        pageHeader(false);
      }
      doc.text(extra, COLS[1].x, y, { width: COLS[1].w, lineBreak: false });
      y += PITCH;
    }
    if (idx === rows.length - 1) {
      ensureSpace(8);
      y += PITCH;
      doc.font("Helvetica-Bold").text("STATEMENT SUMMARY :-", 28, y, { lineBreak: false });
      y += PITCH * 1.5;
      doc.font("Helvetica");
      const heads = ["Opening Balance", "Dr Count", "Cr Count", "Debits", "Credits", "Closing Bal"];
      const xs = [28, 140, 220, 300, 400, 500];
      heads.forEach((h, i) => doc.text(h, xs[i], y, { lineBreak: false }));
      y += PITCH;
      const debits = rows.reduce((n, x) => n + (x.withdrawal ?? 0), 0);
      const credits = rows.reduce((n, x) => n + (x.deposit ?? 0), 0);
      const vals = [inr(125430.5), String(rows.filter((x) => x.withdrawal !== null).length), String(rows.filter((x) => x.deposit !== null).length), inr(debits), inr(credits), inr(rows[rows.length - 1].balance)];
      vals.forEach((v, i) => doc.text(v, xs[i], y, { lineBreak: false }));
      y += PITCH * 2;
      doc.fontSize(6).text("Generated On: 04/12/2019    Generated By: NETBANKING    Requesting Branch Code: 1234", 28, y, { lineBreak: false });
      y += PITCH;
      doc.text("This is a computer generated statement and does not require signature.", 28, y, { lineBreak: false });
      pageFooter();
    }
  });

  doc.end();
}

build(join(outDir, "hdfc_savings_like.pdf"), false);
build(join(outDir, "hdfc_savings_like_encrypted.pdf"), true);
writeFileSync(
  join(outDir, "hdfc_savings_like.expected.json"),
  JSON.stringify(
    {
      password: PASSWORD,
      openingBalance: 125430.5,
      rows: rows.map((r) => ({
        date: r.date,
        narration: r.narration,
        ref: r.ref,
        withdrawal: r.withdrawal === null ? null : r.withdrawal.toFixed(2),
        deposit: r.deposit === null ? null : r.deposit.toFixed(2),
        balance: r.balance.toFixed(2),
      })),
    },
    null,
    2,
  ),
);
console.log(`wrote ${rows.length} rows to ${outDir}`);
