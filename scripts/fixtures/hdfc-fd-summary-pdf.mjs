// Generates fixtures/hdfc/hdfc_fd_summary_like.pdf: the layout of HDFC NetBanking's "Fixed Deposit
// Summary" (one row per live deposit; two-line header; branch, holder name and dates wrap onto a
// second line; a Total line). All data synthetic.
//
//   node scripts/fixtures/hdfc-fd-summary-pdf.mjs
import { createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "..", "fixtures", "hdfc", "hdfc_fd_summary_like.pdf");
const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: "Fixed Deposit Summary" } });
doc.pipe(createWriteStream(out));
const t = (s, x, y, size = 8) => doc.font("Helvetica").fontSize(size).text(s, x, y, { lineBreak: false });
t("Name:", 28, 71.5);
t("A N OTHER", 85, 71.5);
t("Address:", 28, 80.8);
t("12 SOME STREET", 85, 80.8);
t("CITY", 85, 90.2);
t("Fixed Deposit Summary", 241, 148.8, 10);
const hdr = [["Sr.", 35], ["Account No.", 60], ["Branch", 149], ["Name", 265], ["CCY", 345], ["Principal", 378], ["Maturity", 429], ["Maturity", 475], ["Rate of", 516], ["Deposit", 554]];
for (const [s, x] of hdr) t(s, x, 168.3);
for (const [s, x] of [["No", 34], ["Amount", 379], ["Amount", 430], ["Date", 481], ["Interest", 514], ["Start Date", 548]]) t(s, x, 182.4);
const rows = [
  ["1", "50300077777777", "SOMEWHERE", "A N OTHER(Sole", "INR", "50000.00", "61563.00", "01 Apr", "7.00", "01 Apr", "2019", "2016"],
  ["2", "50300012345678", "SOMEWHERE", "A N OTHER(Sole", "INR", "25000.00", "31252.00", "01 Mar", "6.00", "01 Jun", "2021", "2017"],
  ["3", "50300099999999", "ELSEWHERE", "A N OTHER(Sole", "INR", "75000.00", "85322.00", "01 Jan", "6.50", "01 Jan", "2019", "2017"],
];
let y = 197.6;
for (const r of rows) {
  const xs = [38, 53, 122, 217, 347, 379, 430, 480, 522, 557];
  r.slice(0, 10).forEach((v, i) => t(v, xs[i], y));
  t("BRANCH", 145, y + 14);
  t("Owner),", 262, y + 14);
  t(r[10], 482, y + 14);
  t(r[11], 559, y + 14);
  y += 29.2;
}
t("Total", 342, y);
t("132,000.00", 376, y);
t("158,378.00", 427, y);
t("INR", 347, y + 14);
t("Disclaimers", 28, y + 42);
t("* The principal amount provided in the summary table above is dynamic.", 28, y + 56);
doc.end();
console.log(`wrote ${out}`);
