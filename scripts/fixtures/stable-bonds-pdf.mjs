// Generates fixtures/fixedincome/stable_bonds_like.pdf: the Stable Bonds consolidated investment report as the PDF it has been
// since late 2026 (fitted 2026-12), carrying the same report as fixtures/fixedincome/stable_bonds_like.xlsx so the two
// are read to the same rows. Synthetic names, ISINs, numbers and amounts. Its traps:
//   - the buys' header is three lines, and a bond's name wraps above and below its row;
//   - a "Total" line under the buys (units, a dash, invested amount, a dash);
//   - the payouts run over the page under a repeated header;
//   - figures with thousands separators and a negative acquisition cost.
// The sale row follows its header's columns.
//
//   node scripts/fixtures/stable-bonds-pdf.mjs

import { createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "..", "fixtures", "fixedincome", "stable_bonds_like.pdf");

const doc = new PDFDocument({ size: [842, 595], margin: 0, autoFirstPage: false, info: { Title: "Consolidated investment report" } });
doc.pipe(createWriteStream(out));
doc.font("Helvetica").fontSize(7);
/** One printed line: [x, text] pairs at baseline y. */
const at = (y, ...cells) => {
  for (const [x, s] of cells) doc.text(s, x, y, { lineBreak: false });
};
const payoutHeader = (y) =>
  at(y, [47, "Date"], [147, "Bond Name"], [269, "ISIN Code"], [335, "Units"], [377, "Principal Repaid (INR)"], [491, "Interest before TDS (INR)"], [616, "Interest after TDS (INR)"], [732, "TDS Deducted (INR)"]);
const payout = (y, date, name, isin, units, principal, before, after, tds) => at(y, [25, date], [95, name], [253, isin], [349, units], [455, principal], [572, before], [689, after], [797, tds]);

doc.addPage();
at(45, [248, "CONSOLIDATED INVESTMENT REPORT"]);
at(70, [20, "Name:"], [50, "Sample Investor"]);
at(81, [20, "Phone No:"], [60, "+910000000000"]);
at(93, [20, "Email:"], [50, "sample@example.com"]);
at(104, [20, "PAN:"], [50, "AAAAA0000A"]);
at(116, [20, "Period:"], [50, "Apr 01, 2025 to Mar 31, 2026"]);
at(127, [20, "Report Generation Date:"], [115, "Dec 05, 2026"]);
at(152, [347, "TRANSACTIONS SUMMARY"]);
at(179, [232, "Demat Account"], [311, "Transaction"], [375, "Quantity"], [426, "YTM"], [469, "Invested"], [529, "Accrued at"], [587, "Total Value"], [645, "Price / Unit"], [702, "Face Value"], [765, "Acquisition"]);
at(185, [41, "Date"], [104, "ISIN"], [160, "Bond Name"]);
at(190, [256, "No"], [324, "Type"], [379, "(Units)"], [429, "(%)"], [460, "Amount (INR)"], [531, "Buy (INR)"], [599, "(INR)"], [657, "(INR)"], [714, "(INR)"], [768, "Cost (INR)"]);
at(209, [149, "Sample Lending"]);
at(214, [25, "Nov 19, 2025"], [83, "INE000S07011"], [226, "1200000000000001"], [307, "Buy"], [408, "1"], [427, "11.90"], [479, "97,959.15"], [550, "318.65"], [598, "97,640.50"], [654, "97,640.50"], [708, "100,000.00"], [783, "-2,359.50"]);
at(220, [149, "Private Limited"]);
at(238, [149, "Sample Finserv"]);
at(244, [25, "Jul 23, 2025"], [83, "INE000T07012"], [226, "1200000000000001"], [307, "Buy"], [404, "14"], [427, "12.40"], [474, "138,439.84"], [550, "241.08"], [593, "138,198.76"], [658, "9,871.34"], [712, "10,000.00"], [783, "-1,801.24"]);
at(250, [149, "Limited"]);
at(268, [25, "Total"], [404, "15"], [439, "—"], [474, "236,398.99"], [524, "—"]);
at(298, [35, "Date"], [80, "ISIN"], [133, "Bond Name"], [233, "Transaction Type"], [360, "Quantity (Units)"], [479, "Price / Unit (INR)"], [603, "Total Value (INR)"], [728, "Face Value (INR)"]);
at(316, [25, "Jan 20, 2026"], [80, "INE000T07012"], [133, "Sample Finserv Limited"], [250, "Sell"], [385, "3"], [495, "10,050.00"], [615, "30,150.00"], [740, "10,000.00"]);
at(334, [25, "Total"], [385, "3"], [615, "30,150.00"]);
at(363, [368, "PAYOUT SUMMARY"]);
payoutHeader(389);
payout(408, "Aug 20, 2025", "Sample Finserv Limited", "INE000T07012", "14", "0.00", "1,342.00", "1,208.00", "134.00");

doc.addPage();
payoutHeader(42);
payout(61, "Dec 16, 2025", "Sample Lending Private Limited", "INE000S07011", "1", "40,000.00", "1,016.00", "914.00", "102.00");
at(79, [25, "Total"], [349, "15"], [430, "40,000.00"], [561, "2,358.00"], [678, "2,122.00"], [786, "236.00"]);
at(106, [20, "HOW TO READ THIS REPORT"]);
at(123, [20, "Accrued at Buy:"], [84, "interest that had built up on the bond before you bought it."]);
at(202, [20, "Disclaimer:"], [65, "The data reflects transactions executed on the Stable Bonds platform only."]);
at(273, [392, "stablebonds.in"]);
doc.end();
console.log(`wrote ${out}`);
