// Generates fixtures/cas/cdsl_cas_like.pdf: a CDSL-issued consolidated account statement laid out as CDSL prints it,
// with every trap that layout has. Synthetic names, ISINs, ids and amounts.
//   - a summary naming each demat account's participant (two depositories) and the fund folios;
//   - a transactions table whose ISIN lines carry opening and closing balances (not holdings);
//   - a holdings table whose names wrap above and below the ISIN line (one with "VALUE" in it), running over a page break
//     with its header repeated under the page furniture and the holder's name;
//   - an ELSS whose free balance differs from its current balance, and an "(Other Details)" lock-in table;
//   - a bonds table whose name and coupon column carry the coupon rate;
//   - a TER table listing a fund no longer held;
//   - an NSDL holdings table whose current balance sits on the line above the ISIN;
//   - a fund folio table (scheme name left of the ISIN).
//
//   node scripts/fixtures/cas-cdsl-pdf.mjs

import { createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "..", "fixtures", "cas", "cdsl_cas_like.pdf");

const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false, info: { Title: "CDSL CAS" } });
doc.pipe(createWriteStream(out));
doc.font("Helvetica").fontSize(6.5);
/** One printed line: [x, text] pairs at baseline y. */
const at = (y, ...cells) => {
  for (const [x, s] of cells) doc.text(s, x, y, { lineBreak: false });
};
const furniture = (page) => {
  at(33, [209, "Central Depository Services (India) Limited"]);
  at(63, [209, "A Wing, 25th Floor, Marathon Futurex, N M Joshi Marg,"]);
  at(104, [86, "CONSOLIDATED ACCOUNT STATEMENT (CAS) FOR SECURITIES HELD IN DEMAT"]);
  at(118, [174, "FORM AND INVESTMENTS IN MUTUAL FUNDS"]);
  at(139, [36, "Summary of"], [189, "CDSL DEMAT"], [269, "NSDL DEMAT"]);
  at(169, [25, "SAMPLE INVESTOR NAME"]);
  at(827, [500, `Page ${page} of 6`]);
};
const holdingsHeader = (y0) => {
  at(y0, [485, "Market"]);
  at(y0 + 4, [385, "Pledge"]);
  at(y0 + 9, [251, "Current"], [300, "Frozen"], [340, "Pledge"], [486, "Price /"]);
  at(y0 + 13, [51, "ISIN"], [152, "Security"], [387, "Setup"], [432, "Free Bal"], [533, "Value (`)"]);
  at(y0 + 18, [260, "Bal"], [308, "Bal"], [348, "Bal"], [490, "Face"]);
  at(y0 + 22, [393, "Bal"]);
  at(y0 + 27, [488, "Value"]);
};

// page 1: the summary
doc.addPage();
furniture(1);
at(277, [164, "Statement for the period from 01-Mar-2025 to 31-Mar-2025"]);
at(331, [25, "Your Demat Account and Mutual Fund Folios"]);
at(338, [25, "In the single name of"]);
at(373, [40, "Account Type"], [190, "Account Details"], [356, "No. of ISINs/ Schemes"], [508, "Value in `"]);
at(403, [125, "ALPHA BROKING LIMITED"]);
at(408, [25, "CDSL Demat Account"], [400, "4"], [522, "3,07,155.17"]);
at(412, [125, "DP Id: 12000000 Client Id :00000001"]);
at(433, [125, "BETAWATER SERVICES PRIVATE"]);
at(442, [25, "NSDL Demat Account"], [125, "LIMITED"], [402, "1"], [532, "40,000.00"]);
at(451, [125, "DP Id: IN300000 Client Id :10000001"]);
at(472, [25, "Mutual Fund Folios"], [125, "1 Folios"], [402, "1"], [535, "24,585.60"]);
at(493, [452, "Total"], [522, "3,71,740.77"]);

