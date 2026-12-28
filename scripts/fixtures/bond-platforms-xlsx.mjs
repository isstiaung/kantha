// Synthetic Stable Bonds investment report and Wint Wealth investment summary, laid out as the real exports are (2026-10).
// No real names, numbers or holdings. Run: node scripts/fixtures/bond-platforms-xlsx.mjs
import { writeFileSync } from "node:fs";
import XLSX from "xlsx";

const stable = [
  ["Stable Bonds"], [], ["CONSOLIDATED INVESTMENT REPORT"], [],
  ["Name", "Sample Investor"], ["Phone No", "+910000000000"], ["Email", "sample@example.com"], ["Demat Account", "-"], ["PAN", "AAAAA0000A"],
  ["Period", "2025-04-01 to 2026-03-31"], ["Generated At", "2026-11-08 11:20"], [],
  ["TRANSACTIONS SUMMARY"], ["Buy Transactions"],
  ["Date", "ISIN", "Bond Name", "Demat Account No", "Transaction Type", "Quantity (Units)", "YTM (%)", "Invested Amount (INR)", "Accrued at Buy (INR)", "Total Value (INR)", "Price / Unit (INR)", "Face Value (INR)", "Acquisition Cost (INR)"],
  ["19 Nov 2025", "INE000S07011", "Sample Lending Private Limited", "1200000000000001", "Buy", 1, 11.9, 97959.15, 318.65, 97640.5, 97640.5, 100000, -2359.5],
  ["23 July 2025", "INE000T07012", "Sample Finserv Limited", "1200000000000001", "Buy", 14, 12.4, 138439.84, 241.08, 138198.76, 9871.34, 10000, -1801.24],
  ["Total", "", "", "", "", 15, "", 236398.99],
  [], ["Sell Transactions"],
  ["Date", "ISIN", "Bond Name", "Transaction Type", "Quantity (Units)", "Price / Unit (INR)", "Total Value (INR)", "Face Value (INR)"],
  ["20 January 2026", "INE000T07012", "Sample Finserv Limited", "Sell", 3, 10050, 30150, 10000],
  ["Total", "", "", "", 3, "", 30150],
  [],
  ["PAYOUT SUMMARY"],
  ["Date", "Bond Name", "ISIN Code", "Units", "Principal Repaid (INR)", "Interest before TDS (INR)", "Interest after TDS (INR)", "TDS Deducted (INR)"],
  ["2025-08-20", "Sample Finserv Limited", "INE000T07012", 14, 0, 1342, 1208, 134],
  ["2025-12-16", "Sample Lending Private Limited", "INE000S07011", 1, 40000, 1016, 914, 102],
  ["Total", "", "", 15, 40000, 2358, 2122, 236],
  [], ["HOW TO READ THIS REPORT"],
];

const wint = [
  [], ["", "", "", "", "CONSOLIDATED INVESTMENT REPORT WINT WEALTH"], ["Name", "Sample Investor"], ["Phone Number", "0000000000"], ["Email", "sample@example.com"], [],
  ["", "", "", "", "INVESTMENT SUMMARY (1/04/2024 - 31/03/2025)"],
  ["Bond Name", "ISIN", "No. Of Units", "Invested Amount", "Face Value", "Acquisition Cost*", "Date of Investment", "Maturity Date", "XIRR", "Frequency of Interest Payment", "Frequency Of Principal Repayment"],
  ["Sample Capital", "INE000U07013", 4, 40212.36, 40000, 212.36, "24/02/2025", "11/09/2026", "10.80%", "Monthly", "At Maturity"],
  ["Sample Microfinance", "INE000V07014", 9, 91367.54, 90000, 1367.54, "03/03/2025", "19/02/2026", "11.35%", "Quarterly", "Quarterly"],
  ["", "Total: ", 13, 131579.9, 130000, 1579.9],
  [],
  ["", "", "", "", "INVESTMENT SUMMARY (1/04/2026 - 08/11/2026)"],
  ["Bond Name", "ISIN", "No. Of Units", "Invested Amount", "Face Value", "Acquisition Cost*", "Date of Investment", "Maturity Date", "XIRR", "Frequency of Interest Payment", "Frequency Of Principal Repayment"],
  ["Sample Wealth Finance MLD", "INE000W07015", 3, 311482.7, 300000, 11482.7, "17/08/2026", "22/05/2030", "12.10%", "At Maturity", "At Maturity"],
  ["", "Total: ", 3, 311482.7, 300000, 11482.7],
  [], ["Date of report generation:", "08/11/2026"], [], ["*Acquisition Cost: ", "When you purchase a bond, the price includes accrued interest."],
];

for (const [name, sheet, rows] of [["stable_bonds_like.xlsx", "Investment Report", stable], ["wint_like.xlsx", "Investment Summary Report", wint]]) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), sheet);
  writeFileSync(`fixtures/fixedincome/${name}`, XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
  console.log(`wrote fixtures/fixedincome/${name}`);
}
