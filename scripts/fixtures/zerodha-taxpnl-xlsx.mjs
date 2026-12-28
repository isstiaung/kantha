// Generates fixtures/zerodha/taxpnl_like.xlsx (+ .expected.json): a Zerodha Console
// "Tax P&L" workbook look-alike for FY 2024-25. Eleven sheets in Console's order, each
// opening with the client block, with the blank spacer rows the real export has. Only the
// charges tables, the dated "Other Debits and Credits", "Ledger Balances" and
// "Dividends & Interest" are read by the parser; the rest is here so the tests prove it
// is ignored. All data is synthetic.
//
//   node scripts/fixtures/zerodha-taxpnl-xlsx.mjs

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as XLSX from "xlsx";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "zerodha");

const FROM = "2024-04-01";
const TO = "2025-03-31";
const CLIENT = [
  ["Client ID", "AB1234"],
  ["Client Name", "SAMPLE PERSON"],
  ["PAN", "ABCDE1234F"],
];

// ---------------------------------------------------------------------------
// Source tables (what the workbook says) — the expected JSON is derived from these.

// Equity segment charges: [head, amount]. Zero heads must be skipped by the parser.
const EQUITY_CHARGES = [
  ["Brokerage - Z", 0.41],
  ["Clearing Charges - Z", 0],
  ["Central GST - Z", 0],
  ["Integrated GST - Z", 11.274],
  ["SEBI Turnover Fees - Z", 1.9238],
  ["Stamp Duty - Z", 87],
  ["Exchange Transaction Charges - Z", 58.3162],
  ["State GST - Z", 0],
  ["Securities Transaction Tax - Z", 965],
  ["IPFT", 0.8127],
];
const TAX_HEAD_RE = /\bgst\b|stamp duty|securities transaction tax|\bstt\b|\btax\b/i;

// Dated "Other Debits and Credits": segment → [particulars, posting date, debit, credit].
// The Equity net (debits − credits) must equal the segment sheet's "Other Credits & Debits" line.
const OTHER = {
  Equity: [
    ["AMC for Demat Account for 01-04-2024 to 30-06-2024", "2024-04-02", 88.5, 0],
    ["DP Charges for Sale of SAMPLECO on 15/05/2024", "2024-05-16", 15.93, 0],
    ["Delayed payment charges for May - 2024", "2024-06-03", 3.17, 0],
    ["AMC for Demat Account for 01-07-2024 to 30-09-2024", "2024-07-02", 88.5, 0],
    ["Being fee for smallcase", "2024-08-26", 42, 0],
    ["Brokerage reversal for order 2400000000000007", "2024-09-02", 0, 20],
    ["AMC for Demat Account for 01-10-2024 to 31-12-2024", "2024-10-02", 88.5, 0],
  ],
  "Mutual Funds": [["Coin subscription charges with GST", "2024-06-12", 59, 0]],
  "F&O": [],
  Currency: [],
  Commodity: [],
};

// [symbol, isin, ex-date, quantity, per share, net amount]
const DIVIDENDS = [
  ["SAMPLECO", "INE000A01001", "2024-05-28", 7, 12, 84],
  ["DEMOTECH", "INE000B01002", "2024-06-07", 10, 14.5, 145],
  ["SAMPLECO", "INE000A01001", "2024-08-29", 7, 33.5, 234.5],
  ["OILCO", "INE000C01003", "2024-09-03", 3, 1.75, 5.25],
  ["OILCO", "INE000C01003", "2025-02-25", 100, 3.4, 340],
];
// [symbol, isin, record date, quantity, per unit, net amount]. The last row's net amount is
// deliberately not quantity × per-unit (50 × 3.5 = 175): the parser must take the amount
// column as reported, not recompute it.
const INTEREST = [
  ["SGBSMPL30", "IN0020000001", "2024-06-26", 10, 67.5125, 675.13],
  ["985SMPL27", "INE000B07001", "2024-09-13", 14, 83.72, 1172.08],
  ["700GS2031", "IN0020000002", "2025-02-13", 50, 3.5, 175.22],
];

const LEDGER = { opening: -50.255, closing: -20.5055 };

// ---------------------------------------------------------------------------
// Exact sums (every figure has ≤ 4 decimals; no float accumulation).

const SCALE = 10000;
const fixed = (n) => (n / SCALE).toFixed(4).replace(/\.?0+$/, "");
const sum = (values) => fixed(values.reduce((acc, v) => acc + Math.round(v * SCALE), 0));

const otherNet = Object.fromEntries(Object.entries(OTHER).map(([seg, rows]) => [seg, sum(rows.map(([, , dr, cr]) => dr - cr))]));
const dividendTotal = sum(DIVIDENDS.map((r) => r[5]));
const interestTotal = sum(INTEREST.map((r) => r[5]));

// ---------------------------------------------------------------------------
// Sheets

const periodTitle = (what) => [`${what} from ${FROM} to ${TO}`];