// page 2: CDSL transactions, then the holdings table's first rows
doc.addPage();
furniture(2);
at(503, [211, "DEMAT ACCOUNTS HELD WITH CDSL"]);
at(530, [24, "DP Id: 12000000 Client Id: 00000001"]);
at(569, [100, "STATEMENT OF TRANSACTIONS FOR THE PERIOD FROM 01-03-2025 TO 31-03-2025"]);
at(603, [242, "Transaction"], [546, "Stamp"]);
at(608, [50, "ISIN"], [142, "Security"], [327, "Date"], [368, "Op. Bal"], [415, "Credit"], [458, "Debit"], [500, "Cl. Bal"], [548, "Duty"]);
at(633, [222, "PAYOUT-CR CM"]);
at(642, [101, "GAMMA AMC LTD#GAMMA MF-"], [222, "M50001 TM/CP"]);
at(647, [22, "INF000G01014"], [316, "03-03-2025"], [378, "52.000"], [425, "5.000"], [484, "--"], [508, "57.000"], [573, "0"]);
at(651, [101, "GAMMA GOLD ETF"], [222, "10001"]);
at(684, [484, "--"]);
at(700, [201, "HOLDING STATEMENT AS ON 31-03-2025"]);
holdingsHeader(714);
at(757, [102, "SAMPLE TEXTILES LIMITED#NEW"]);
at(766, [102, "EQUITY SHARES WITH FACE"]);
at(770, [22, "INE000A01011"], [260, "45.000"], [327, "--"], [367, "--"], [417, "--"], [440, "45.000"], [483, "1,310.2000"], [531, "58,959.00"]);
at(775, [102, "VALUE RS.5/- AFTER SUB-"]);
at(784, [102, "DIVISION"]);

// page 3: the table goes on under the page furniture and a repeated header; then the lock-in table
doc.addPage();
furniture(3);
holdingsHeader(210);
at(253, [102, "DELTA AMC LTD#DELTA MUTUAL"]);
at(262, [22, "INF000D01017"], [102, "FUND-DELTA FLEXI CAP"], [255, "618.437"], [327, "--"], [367, "--"], [417, "--"], [435, "618.437"], [485, "92.4170"], [531, "57,154.09"]);
at(271, [102, "FUND DIRECT PLAN GROWTH"]);
at(285, [102, "GAMMA AMC LTD#GAMMA MF-"]);
at(289, [22, "INF000G01014"], [265, "61.000"], [327, "--"], [367, "--"], [417, "--"], [445, "61.000"], [485, "118.4200"], [543, "7,223.62"]);
at(294, [102, "GAMMA GOLD ETF"]);
at(308, [102, "DELTA FUNDS MANAGEMENT"]);
at(317, [22, "INF000D02015"], [102, "LTD#DELTA MF-DELTA LONG TERM"], [260, "412.385"], [327, "--"], [367, "--"], [417, "--"], [445, "57.902"], [485, "371.9060"], [531, "1,53,368.46"]);
at(326, [102, "EQUITY FUND DIRECT GROWTH"]);
at(574, [166, "HOLDING STATEMENT AS ON 31-03-2025 (Other Details)"]);
at(608, [48, "ISIN"], [153, "Security"], [263, "Date"], [317, "Balance Description"], [429, "Lockin"]);
at(629, [97, "DELTA FUNDS MANAGEMENT"]);
at(638, [22, "INF000D02015"], [97, "LTD#DELTA MF-DELTA LONG TERM"], [248, "19-09-2027"], [302, "ELSS2005"], [435, "354.483"], [501, "0.000"], [556, "0.000"]);
at(663, [23, "Portfolio Value ` 2,76,705.17 as on 31-03-2025"]);
at(706, [177, "HOLDING STATEMENT OF BONDS AS ON 31-03-2025"]);

