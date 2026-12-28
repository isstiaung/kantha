// Generates fixtures/zerodha/ledger_like.xlsx (+ .expected.json): a Zerodha
// Console funds statement look-alike. Title block, then the ledger table:
//   particulars | posting_date | cost_center | voucher_type | debit | credit | net_balance
// All data is synthetic.
//
//   node scripts/fixtures/zerodha-ledger-xlsx.mjs

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as XLSX from "xlsx";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "zerodha");

// [particulars, posting_date, cost_center, voucher_type, debit, credit]
const entries = [
  ["Opening Balance", "2024-01-01", "", "", 0, 0],
  ["Funds added using UPI", "2024-01-05", "", "Bank Receipts", 0, 50000],
  ["Net obligation for Equity NSE - 2024-01-08", "2024-01-09", "NSE", "Journal Entry", 21807.42, 0],
  ["Net obligation for Equity NSE - 2024-01-15", "2024-01-16", "NSE", "Journal Entry", 16250.88, 0],
  ["Funds added using Net Banking (SAMPLE BANK)", "2024-02-01", "", "Bank Receipts", 0, 60000],
  ["Net obligation for Equity NSE - 2024-02-02", "2024-02-05", "NSE", "Journal Entry", 24170.13, 0],
  ["Net obligation for Equity NSE - 2024-02-20", "2024-02-21", "NSE", "Journal Entry", 24600.00, 0],
  ["Being payment gateway charges for fund transfer", "2024-02-01", "", "Journal Entry", 9.00, 0],
  ["Net obligation for Equity BSE - 2024-03-11", "2024-03-12", "BSE", "Journal Entry", 0, 7228.12],
  ["DP Charges for Sale of DEMOTECH on 2024-03-11", "2024-03-12", "", "Journal Entry", 15.93, 0],
  ["AMC for Demat Account for the period 01-01-2024 to 31-03-2024", "2024-03-31", "", "Journal Entry", 88.50, 0],
  ["Payout of 10000.00 to bank account XXXX1234", "2024-04-10", "", "Bank Payments", 10000, 0],
  ["Call & Trade charges for 2024-04-25", "2024-04-26", "", "Journal Entry", 59.00, 0],
  ["Brokerage reversal for order 2400000000000007", "2024-04-30", "", "Journal Entry", 0, 20.00],
  ["Dividend received for SAMPLECO", "2024-05-20", "", "Journal Entry", 0, 165.00],
  ["TDS on dividend SAMPLECO", "2024-05-20", "", "Journal Entry", 16.50, 0],
  ["Net obligation for Equity NSE - 2024-05-14", "2024-05-15", "NSE", "Journal Entry", 0, 9032.55],
  ["Quarterly settlement - funds transferred to bank account XXXX1234", "2024-06-07", "", "Bank Payments", 25000, 0],
  ["Delayed payment charges", "2024-06-20", "", "Journal Entry", 12.34, 0],
  ["Bill for Equity settlement 2024-06-28", "2024-06-29", "NSE", "Journal Entry", 2960.00, 0],
];

let bal = 0;
const rows = entries.map(([p, d, cc, vt, dr, cr]) => {
  bal = Math.round((bal - dr + cr) * 100) / 100;
  return { particulars: p, posting_date: d, cost_center: cc, voucher_type: vt, debit: dr, credit: cr, net_balance: bal };
});

const aoa = [
  ["Ledger"],
  ["Client ID", "AB1234"],
  ["Period", "01-01-2024 to 30-06-2024"],
  [],
  ["particulars", "posting_date", "cost_center", "voucher_type", "debit", "credit", "net_balance"],
  ...rows.map((r) => [r.particulars, r.posting_date, r.cost_center, r.voucher_type, r.debit === 0 ? "" : r.debit, r.credit === 0 ? "" : r.credit, r.net_balance]),
];

const ws = XLSX.utils.aoa_to_sheet(aoa);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, "Ledger");
writeFileSync(join(outDir, "ledger_like.xlsx"), XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
writeFileSync(join(outDir, "ledger_like.expected.json"), JSON.stringify({ closingBalance: bal.toFixed(2), closingDate: rows[rows.length - 1].posting_date, rows }, null, 2));
console.log(`wrote ${rows.length} ledger rows, closing balance ${bal}`);