const tradewise = [
  ["View Zerodha's guide on using tax reports for filing."],
  ...CLIENT,
  periodTitle("Tradewise Exits"),
  [],
  ["Capital Gains breakup", "Equity"],
  ["STCG before July 23, 2024", 1234.5],
  ["STCG after July 23, 2024", 2345.6],
  ["LTCG before July 23, 2024", 0],
  ["LTCG after July 23, 2024", 3456.7],
];
const TRADEWISE_HEADER = ["Symbol", "ISIN", "Entry Date", "Exit Date", "Quantity", "Buy Value", "Sell Value", "Profit", "Period of Holding", "Fair Market Value", "Taxable Profit", "Turnover", "Brokerage", "Exchange Transaction Charges", "IPFT", "SEBI Charges", "CGST", "SGST", "IGST", "Stamp Duty", "STT"];
const tradewiseRow = (sym, isin, entry, exit, qty, buy, sell, days) => [sym, isin, entry, exit, qty, buy, sell, sell - buy, days, 0, sell - buy, buy + sell, 0.1, 0.5, 0.01, 0.02, 0, 0, 0.1, 1, 10];
tradewise.push(
  ["Equity - Intraday"],
  TRADEWISE_HEADER,
  tradewiseRow("DEMOTECH", "INE000B01002", "2024-07-02", "2024-07-02", 5, 2500, 2520, 0),
  ["Equity - Short Term"],
  TRADEWISE_HEADER,
  tradewiseRow("SAMPLECO", "INE000A01001", "2024-04-10", "2024-05-15", 3, 3000, 3600, 35),
  tradewiseRow("OILCO", "INE000C01003", "2024-09-02", "2025-01-20", 20, 5000, 5400, 140),
  ["Equity - Long Term"],
  TRADEWISE_HEADER,
  tradewiseRow("SAMPLECO", "INE000A01001", "2022-03-01", "2024-11-05", 6, 4800, 8400, 980),
);

const PNL_HEADER = ["Symbol", "Quantity", "Buy Value", "Sell Value", "Realized P&L"];

const equity = [
  ...CLIENT,
  periodTitle("Taxpnl Statement for Equity"),
  ["Realized Profit Breakdown"],
  ["Equity Intraday/Speculative profit", 0],
  ["Equity Short Term profit", 5000.25],
  ["Equity Long Term profit", 12000.5],
  ["Turnover Breakdown"],
  ["Intraday/Speculative turnover", 0],
  [],
  ["Charges"],
  [],
  ["Account Head", "Amount"],
  ...EQUITY_CHARGES,
  [],
  [],
  ["Other Charges"],
  ["Other Credits & Debits", -Number(otherNet.Equity)],
  [],
  ["Equity Intraday"],
  PNL_HEADER,
  ["Equity Short Term"],
  PNL_HEADER,
  ["SAMPLECO", 3, 3000, 3600, 600],
  ["OILCO", 20, 5000, 5400, 400],
  ["Equity Long Term"],
  PNL_HEADER,
  ["SAMPLECO", 6, 4800, 8400, 3600],
  ["DEMOTECH", 10, 9000, 17400, 8400],
];

const mutualFunds = [
  ...CLIENT,
  periodTitle("Taxpnl Statement for Mutual Funds"),
  ["Realized Profit Breakdown"],
  ["Debt Short Term profit", 100.5],
  ["Equity Long Term profit", 2000],
  [],
  ["Charges"],
  [],
  ["Account Head", "Amount"],
  [],
  ["Other Charges"],
  ["Other Credits & Debits", -Number(otherNet["Mutual Funds"])],
  ["Equity Long Term"],
  PNL_HEADER,
  ["SAMPLE INDEX FUND - DIRECT PLAN", 100.5, 10000, 12000, 2000],
];

const derivative = (segment, chargeHeads) => [
  ...CLIENT,
  periodTitle(`Taxpnl Statement for ${segment}`),
  ["Realized Profit Breakdown"],
  ["Options Realized Profit", 0],
  ["Futures Realized Profit", 0],
  ["Turnover Breakdown"],
  ["Options Turnover", 0],
  ["Futures Turnover", 0],
  [],
  ["Charges"],
  [],
  ["Account Head", "Amount"],
  ...chargeHeads,
  [],
  ["Other Charges"],
  ["Other Credits & Debits", 0],
  ["Options"],
  ["Futures"],
];

const OTHER_HEADER = ["Particulars", "Posting Date", "Debit", "Credit"];
const other = [...CLIENT, periodTitle("Other Debits and Credits for all segments")];
for (const [segment, rows] of Object.entries(OTHER)) other.push([segment], OTHER_HEADER, ...rows);

