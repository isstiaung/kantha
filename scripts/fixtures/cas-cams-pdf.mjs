// Generates fixtures/cas/cams_cas_like.pdf, an encrypted twin, and
// cams_cas_like.expected.json. Mimics a CAMS/KFintech detailed consolidated
// account statement: summary page, folio blocks with a scheme header carrying the
// AMFI code + ISIN, opening/closing unit balances, dated transaction lines with
// Amount / Units / Price / Unit Balance columns, stamp-duty and STT lines, a
// redemption, a switch pair, an IDCW payout. Two folios, three schemes, 23 lines.
// All data is synthetic.
//
//   node scripts/fixtures/cas-cams-pdf.mjs

import { createWriteStream, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "cas");
const PASSWORD = "SAMPL1234E";

/** Indian grouping: 12,34,567.89; negatives in parentheses as CAMS prints them. */
function inr(n, dp = 2) {
  const neg = n < 0;
  const [int, frac] = Math.abs(n).toFixed(dp).split(".");
  const last3 = int.slice(-3);
  const rest = int.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + last3 : last3;
  const s = frac !== undefined ? `${grouped}.${frac}` : grouped;
  return neg ? `(${s})` : s;
}

/** Build a scheme's transaction list from compact specs; computes units and the running unit balance. */
function scheme(spec) {
  let balanceMilli = 0; // units in thousandths to avoid float drift
  const txns = [];
  for (const t of spec.txns) {
    if (t.kind === "tax" || t.kind === "div") {
      // Amount-only lines: stamp duty / STT (tax) and IDCW payout (income) carry no units.
      txns.push({ date: t.date, description: t.description, amount: t.amount, units: null, nav: null, balance: null });
      continue;
    }
    const sign = t.kind === "out" ? -1 : 1;
    const unitsMilli = Math.round((Math.abs(t.amount) / t.nav) * 1000) * sign;
    balanceMilli += unitsMilli;
    txns.push({ date: t.date, description: t.description, amount: sign * Math.abs(t.amount), units: unitsMilli / 1000, nav: t.nav, balance: balanceMilli / 1000 });
  }
  const closingUnits = balanceMilli / 1000;
  const valuation = Math.round(closingUnits * spec.closingNav * 100) / 100;
  return { ...spec, txns, closingUnits, valuation };
}

const sipDates = ["05-Jan-2024", "05-Feb-2024", "05-Mar-2024", "05-Apr-2024", "06-May-2024", "05-Jun-2024"];
const sipNavs = [110.8, 115.05, 119.06, 123.0, 127.8, 128.6];