// page 4: the bonds table, then the TER table (a fund no longer held)
doc.addPage();
furniture(4);
at(210, [411, "Face Value"], [478, "Market"]);
at(214, [217, "Coupon / Rate /"], [310, "Maturity"]);
at(219, [50, "ISIN"], [127, "ISIN Name"], [363, "Quantity"], [415, "per Bond"], [472, "Value per"], [526, "Value in (`)"]);
at(223, [228, "Frequency"], [318, "Date"]);
at(228, [424, "(in `)"], [470, "Bond(in `)"]);
at(244, [22, "INE000B07015"], [99, "KAPL 9.75 NCD 14NV28"], [276, "9.75"], [315, "14-11-2028"], [387, "3.00"], [417, "10,000.00"], [480, "10,150.00"], [538, "30,450.00"]);
at(274, [23, "Portfolio Value for Bond ` 30,450.00 as on 31-03-2025"]);
at(290, [24, "TER & COMMISSION DETAILS FOR MF UNITS HELD IN CDSL"]);
at(323, [50, "BO ID"], [134, "ISIN"], [226, "Scheme Name"], [334, "ARN Code"]);
at(339, [394, "Regular"], [457, "Direct"], [531, "INR)"]);
at(355, [182, "ZETA AMC LTD#ZETA MUTUAL"]);
at(364, [22, "1200000000000001"], [107, "INF000Z01019"], [182, "FUND-ZETA LIQUID FUND - DIRECT"], [346, "DIRECT"], [486, ".12"]);

// page 5: NSDL, current balance on the line above the ISIN
doc.addPage();
furniture(5);
at(220, [210, "DEMAT ACCOUNTS HELD WITH NSDL"]);
at(286, [100, "STATEMENT OF TRANSACTIONS FOR THE PERIOD FROM 01-03-2025 TO 31-03-2025"]);
at(316, [234, "No Transaction during the period"]);
at(354, [201, "HOLDING STATEMENT AS ON 31-03-2025"]);
at(382, [209, "a)"], [385, "a) Remat"]);
at(391, [197, "Current"], [385, "Locked in"]);
at(400, [206, "Bal"], [399, "Bal"], [481, "Market"]);
at(412, [304, "b)"], [482, "Price /"]);
at(417, [51, "ISIN"], [127, "Security"], [336, "b) Pledge"], [433, "Free bal"], [532, "Value(`)"]);
at(421, [192, "b) Pledge"], [486, "Face"]);
at(430, [199, "Transit"], [484, "Value"]);
at(451, [302, "Bal"]);
at(466, [102, "EPSILON FINSERVE"]);
at(470, [225, "40"], [276, "--"], [326, "--"], [373, "--"], [423, "--"]);
at(475, [22, "INE000C07013"], [102, "LIMITED 11.40 NCD"], [459, "40"], [493, "1000"], [533, "40,000.00"]);
at(479, [229, "--"], [276, "--"], [326, "--"], [373, "--"], [423, "--"]);
at(484, [102, "06MR29 FVRS1000"]);
at(559, [23, "Portfolio Value ` 40,000.00 as on 31-03-2025"]);

// page 6: fund folios held with the fund house
doc.addPage();
furniture(6);
at(230, [199, "MUTUAL FUND UNITS HELD WITH MF/RTA"]);
at(271, [191, "MUTUAL FUND UNITS HELD AS ON 31-03-2025"]);
at(299, [403, "Average Total"], [476, "Gross"]);
at(306, [401, "Expense Ratio"], [464, "Commission"]);
at(310, [297, "Cumulative"]);
at(313, [225, "Closing"], [474, "Paid to"]);
at(317, [304, "Amount"]);
at(320, [29, "Scheme Name"], [107, "ISIN"], [144, "Folio No."], [181, "ARN Code"], [233, "Bal"], [262, "NAV (`)"], [345, "Valuation (`)"]);
at(324, [297, "Invested (in"]);
at(327, [226, "(Units)"]);
at(334, [397, "Regular"], [434, "Direct"]);
at(353, [22, "THTA - THETA INDIA"]);
at(359, [22, "HYBRID EQUITY"], [141, "9100000001"]);
at(362, [92, "INF000T01016"], [186, "DIRECT"], [231, "640.250"], [265, "38.4000"], [309, "16,000.00"], [359, "24,585.60"], [421, "0"], [446, "1.07"], [505, "0"], [517, "8,585.60"], [557, "53.66"]);
at(366, [22, "FUND - DIRECT PLAN"], [150, "696/0"]);
at(372, [22, "IDCW PLAN"]);
at(383, [22, "Grand Total"], [309, "16,000.00"], [359, "24,585.60"]);

doc.end();
console.log(`wrote ${out}`);