const OPEN_HEADER = ["Symbol", "Trade Date", "Exchange", "Instrument Type", "Open Quantity", "Average Price", "Previous Closing Price", "Unrealized Profit"];
const openPositions = (rows) => [...CLIENT, OPEN_HEADER, ...rows];
const openClosing = openPositions([
  ["SAMPLECO", "2022-03-01", "NSE", "EQ", 12, 800, 1450.5, 7806],
  ["OILCO", "2025-02-10", "NSE", "EQ", 100, 250, 262.4, 1240],
]);
const openOpening = openPositions([
  ["SAMPLECO", "2022-03-01", "NSE", "EQ", 18, 800, 1100, 5400],
  ["DEMOTECH", "2023-11-20", "NSE", "EQ", 10, 900, 1200, 3000],
]);

const dividends = [
  ...CLIENT,
  periodTitle("Equity Dividends & Debt interest"),
  ["Total Dividend Amount", Number(dividendTotal)],
  ["Total Interest Amount", Number(interestTotal)],
  [],
  ["Quarterly Breakdown", "Net Dividend Amount"],
  ["Upto 15-Jun-2024", 229],
  ["15-Jun-2024 to 15-Sep-2024", 239.75],
  ["15-Sep-2024 to 15-Dec-2024", 0],
  ["15-Dec-2024 to 15-Mar-2025", 340],
  ["15-Mar-2025 to 31-Mar-2025", 0],
  [],
  ["Symbol", "ISIN", "Ex-date", "Quantity", "Dividend Per Share", "Net Dividend Amount"],
  ...DIVIDENDS,
  ["Dividends are credited to your registered bank account within 30–45 days from the ex-date."],
  periodTitle("Interest earned"),
  ["Symbol", "ISIN", "Record Date", "Quantity", "Interest per quantity", "Net Interest amount"],
  ...INTEREST,
  ["Interest amount is credited to your registered bank account within 30 days from the record date."],
];

const ledgerBalances = [
  ...CLIENT,
  periodTitle("Ledger Balances"),
  ["Zerodha"],
  ["Opening Balance", LEDGER.opening],
  ["Closing Balance", LEDGER.closing],
  ["Zerodha Commodities Pvt Ltd"],
  ["Opening Balance", 0],
  ["Closing Balance", 0],
];

const sheets = [
  [`Tradewise Exits from ${FROM}`, tradewise],
  ["Equity and Non Equity", equity],
  ["Mutual Funds", mutualFunds],
  ["F&O", derivative("F&O", [])],
  ["Currency", derivative("Currency", [["Brokerage - Z", 0]])],
  ["Commodity", derivative("Commodity", [])],
  ["Other Debits and Credits", other],
  [`Open Positions as of ${TO}`, openClosing],
  [`Open Positions as of ${FROM}`, openOpening],
  ["Dividends & Interest", dividends],
  ["Ledger Balances", ledgerBalances],
];

const wb = XLSX.utils.book_new();
for (const [name, aoa] of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
writeFileSync(join(outDir, "taxpnl_like.xlsx"), XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));

// ---------------------------------------------------------------------------
// Expected parse

const charges = EQUITY_CHARGES.filter(([, amt]) => amt !== 0).map(([head, amt]) => ({ head, type: TAX_HEAD_RE.test(head) ? "TAX" : "FEE", amount: String(amt) }));
const otherRows = Object.entries(OTHER).flatMap(([segment, rows]) =>
  rows.map(([particulars, date, debit, credit]) => ({ segment, particulars, date, amount: sum([debit - credit]) })),
);
const asStr = (v) => String(v);
const expected = {
  period: { from: FROM, to: TO },
  sheetNames: sheets.map(([name]) => name),
  charges,
  other: otherRows,
  otherNet,
  sums: {
    FEE: sum([...charges.filter((c) => c.type === "FEE").map((c) => Number(c.amount)), ...otherRows.map((r) => Number(r.amount))]),
    TAX: sum(charges.filter((c) => c.type === "TAX").map((c) => Number(c.amount))),
  },
  checkpoints: [
    { date: "2024-03-31", value: asStr(LEDGER.opening) },
    { date: TO, value: asStr(LEDGER.closing) },
  ],
  dividends: DIVIDENDS.map(([symbol, isin, date, quantity, perUnit, amount]) => ({ symbol, isin, date, quantity: asStr(quantity), perUnit: asStr(perUnit), amount: asStr(amount) })),
  interest: INTEREST.map(([symbol, isin, date, quantity, perUnit, amount]) => ({ symbol, isin, date, quantity: asStr(quantity), perUnit: asStr(perUnit), amount: asStr(amount) })),
  totals: { dividend: dividendTotal, interest: interestTotal },
};
writeFileSync(join(outDir, "taxpnl_like.expected.json"), JSON.stringify(expected, null, 2) + "\n");
console.log(`wrote ${sheets.length} sheets: ${charges.length} charge heads, ${otherRows.length} dated lines, FEE ${expected.sums.FEE}, TAX ${expected.sums.TAX}, dividends ${dividendTotal}, interest ${interestTotal}`);