const folios = [
  {
    amc: "Sample AMC Mutual Fund",
    folio: "12345678 / 0",
    pan: "XXXXX1234X",
    schemes: [
      scheme({
        amfi: "101TSDG",
        isin: "INF123A01234",
        name: "Sample Flexi Cap Fund - Direct Plan - Growth",
        advisor: "DIRECT",
        registrar: "CAMS",
        closingNav: 125.1234,
        closingDate: "30-Jun-2024",
        txns: [
          ...sipDates.flatMap((d, i) => [
            { kind: "in", date: d, description: i === 0 ? "Purchase - SIP" : `Systematic Investment (${i + 1}) - Instalment ${i + 1} of 36`, amount: 4999.75, nav: sipNavs[i] },
            { kind: "tax", date: d, description: "*** Stamp Duty ***", amount: 0.25 },
          ]),
          { kind: "in", date: "20-Jun-2024", description: "Switch In - From Sample Liquid Fund - Direct Plan - Growth", amount: 9999.5, nav: 125.196 },
          { kind: "tax", date: "20-Jun-2024", description: "*** Stamp Duty ***", amount: 0.5 },
        ],
      }),
      scheme({
        amfi: "118ABCD",
        isin: "INF456B01987",
        name: "Sample Liquid Fund - Direct Plan - Growth",
        advisor: "DIRECT",
        registrar: "CAMS",
        closingNav: 2540.1122,
        closingDate: "30-Jun-2024",
        txns: [
          { kind: "in", date: "10-Feb-2024", description: "Purchase", amount: 49997.5, nav: 2515.6 },
          { kind: "tax", date: "10-Feb-2024", description: "*** Stamp Duty ***", amount: 2.5 },
          { kind: "out", date: "15-May-2024", description: "Redemption", amount: 20000.0, nav: 2527.8 },
          { kind: "out", date: "20-Jun-2024", description: "Switch Out - To Sample Flexi Cap Fund - Direct Plan - Growth", amount: 10000.0, nav: 2538.4 },
        ],
      }),
    ],
  },
  {
    amc: "Demo Asset Management Mutual Fund",
    folio: "9876543210 / 11",
    pan: "XXXXX1234X",
    schemes: [
      scheme({
        amfi: "100ABC",
        isin: "INF789C01456",
        name: "Demo Equity Fund - Regular Plan - IDCW Payout",
        advisor: "ARN-12345",
        registrar: "KFINTECH",
        closingNav: 41.9876,
        closingDate: "30-Jun-2024",
        txns: [
          { kind: "in", date: "05-Mar-2024", description: "Purchase", amount: 24998.75, nav: 38.12 },
          { kind: "tax", date: "05-Mar-2024", description: "*** Stamp Duty ***", amount: 1.25 },
          { kind: "div", date: "28-Mar-2024", description: "IDCW Payout @ Rs 2.00 per unit", amount: 1311.4 },
          { kind: "out", date: "15-Jun-2024", description: "Redemption - less STT", amount: 5000.0, nav: 41.5 },
          { kind: "tax", date: "15-Jun-2024", description: "*** STT Paid ***", amount: 0.05 },
        ],
      }),
    ],
  },
];
// ---------------------------------------------------------------------------
// Layout

const FONT = 7.5;
const PITCH = 10;
const X = { date: 30, desc: 92, amount: 300, units: 380, price: 450, balance: 520 };
const W = { amount: 70, units: 60, price: 60, balance: 55 };
const PAGE_H = 841.89;
const BOTTOM = 70;

