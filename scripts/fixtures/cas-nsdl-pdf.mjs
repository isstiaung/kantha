// Generates fixtures/cas/nsdl_cas_like.pdf: an NSDL consolidated account statement
// look-alike — holdings snapshot across two demat accounts plus an MF folio
// section. Synthetic ISINs/ids/names.
//
//   node scripts/fixtures/cas-nsdl-pdf.mjs

import { createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "cas");

function inr(n, dp = 2) {
  const [int, frac] = n.toFixed(dp).split(".");
  const last3 = int.slice(-3);
  const rest = int.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + last3 : last3;
  return `${grouped}.${frac}`;
}

const accounts = [
  {
    title: "NSDL Demat Account",
    dp: "IN300001",
    client: "10012345",
    dpName: "SAMPLE DEPOSITORY SERVICES LTD",
    holdings: [
      { isin: "INE123A01016", name: "SAMPLE INDUSTRIES LTD EQ FV 1", qty: 14, price: 1480.0 },
      { isin: "INE456B01024", name: "DEMOTECH LIMITED EQ", qty: 24, price: 870.25 },
      { isin: "INF204KB14I2", name: "NIFTYBEEZ ETF", qty: 60, price: 255.1 },
      { isin: "IN0020230123", name: "SGB 2.50% AUG 2031 SR-V", qty: 4, price: 7120.0 },
    ],
  },
  {
    title: "CDSL Demat Account",
    dp: "12034500",
    client: "00012345",
    dpName: "ANOTHER DP PRIVATE LTD",
    holdings: [{ isin: "INF204KB17I5", name: "GOLDBEEZ ETF", qty: 50, price: 58.4 }],
  },
];
const mfFolios = [
  { folio: "12345678/0", isin: "INF123A01234", name: "Sample Flexi Cap Fund - Direct Plan - Growth", units: 350.512, nav: 125.1234 },
  { folio: "9876543210/11", isin: "INF789C01456", name: "Demo Equity Fund - Regular Plan - IDCW Payout", units: 535.249, nav: 41.9876 },
];

const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: true, info: { Title: "NSDL CAS" } });
doc.pipe(createWriteStream(join(outDir, "nsdl_cas_like.pdf")));
let y = 36;
const F = 7.5;
const P = 10;
const t = (s, x, opts = {}) => doc.text(s, x, y, { lineBreak: false, ...opts });
const line = (s, x = 30, font = "Helvetica", size = F) => {
  doc.font(font).fontSize(size);
  t(s, x);
  y += P;
};
const num = (s, x, w) => doc.text(s, x, y, { width: w, align: "right", lineBreak: false });

line("NSDL CONSOLIDATED ACCOUNT STATEMENT", 30, "Helvetica-Bold", 11);
y += P * 0.5;
line("Statement for the period from 01-Jun-2024 to 30-Jun-2024");
line("SAMPLE INVESTOR");
line("1 SAMPLE APARTMENTS, SAMPLE CITY 000001");
line("PAN: XXXXX1234X");
y += P;
line("Summary of Value of Holdings as on 30-Jun-2024", 30, "Helvetica-Bold", 9);
line("Demat accounts: 2    Mutual fund folios: 2");
y += P;

for (const a of accounts) {
  line(a.title, 30, "Helvetica-Bold", 9);
  line(`DP ID: ${a.dp}   Client ID: ${a.client}   DP Name: ${a.dpName}`);
  doc.font("Helvetica-Bold").fontSize(F);
  t("ISIN", 30);
  t("Security", 110);
  num("Current Bal.", 330, 60);
  num("Free Bal.", 395, 55);
  num("Market Price", 455, 60);
  num("Value (Rs.)", 520, 60);
  y += P;
  doc.font("Helvetica");
  for (const h of a.holdings) {
    t(h.isin, 30);
    t(h.name, 110);
    num(inr(h.qty, 3), 330, 60);
    num(inr(h.qty, 3), 395, 55);
    num(inr(h.price), 455, 60);
    num(inr(h.qty * h.price), 520, 60);
    y += P;
  }
  y += P;
}

line("Mutual Fund Folios (F)", 30, "Helvetica-Bold", 9);
doc.font("Helvetica-Bold").fontSize(F);
t("Folio No", 30);
t("ISIN", 95);
t("Scheme Name", 165);
num("Units", 380, 60);
num("NAV", 445, 60);
num("Value (Rs.)", 510, 70);
y += P;
doc.font("Helvetica");
for (const m of mfFolios) {
  t(m.folio, 30);
  t(m.isin, 95);
  t(m.name, 165);
  num(inr(m.units, 3), 380, 60);
  num(inr(m.nav, 4), 445, 60);
  num(inr(m.units * m.nav), 510, 70);
  y += P;
}
y += P * 2;
line("This is a computer generated statement. Invented sample — no real data.", 30, "Helvetica", 6);
doc.end();
console.log(`wrote nsdl_cas_like.pdf with ${accounts.reduce((n, a) => n + a.holdings.length, 0) + mfFolios.length} holdings`);