function build(path, encrypt) {
  const doc = new PDFDocument({
    size: "A4",
    margin: 0,
    autoFirstPage: false,
    pdfVersion: "1.7",
    ...(encrypt ? { userPassword: PASSWORD, ownerPassword: "owner-" + PASSWORD, permissions: { printing: "highResolution", copying: true } } : {}),
    info: { Title: "Consolidated Account Statement" },
  });
  doc.pipe(createWriteStream(path));
  let pageNo = 0;
  let y = 0;

  const t = (s, x, opts = {}) => doc.text(s, x, y, { lineBreak: false, ...opts });
  const num = (s, key) => doc.text(s, X[key], y, { width: W[key], align: "right", lineBreak: false });
  const line = (s, x = 30, font = "Helvetica", size = FONT) => {
    doc.font(font).fontSize(size);
    t(s, x);
    y += PITCH;
  };

  const pageHeader = () => {
    pageNo++;
    doc.addPage();
    y = 36;
    doc.font("Helvetica-Bold").fontSize(11).text("Consolidated Account Statement", 30, y, { lineBreak: false });
    doc.font("Helvetica").fontSize(FONT).text(`Page ${pageNo} of 2`, 520, y + 2, { lineBreak: false });
    y += PITCH * 1.8;
    line("01-Jan-2024 To 30-Jun-2024");
    y += PITCH * 0.5;
  };
  const pageFooter = () => {
    doc.font("Helvetica").fontSize(6).text("This statement is generated from the records of the registrars. Invented sample — no real data.", 30, PAGE_H - 36, { lineBreak: false });
  };
  const ensure = (n) => {
    if (y + n * PITCH > PAGE_H - BOTTOM) {
      pageFooter();
      pageHeader();
    }
  };

  pageHeader();
  line("Email Id: sample.investor@example.com");
  line("SAMPLE INVESTOR", 30, "Helvetica-Bold");
  line("FLAT 4B, SOME APARTMENTS, 12TH CROSS, SOME LAYOUT");
  line("SAMPLE CITY 000001, SAMPLE STATE, INDIA");
  line("Mobile: +91XXXXXX7890");
  y += PITCH;
  line("PORTFOLIO SUMMARY", 30, "Helvetica-Bold", 9);
  doc.font("Helvetica-Bold").fontSize(FONT);
  t("Mutual Fund", 30);
  num("Cost Value", "price");
  num("Market Value", "balance");
  y += PITCH;
  doc.font("Helvetica");
  for (const f of folios) {
    const cost = f.schemes.reduce((n, s) => n + s.txns.reduce((m, x) => m + (x.units !== null && x.amount > 0 ? x.amount : 0), 0), 0);
    const mv = f.schemes.reduce((n, s) => n + s.valuation, 0);
    t(f.amc, 30);
    num(inr(cost), "price");
    num(inr(mv), "balance");
    y += PITCH;
  }
  y += PITCH * 1.5;

  folios.forEach((f, fi) => {
    if (fi > 0) {
      pageFooter();
      pageHeader();
    }
    line(f.amc, 30, "Helvetica-Bold", 8.5);
    line(`Folio No: ${f.folio}        PAN: ${f.pan}   KYC: OK   PAN: OK`);
    for (const s of f.schemes) {
      ensure(6);
      line(`${s.amfi}-${s.isin}-${s.name} (Advisor: ${s.advisor}) Registrar : ${s.registrar}`, 30, "Helvetica-Bold");
      line("Nominee 1: SAMPLE NOMINEE");
      line("Opening Unit Balance: 0.000");
      doc.font("Helvetica-Bold").fontSize(FONT);
      t("Date", X.date);
      t("Transaction", X.desc);
      num("Amount (INR)", "amount");
      num("Units", "units");
      num("Price (INR)", "price");
      num("Unit Balance", "balance");
      y += PITCH;
      doc.font("Helvetica");
      for (const x of s.txns) {
        ensure(1);
        t(x.date, X.date);
        t(x.description, X.desc);
        num(inr(x.amount), "amount");
        if (x.units !== null) {
          num(inr(x.units, 3), "units");
          num(inr(x.nav, 4), "price");
          num(inr(x.balance, 3), "balance");
        }
        y += PITCH;
      }
      ensure(2);
      doc.font("Helvetica-Bold");
      t(`Closing Unit Balance: ${inr(s.closingUnits, 3)}`, X.date);
      t(`NAV on ${s.closingDate}: INR ${inr(s.closingNav, 4)}`, 250);
      t(`Valuation on ${s.closingDate}: INR ${inr(s.valuation)}`, 400);
      y += PITCH * 1.8;
      doc.font("Helvetica");
    }
  });
  pageFooter();
  doc.end();
}

build(join(outDir, "cams_cas_like.pdf"), false);
build(join(outDir, "cams_cas_like_encrypted.pdf"), true);

const expected = {
  password: PASSWORD,
  periodEnd: "2024-06-30",
  folios: folios.map((f) => ({
    folio: f.folio.replace(/\s+/g, ""),
    schemes: f.schemes.map((s) => ({
      isin: s.isin,
      name: s.name,
      amfi: s.amfi,
      registrar: s.registrar,
      closingUnits: s.closingUnits.toFixed(3),
      closingNav: s.closingNav.toFixed(4),
      valuation: s.valuation.toFixed(2),
      txns: s.txns.map((x) => ({
        date: x.date,
        description: x.description,
        amount: x.amount.toFixed(2),
        units: x.units === null ? null : x.units.toFixed(3),
        nav: x.nav === null ? null : x.nav.toFixed(4),
        balance: x.balance === null ? null : x.balance.toFixed(3),
      })),
    })),
  })),
};
writeFileSync(join(outDir, "cams_cas_like.expected.json"), JSON.stringify(expected, null, 2));
console.log(`wrote ${folios.reduce((n, f) => n + f.schemes.reduce((m, s) => m + s.txns.length, 0), 0)} transaction lines to ${outDir}`);
