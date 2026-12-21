// The documents that settle open items, and the import plan's sources. Pure data and lookups: no DB, no DOM.
//
// Guide text is shown to the user step by step under an open item: short sentences, "→" between navigation steps, the
// period to ask for, and passwords only to say the app asks at import and never stores them. There is
// deliberately no broker holdings export anywhere:
// holdings are rebuilt from the Tax P&L and checked against the depository CAS.

import type { AccountType } from "@/core/model/enums";
import { loadPrivateGuideText, withPrivateText } from "./privateText";
import type { DocumentGuide, PlanGroup, PlanSource } from "./types";

/** The guides' general wording, before any text of your own (privateText.ts). */
export function generalGuides(): readonly DocumentGuide[] {
  return GENERAL_GUIDES;
}

// -- Document guides ----------------------------------------------------------------------------------------------------

const PDF_PASSWORD = "If the PDF has a password, the app asks for it at import and never stores it.";
const FULL_HISTORY = "The dates the item names. For a full history, every FY since the account opened.";

// The general wording. Your own notes can stand in for a guide's text (privateText.ts).
const GENERAL_GUIDES: readonly DocumentGuide[] = [
  // Zerodha
  {
    id: "zerodha-funds-statement",
    cadence: { every: "year", availableAfterDays: 10 },
    institution: "Zerodha",
    title: "Funds statement (ledger)",
    steps: "console.zerodha.com → Funds → Statement → segment Equity → set the dates to one financial year (1 Apr to 31 Mar) → View → Download XLSX. Repeat for each year the item names.",
    format: "XLSX / CSV",
    range: "The FYs the item names. For a full history, every FY since the account opened.",
    saveAs: "zerodha/zerodha-funds-statement-FY2025-26.xlsx",
    notes: [
      "It itemises every pay-in, pay-out, charge, DP and AMC debit and interest credit, so it explains a cash difference between two year-end balances.",
      "Money to and from the bank already comes from the bank statements, so this file is only needed where the cash does not agree.",
    ],
    account: "Zerodha · Kite-Coin",
    accountType: "broker",
  },
  {
    id: "zerodha-tradebook-equity",
    cadence: { every: "quarter", availableAfterDays: 5, note: "Or monthly, whenever you trade." },
    institution: "Zerodha",
    title: "Tradebook (equity)",
    steps: "console.zerodha.com → Reports → Tradebook → segment Equity → set the dates to one financial year (1 Apr to 31 Mar) → View → Download CSV. Repeat for each year.",
    format: "CSV (XLSX also reads)",
    range: "Whole financial years, 1 Apr to 31 Mar, every FY since the account opened. A file that overlaps one already imported adds nothing twice.",
    saveAs: "zerodha/tradebook-<client id>-EQ-FY2025-26.csv",
    notes: [
      "Every buy and sell on the exchange: shares, ETFs, SGBs and listed bonds.",
      "Bonuses, splits, demergers and bonds bought elsewhere are not in it; the Tax P&L fills those in.",
      "Import the tradebooks before the Tax P&L files.",
    ],
    account: "Zerodha · Kite-Coin",
    accountType: "broker",
  },
  {
    id: "zerodha-tradebook-mf",
    cadence: { every: "quarter", availableAfterDays: 5, note: "Or monthly, whenever you buy or sell a fund." },
    institution: "Zerodha",
    title: "Tradebook (mutual funds, Coin)",
    steps: "console.zerodha.com → Reports → Tradebook → segment Mutual funds → set the dates to one financial year (1 Apr to 31 Mar) → View → Download CSV. Repeat for each year.",
    format: "CSV (XLSX also reads)",
    range: "Whole financial years, 1 Apr to 31 Mar, every FY since the first Coin order.",
    saveAs: "zerodha/tradebook-<client id>-MF-FY2025-26.csv",
    notes: [
      "With the Tax P&L, it rebuilds the Coin funds you hold; the CDSL / NSDL statement checks them.",
      "Coin keeps the units in demat, so these funds belong in the Zerodha account, never in a CAMS folio account.",
    ],
    account: "Zerodha · Kite-Coin",
    accountType: "broker",
  },
  {
    id: "zerodha-taxpnl",
    cadence: { every: "quarter", availableAfterDays: 5, note: "Each quarter (Q1–Q4); the full year's file after 31 Mar." },
    institution: "Zerodha",
    title: "Tax P&L",
    steps: "console.zerodha.com → Reports → Tax P&L → choose the financial year → Download XLSX. Repeat for each year.",
    format: "XLSX",
    range: "Every FY since the account opened. Download the current FY again once it ends.",
    saveAs: "zerodha/taxpnl-<client id>-2025_2026-Q1-Q4.xlsx",
    notes: [
      "It carries the year's charges, DP and AMC debits, dividends, interest and the opening and closing ledger balances.",
      "The app works out what you own from its lots, so no other list from Zerodha is needed.",
      "A part-year file is replaced when the full year's file is imported.",
      "Import it after the tradebooks.",
    ],
    account: "Zerodha · Kite-Coin",
    accountType: "broker",
  },

  // Holdings and mutual funds
  {
    id: "depository-cas",
    cadence: { every: "month", availableAfterDays: 15, note: "Emailed around the 10th–15th of the next month after a month with a transaction; half-yearly (to 30 Sep and 31 Mar) when none.", activityOnly: { counts: "units", quiet: "half" } },
    institution: "CDSL / NSDL",
    title: "Consolidated account statement (demat CAS)",
    steps:
      "Latest month: search your email for the consolidated account statement from CDSL or NSDL and save the PDF. " +
      "It comes every month in which anything moved, and at least every six months. " +
      "A past month: cdslindia.com → Investors → CAS → log in with your PAN and the OTP → choose the month → it is emailed. " +
      "Or nsdl.co.in → NSDL e-CAS → log in with your PAN and the OTP → choose the month → it is emailed.",
    format: "PDF (password)",
    range: "The month the item names (its month-end), and the latest month.",
    saveAs: "checkpoints/cdsl-nsdl-cas-2026-09.pdf",
    notes: [
      "One of the two depositories sends a single statement for every demat account under your PAN, whichever broker it is with.",
      "Import it right after the broker's own files, before a bond platform's report: it gives the broker's account its demat number, which is how the app knows the platform's bonds sit in the same demat.",
      "Import the same PDF into each account whose holdings it lists: each broker's account, a bond platform with a demat of its own, and the fund folios held outside demat. Not into a platform whose bonds sit in a broker's demat.",
      "The reader is fitted to a CDSL-issued statement; an NSDL-issued layout is not verified yet.",
      "The app asks for the PDF's password at import (your PAN in capitals) and never stores it. Keeping the file name it came with is fine.",
    ],
    account: "Zerodha · Kite-Coin; then Wint Wealth · Bonds; then CAMS KFintech · Folios",
    accountType: "broker",
  },
  {
    id: "cams-cas",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "CAMS / KFintech",
    title: "Consolidated account statement (mutual funds, detailed)",
    steps:
      "camsonline.com → Investors → Statements → CAS (CAMS + KFintech) → Statement type: Detailed (includes transactions) → " +
      "Period: Specific period, from the earliest date offered to today → Folio listing: with zero-balance folios → " +
      "enter your PAN and email → choose a password → Submit. The PDF arrives by email. " +
      "Or mfcentral.com → log in → Reports → CAS → Detailed.",
    format: "PDF (password)",
    range: "From inception to today, in one request.",
    saveAs: "mf/cams-cas-detailed-2026-10-29.pdf",
    notes: [
      "It lists every folio at every fund house, closed ones included, from inception.",
      "Import it into its own account, never into a broker's. It is for the folios held outside demat (a depository statement lists them under \"mutual fund folios\").",
      "It also lists the funds held in demat (bought through a broker). The app leaves those out and says how many: they are already in the broker's account.",
      "A segregated portfolio held in demat is settled with the fund's Events, using the depository statements as evidence.",
      "You choose the PDF's password in the form; the app asks for it at import and never stores it.",
    ],
    account: "CAMS KFintech · Folios",
    accountType: "mf_folio_set",
  },

  // Bank statements
  {
    id: "bank-statement-hdfc",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "HDFC Bank",
    title: "Savings account statement",
    steps: "HDFC NetBanking → Accounts → Account Statement → choose the account → set the period from the day the account opened (or the dates the item names) to today → Download as PDF.",
    format: "PDF",
    range: "The dates the item names. One PDF from the day the account opened to today covers the whole history.",
    saveAs: "banks/hdfc-<account>_<from>_TO_<today>.pdf",
    notes: [
      "NetBanking gives older years only as PDF, and one PDF covers every year. Keeping the bank's own file name is fine.",
      "Do not also import an XLS for dates a PDF already covers: the two print narrations differently, so duplicates slip through.",
      PDF_PASSWORD,
    ],
    account: "HDFC · Savings",
    accountType: "bank",
  },
  {
    id: "bank-statement-axis",
    cadence: { every: "month", availableAfterDays: 5, note: "Axis also emails a monthly statement." },
    institution: "Axis Bank",
    title: "Monthly relationship statement (PDF), or the NetBanking statement for the current period",
    steps:
      "Past months: search your email for the Axis Bank monthly relationship statement of each month the item names → save the PDF. " +
      "Current period: Axis NetBanking → Accounts → Statement → choose the account → custom period, up to 12 months per file, from the month after the last PDF → Download as Excel (XLS).",
    format: "PDF (monthly) / XLS (current period)",
    range: "Each month the item names. The monthly PDFs cover the whole life of the account; use XLS only for the months after the last PDF.",
    saveAs: "banks/axis/2026-09.pdf",
    notes: [
      "The monthly statement also carries the Deposit(s) summary: each FD's rate, principal, maturity and end date.",
      "It also prints a Forex card's own table: import the PDFs of the months the card was open into the Forex card's account too (never an XLS), leaving out a month whose statement has no Forex card table.",
      "If a month's email is missing, ask Axis for a duplicate statement through NetBanking service requests or the branch.",
      PDF_PASSWORD,
    ],
    account: "Axis · Savings (and the Forex months into Axis · Forex, SGD)",
    accountType: "bank",
  },
  {
    id: "axis-forex-statement",
    institution: "Axis Bank",
    title: "Forex card statement",
    steps:
      "For days whose monthly relationship statement prints no Forex card table: " +
      "Axis Bank customer care, or NetBanking → Service requests → ask for the Forex card's statement for the dates the item names → save the PDF. " +
      "If Axis cannot supply it, press Adjust to statements beside the Forex card's account on Reconcile.",
    format: "PDF",
    range: "The dates the item names.",
    saveAs: "banks/axis/forex-<yyyy-mm>.pdf",
    notes: ["No reader is fitted to this layout: it goes through the column mapper.", PDF_PASSWORD],
    account: "Axis · Forex (SGD)",
    accountType: "bank",
  },
  {
    id: "bank-statement-canara",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "Canara Bank",
    title: "Savings account statement",
    steps: "Canara NetBanking (or the Canara ai1 app) → Accounts → Account Statement → choose the account → set the period → Download as CSV.",
    format: "CSV",
    range: "The dates the item names. For a full history, since the account opened; several years per file is fine.",
    saveAs: "banks/canara/canara-savings-FY2025-26.csv",
    notes: ["Import the CSV as downloaded; the app reads its =\"…\" cells.", "The PPF account has its own statement."],
    account: "Canara · Savings",
    accountType: "bank",
  },
  {
    id: "bank-statement-jupiter",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "Jupiter",
    title: "Savings account statement",
    steps: "Jupiter app → your savings account → Statements → choose the dates → Download as Excel (XLSX). The account is held at Federal Bank; its statement is the same file.",
    format: "XLSX",
    range: "Since the account opened. The app gives one calendar year a file: download each year, the opening year from the day the account opened.",
    saveAs: "banks/jupiter/AccountStatement_01-JAN-2025_to_31-DEC-2025.xlsx",
    notes: ["Import the files as downloaded, every year together.", "Money moved to a Pot leaves this statement's balance; the Pot's own balance is not in the file."],
    account: "Jupiter · Savings",
    accountType: "bank",
  },
  {
    id: "bank-statement-boi",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "Bank of India",
    title: "Savings account statement",
    steps: "BOI Star Connect NetBanking (or the BOI Omni Neo app) → Accounts → Account Statement → choose the account → set the period → Download as Excel (or PDF).",
    format: "XLS / CSV / PDF",
    range: "The dates the item names. For a full history, since the account opened; one FY per file if the portal limits the range.",
    saveAs: "banks/boi/boi-savings-FY2025-26.xls",
    notes: ["FD interest and TDS show on this statement; each FD's terms are on its deposit advice.", PDF_PASSWORD],
    account: "Bank of India · Savings",
    accountType: "bank",
  },
  {
    id: "bank-statement-dbs",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "DBS Bank (Singapore)",
    title: "SGD account statement",
    steps: "DBS digibank (internet banking or the digibank app) → the SGD account → Transaction History → set the period → Download CSV. Older months: e-Statements → each month → PDF.",
    format: "CSV / PDF",
    range: "The dates the item names. For a full history, since the account opened.",
    saveAs: "banks/dbs/dbs-sgd-2026.csv",
    notes: ["Amounts are in SGD; the app converts them at each day's rate."],
    account: "DBS · SGD savings (cash in SGD)",
    accountType: "bank",
  },

  // Card statements
  {
    id: "card-statement-hdfc",
    cadence: { every: "month", availableAfterDays: 3, anchor: "statement", note: "A month after the last statement's end; billing dates vary by card. None for a month with no spend and nothing owed.", activityOnly: { counts: "any" } },
    institution: "HDFC Bank",
    title: "Credit card statement",
    steps: "HDFC NetBanking → Cards → Credit Cards → Enquire → View Statement → each month the item names → Download. Or mycards.hdfcbank.com → Statements. Months the site no longer lists: the monthly statement emails.",
    format: "PDF / XLS",
    range: "Each statement month the item names. For a full history, every month since the card was issued.",
    saveAs: "cards/hdfc-card-2026-09.pdf",
    notes: ["Prefer XLS where offered; older PDF layouts differ.", PDF_PASSWORD],
    account: "HDFC · Credit card",
    accountType: "credit_card",
  },
  {
    id: "card-statement-axis",
    cadence: { every: "month", availableAfterDays: 3, anchor: "statement", note: "A month after the last statement's end; billing dates vary by card. None for a month with no spend and nothing owed.", activityOnly: { counts: "any" } },
    institution: "Axis Bank",
    title: "Credit card statement",
    steps: "Axis NetBanking or Axis Mobile → Credit Cards → Statements → each month the item names → Download. Months the app no longer lists: the monthly statement emails.",
    format: "PDF / XLS",
    range: "Each statement month the item names. For a full history, every month since the card was issued.",
    saveAs: "cards/axis-card-2026-09.pdf",
    notes: ["Prefer XLS where offered; older PDF layouts differ.", PDF_PASSWORD],
    account: "Axis · Credit card",
    accountType: "credit_card",
  },
  {
    id: "card-statement-amex",
    cadence: { every: "month", availableAfterDays: 3, anchor: "statement", note: "A month after the last statement's end; billing dates vary by card. None for a month with no spend and nothing owed.", activityOnly: { counts: "any" } },
    institution: "American Express",
    title: "Card statement",
    steps: "americanexpress.com/in → Log in → Statements & Activity → choose the statement period → Download → CSV (or PDF). Repeat for each month.",
    format: "CSV / XLS / PDF",
    range: "Each statement month the item names. For a full history, every month since the card was issued.",
    saveAs: "cards/amex-2026-09.csv",
    notes: ["For months older than the site lists, ask Amex customer service for copies."],
    account: "American Express · Card",
    accountType: "credit_card",
  },
  {
    id: "card-statement-icici",
    cadence: { every: "month", availableAfterDays: 3, anchor: "statement", note: "A month after the last statement's end; billing dates vary by card. None for a month with no spend and nothing owed.", activityOnly: { counts: "any" } },
    institution: "ICICI Bank",
    title: "Amazon Pay credit card statement",
    steps: "ICICI NetBanking or iMobile Pay → Cards → Credit Cards → Statements → each month the item names → Download. Months the app no longer lists: the monthly statement emails.",
    format: "PDF / XLS",
    range: "Each statement month the item names. For a full history, every month since the card was issued.",
    saveAs: "cards/icici-amazonpay-card-2026-09.pdf",
    notes: [PDF_PASSWORD],
    account: "ICICI · Amazon Pay credit card",
    accountType: "credit_card",
  },
  {
    id: "card-statement-sbi",
    cadence: { every: "month", availableAfterDays: 3, anchor: "statement", note: "A month after the last statement's end; billing dates vary by card. None for a month with no spend and nothing owed.", activityOnly: { counts: "any" } },
    institution: "SBI Card",
    title: "Credit card statement",
    steps: "sbicard.com or the SBI Card app → Log in → Statements → each month the item names → Download. Months the site no longer lists: the monthly statement emails.",
    format: "PDF / XLS",
    range: "Each statement month the item names. For a full history, every month since the card was issued.",
    saveAs: "cards/sbi-card-2026-09.pdf",
    notes: [PDF_PASSWORD],
    account: "SBI Card · Credit card",
    accountType: "credit_card",
  },

  // Deposits and bonds
  {
    id: "fd-advice",
    noReader: true,
    institution: "The bank or NBFC",
    title: "Deposit advice (FD receipt)",
    steps: "NetBanking or the app → Deposits (Fixed or Term deposits) → open the deposit → View details or Download advice. Or the advice emailed or handed over when the deposit was opened.",
    format: "PDF / screenshot",
    range: "One advice per deposit: the one the item names, closed ones too.",
    notes: [
      "Read off the principal, rate, start date, maturity date, payout (at maturity, or monthly or quarterly interest) and compounding (most banks compound quarterly).",
      "Interest and TDS on the savings statement are matched to the deposit.",
    ],
  },
  {
    id: "fd-advice-hdfc",
    institution: "HDFC Bank",
    title: "Fixed Deposit Summary",
    steps: "HDFC NetBanking → Accounts → Fixed Deposits → Fixed Deposit Summary → Download (PDF).",
    format: "PDF",
    range: "As of today: it lists every open deposit.",
    saveAs: "banks/hdfc/hdfc-fd-summary-2026-10-28.pdf",
    notes: [
      "Import it into the HDFC savings account. It records each deposit's terms and holds no transactions.",
      "A closed deposit's terms come from its own advice or from the savings statement.",
      PDF_PASSWORD,
    ],
    account: "HDFC · Savings",
    accountType: "bank",
  },
  {
    id: "fd-advice-axis",
    institution: "Axis Bank",
    title: "Deposit(s) summary in the monthly relationship statement",
    steps:
      "Search your email for the Axis Bank monthly relationship statement of the month the item names → save the PDF. " +
      "Its Deposit(s) summary prints each FD's rate, principal, maturity value, term and end date. " +
      "One deposit's advice: Axis NetBanking → Deposits → the deposit → Download advice.",
    format: "PDF",
    range: "The month the item names; the latest month for open deposits.",
    saveAs: "banks/axis/2026-09.pdf",
    notes: ["Import it into the Axis savings account; it is the same file as the bank statement.", PDF_PASSWORD],
    account: "Axis · Savings",
    accountType: "bank",
  },
  {
    id: "fd-advice-canara",
    noReader: true,
    institution: "Canara Bank",
    title: "Deposit advice (FD receipt)",
    steps: "Canara NetBanking (or the ai1 app) → Accounts → Deposit accounts → the deposit → Account details → Download the deposit receipt. Or ask the branch for the deposit advice.",
    format: "PDF / screenshot",
    range: "The deposit the item names, closed ones too.",
    notes: ["It states the principal, rate, start date, maturity date, payout and compounding.", "Enter its terms on the deposit under Fixed income → Deposits found in bank statements."],
    account: "Canara · Savings",
    accountType: "bank",
  },
  {
    id: "fd-advice-boi",
    noReader: true,
    institution: "Bank of India",
    title: "Deposit advice (FD receipt)",
    steps: "BOI Star Connect NetBanking → Accounts → Term Deposits → the deposit → Account details → Download the deposit advice. Or ask the branch for it.",
    format: "PDF / screenshot",
    range: "The deposit the item names, closed ones too.",
    saveAs: "deposits/boi/boi-fd-<deposit number tail>.pdf",
    notes: ["It states the principal, rate, start date, maturity date, payout and compounding.", "Interest and TDS show on the BOI savings statement."],
    account: "Bank of India · FDs",
    accountType: "fd_platform",
  },
  {
    id: "bond-terms",
    institution: "Issuer / platform / NSDL",
    title: "Bond terms (coupon, face value, maturity, repayment schedule)",
    steps:
      "Find the bond's ISIN on the platform's page for it, or in the CDSL / NSDL statement. " +
      "Look it up: indiabondinfo.nsdl.com → search by ISIN → coupon rate, frequency, face value, maturity and redemption schedule. " +
      "Or nsdl.co.in → ISIN search. " +
      "Or the issuer's information memorandum or key information document, linked from the platform's bond page or the NSE / BSE debt listing.",
    format: "PDF / web page / screenshot",
    range: "The bond the item names.",
    notes: [
      "Needed: coupon rate, coupon frequency, face value per unit, maturity date, and any amortisation or part-redemption schedule.",
      "A bond that repays principal in parts needs its schedule: it decides both the cash coming back and the value left.",
    ],
  },

  // Gold and manual values
  {
    id: "gold-invoice",
    institution: "Jeweller / BIS",
    title: "Purchase invoice or hallmark (HUID)",
    steps:
      "Find the jeweller's invoice: it states the net weight, purity and price. " +
      "Or read the hallmark on the piece: the BIS mark, the purity number (999 or 995 is 24k, 916 is 22k, 750 is 18k, 585 is 14k) and a six-character HUID. " +
      "BIS Care app → Verify HUID → enter the HUID → it shows the purity and the jeweller.",
    format: "PDF / photo",
    range: "The piece the item names.",
    notes: [
      "Enter the net gold weight from the invoice, not the gross weight with stones.",
      "HUID marking is required on hallmarked jewellery sold from July 2021; older pieces may carry only the purity number.",
    ],
  },
  {
    id: "manual-valuation",
    institution: "Wherever the value is shown",
    title: "Dated value (screenshot or statement)",
    steps: "Open the place that shows the holding's current value (the platform's app or site, or its latest statement) → screenshot it with the date visible, or download the statement → in this app, Market → Add manual price for that date.",
    format: "Screenshot / PDF",
    range: "Today, or the date the item names.",
    notes: ["For things no price feed knows, such as an unlisted holding.", "A dated value goes stale; refresh it when the item comes back."],
  },
  {
    id: "manual-template",
    institution: "You",
    title: "Your own record (the app's CSV template)",
    steps:
      "Import → Download template → open the CSV in a spreadsheet → one row per trade, deposit, withdrawal, fee or income, from your order e-mails, the broker's order history or your notes → save it in Documents/statements (own/my-trades.csv, say) → Import Documents/statements.",
    format: "CSV",
    range: "What no statement can be had for: trades from before an institution's statements start, an account that gives no statement.",
    saveAs: "own/my-trades.csv",
    notes: [
      "Columns: date (YYYY-MM-DD), account (Institution · Name, or the institution alone), type (buy, sell, deposit, withdraw, fee, income, transfer_in, transfer_out), asset (INFY, AAPL; empty for money), quantity, price, amount, currency (the trade's money: INR, USD…), fee, fee_in (the currency of the fee, when it is not the trade's), note.",
      "A buy or sell needs the quantity and either the price or the amount (quantity × price); the app works out the other. An order e-mail's \"Average price\" is the price, its \"Trade value\" the amount.",
      "Shares held abroad: currency is the trade's own (USD, say), and the app takes that day's exchange rate for the rupee cost.",
      "A row missing what it needs is not booked; the import and To settle say which row and what to fill. Edit the file and import again: the newest version of the file replaces the one before, corrections included.",
      "Several accounts can share one file. An account the app does not have yet is created as the file names it.",
      "time (HH:MM, the time in India) orders a day's rows; reference is the transaction's own (an order number, a UPI reference, a demat transfer's). A row repeating another of its account with the same reference is read once, and units moved out of one account and into another under the same reference are one transfer.",
    ],
  },
  {
    id: "ghostfolio-activities",
    institution: "Ghostfolio, Maybe",
    title: "Bring history from Ghostfolio (its activities) or Maybe (its trades)",
    steps:
      "Ghostfolio → Activities → Export (JSON), or the activities CSV you keep for it → save it in Documents/statements/<area>/ keeping the name ghostfolio-export…json (a JSON file is read only when its name says ghostfolio) → Import Documents/statements. Maybe: export the trades CSV and save it the same way.",
    format: "JSON / CSV",
    range: "All activities.",
    saveAs: "stocks/ghostfolio-export.json",
    notes: [
      "BUY and SELL are trades, DIVIDEND and INTEREST income, FEE a fee. Items and liabilities are listed on To settle: they are manual values here.",
      "Each Ghostfolio account is its own account here (Platform · Account); one the app does not have yet is created as named.",
    ],
  },

  // Plan guides
  {
    id: "stable-bonds-report",
    cadence: { every: "quarter", availableAfterDays: 10, note: "The FY's report each year, and after each new purchase." },
    institution: "Stable Money (Stable Bonds)",
    title: "Consolidated investment report (bonds)",
    steps: "Stable Money app → Bonds → Reports → Consolidated investment report → choose the financial year → Download (a PDF; an older XLSX reads the same). Repeat for each FY since your first bond.",
    format: "PDF",
    range: "Every FY since the first bond purchase. Download the current FY again once it ends.",
    saveAs: "bonds/investment-report_FY25-26_Stable_Bonds_2026-12-20.pdf",
    notes: [
      "Each buy arrives in your demat at its clean value; the accrued interest paid on top is kept aside.",
      "Coupons and repayments are not taken from its payout summary: they come from the broker's Tax P&L and the bank credits, so nothing counts twice.",
      "The bonds sit in your broker's demat. Import that broker's Tax P&L and the CDSL / NSDL statement first: the demat number links the two accounts.",
      "Keeping Stable's own file name is fine.",
    ],
    account: "Stable Money · Bonds",
    accountType: "bond_platform",
  },
  {
    id: "stable-fd-receipts",
    noReader: true,
    institution: "Stable Money (partner banks and NBFCs)",
    title: "FD receipts",
    steps:
      "Stable Money app → FDs → each FD, matured and closed ones too → Download receipt. " +
      "Else the partner bank's or NBFC's deposit advice, emailed at booking.",
    format: "PDF",
    range: "Every FD, closed ones too.",
    saveAs: "deposits/stable-money-fd-<partner>-<start date>.pdf",
    notes: [
      "No reader for receipts: enter each FD's terms with Fixed income → + FD or bond. Interest and maturity credits are matched from the bank statement.",
      "An FD with a partner bank or NBFC booked here belongs here, not under that partner's own account.",
      PDF_PASSWORD,
    ],
    account: "Stable Money · FDs",
    accountType: "fd_platform",
  },
  {
    id: "wint-holdings",
    cadence: { every: "quarter", availableAfterDays: 10, note: "The FY's report each year, and after each new purchase." },
    institution: "Wint Wealth",
    title: "Investment transactions report (all time)",
    steps: "Wint Wealth app or wintwealth.com → Reports → Investment transactions → All time → Download XLSX.",
    format: "XLSX",
    range: "All time, repaid holdings too.",
    saveAs: "bonds/WintWealth_Report_INVESTMENT_TRANSACTIONS_ALL_TIME.xlsx",
    notes: [
      "Read as a fixed-income holdings table: one table per year, a row with an ISIN is a bond. Check the review before importing.",
      "Coupons and principal repayments come from the bank credits.",
      "Wint's bonds sit in a demat in Wint's name: import the CDSL / NSDL statement into this account too, as its holdings check.",
      "Repayment schedules are not read from it; fetch one only for a bond an item names.",
      "Keeping Wint's own file name is fine.",
    ],
    account: "Wint Wealth · Bonds",
    accountType: "bond_platform",
  },
  {
    id: "ppf-statement",
    cadence: { every: "year", availableAfterDays: 15, note: "After 31 Mar, once the year's interest is credited." },
    institution: "Canara Bank",
    title: "PPF account statement",
    steps: "Canara NetBanking (or the ai1 app) → Accounts → the PPF account → Account Statement → from the opening date to today → Download (CSV or PDF). Or have the PPF passbook updated at the branch and scan it.",
    format: "CSV / PDF",
    range: "Whole FYs, since the account opened (interest is credited once a year, on 31 March).",
    saveAs: "retirement/ppf-canara-statement.pdf",
    notes: ["The PDF has its own reader; a CSV is read with the PPF preset. Interest credits become INTEREST, a penalty debit a FEE.", "The latest statement balance values the account; no interest is assumed after it."],
    account: "Canara · PPF",
    accountType: "ppf",
  },
  {
    id: "epf-passbook",
    cadence: { every: "quarter", availableAfterDays: 15, note: "Quarterly, or at least once a year." },
    institution: "EPFO",
    title: "EPF passbook",
    steps:
      "passbook.epfindia.gov.in → log in with your UAN → choose each Member ID (one per employer) → Download passbook (PDF). " +
      "If that site is down: unifiedportal-mem.epfindia.gov.in → View → Passbook, or the UMANG app → EPFO → View Passbook.",
    format: "PDF / XLS",
    range: "Every Member ID, from the first contribution.",
    saveAs: "retirement/epf-passbook-<member-id>.pdf",
    notes: [
      "Contributions are paid by the employer, so they never reach a bank statement; the passbook is their only record.",
      "Interest is credited once a year.",
      "An XLS from the portal is read directly; a PDF goes through the table reader, whose column grouping is not verified yet.",
      "An employer that runs its own PF trust keeps its own passbook; ask the trust for those years.",
    ],
    account: "EPFO · <employer>, one account per Member ID",
    accountType: "epf",
  },
  {
    id: "nps-transactions",
    cadence: { every: "quarter", availableAfterDays: 10 },
    institution: "Protean CRA (NPS)",
    title: "NPS transaction statement",
    steps: "Protean CRA site (cra-nsdl.com) → log in with your PRAN → Transaction Statement → Tier I → one financial year at a time, from the year the account opened to this one → Download as CSV. Repeat for Tier II if you have one.",
    format: "PDF / CSV",
    range: "Every financial year since the account opened (the site gives one year a file), Tier I and Tier II.",
    saveAs: "retirement/nps-tier1-2026-27.csv",
    notes: ["It lists contributions by scheme (E, C, G, A), the units bought and the charges.", "If your PRAN is with KFintech or CAMS as CRA, use that CRA's site; the statement is the same.", PDF_PASSWORD],
    account: "NPS · Tier I (and NPS · Tier II)",
    accountType: "nps",
  },
  {
    id: "company-fd-statement",
    noReader: true,
    institution: "The company",
    title: "FD statement and interest certificate",
    steps:
      "The company's site or app → Login → Fixed deposits → each FD → Statement of account and Interest certificate → Download (PDF). " +
      "The FD receipt gives the rate, start, maturity and payout.",
    format: "PDF",
    range: "Every FD, closed ones too; the interest certificate for each FY.",
    saveAs: "deposits/<company>/fd-statement.pdf",
    notes: [
      "No reader for it: enter each FD's terms with Fixed income → + FD or bond. Interest and maturity credits are matched from the bank statement.",
      "After a merger the certificate has the new company's name; the FD is the same.",
      "An FD booked through a platform belongs under that platform.",
      PDF_PASSWORD,
    ],
    account: "<company> · FDs",
    accountType: "fd_platform",
  },
  {
    id: "equitylist-grants",
    cadence: { every: "year", availableAfterDays: 15, note: "And whenever grants vest." },
    institution: "EquityList",
    title: "Option grants and vesting schedules",
    steps: "EquityList (the link in your grant email) → Grants → Export (CSV or Excel). Also download each grant letter (PDF) for reference.",
    format: "CSV / XLSX",
    range: "Every grant, vested and unvested.",
    saveAs: "us/equitylist-grants-2026-10-29.csv",
    notes: [
      "The export is what is imported; grant letters are not read.",
      "Vested options are valued at the share's price less the strike. If the share is listed, choose its instrument; else enter a price by hand. The strike is in the currency the grant states.",
    ],
    account: "EquityList · <company> ESOP",
    accountType: "esop_plan",
  },
  {
    id: "indmoney-us-statement",
    cadence: { every: "year", availableAfterDays: 15 },
    institution: "INDmoney",
    title: "US stocks transaction statement",
    steps:
      "INDmoney app → US Stocks → Reports → Trades Report → all dates → Download (Excel). " +
      "If the app also offers a transaction statement of the wallet (deposits, dividends, US tax withheld), download that as CSV or Excel too.",
    format: "XLSX / CSV",
    range: "Since the first trade; one file can hold every year.",
    saveAs: "us/indmoney-trades-report-2026.xlsx",
    notes: [
      "The Trades Report lists each buy and sell with its commission, checked against its own totals; it has no wallet deposits, dividends or withdrawals.",
      "Money the bank sent abroad (a debit printing the dollars and the rate) is recorded arriving here: confirm each on Transfers.",
      "A wallet transaction statement, when there is one, also lists dividends and the US tax withheld on them. A PDF statement is not read.",
    ],
    account: "INDmoney · US Stocks (cash in USD)",
    accountType: "broker",
  },
  {
    id: "digital-gold-statement",
    noReader: true,
    institution: "SafeGold / MMTC-PAMP / Augmont",
    title: "Digital gold transaction statement",
    steps:
      "Open the app you bought through (Paytm, PhonePe or Google Pay) → Gold → the page names the provider (SafeGold, MMTC-PAMP or Augmont) → " +
      "Transactions → download, or screenshot each purchase and sale. " +
      "Each purchase's invoice from the provider was emailed and states the grams, rate and GST.",
    format: "PDF / screenshot",
    range: "Every purchase and sale, and today's balance in grams.",
    saveAs: "gold/digital-gold-2026-10-29.pdf",
    notes: [
      "No reader for it: enter each purchase and sale with Transactions → + Transaction, on an instrument of purity 24 carat (999).",
      "The gold sits in the provider's vault; the app values it at the Indian gold rate.",
    ],
    account: "SafeGold (or the provider) · Digital gold",
    accountType: "physical",
  },
  {
    id: "physical-gold-list",
    noReader: true,
    institution: "You",
    title: "Physical gold inventory",
    steps:
      "List each piece: item, net grams, purity (24k, 22k, 18k), purchase date, cost in INR. " +
      "Then enter each piece as a purchase in the account that holds it (Transactions → + Transaction).",
    format: "Entered by hand",
    range: "Everything you hold.",
    notes: ["Purity comes from the invoice or the hallmark (916 is 22k, 750 is 18k)."],
    account: "Bank Locker · Physical Gold",
    accountType: "physical",
  },
  {
    id: "hdfcsec-trades",
    institution: "HDFC Securities",
    title: "Trade book (transaction statement)",
    steps: "hdfcsec.com → Log in → Reports → Equity → Trade book (or Transaction statement) → set the dates to one financial year → Download Excel. Repeat for each year.",
    format: "XLS",
    range: FULL_HISTORY,
    saveAs: "hdfcsec/hdfcsec-trades-FY2025-26.xls",
    notes: ["Contract notes in your email cover a year the report does not reach.", "Import the CDSL / NSDL statement into this account too, as its holdings check."],
    account: "HDFC Securities · Demat",
    accountType: "broker",
  },
  {
    id: "hdfcsec-ledger",
    institution: "HDFC Securities",
    title: "Ledger (funds statement)",
    steps: "hdfcsec.com → Log in → Reports → Ledger → set the dates to one financial year → Download Excel. Repeat for each year.",
    format: "XLS",
    range: FULL_HISTORY,
    saveAs: "hdfcsec/hdfcsec-ledger-FY2025-26.xls",
    notes: ["It itemises pay-ins, pay-outs and charges, so it explains a cash difference."],
    account: "HDFC Securities · Demat",
    accountType: "broker",
  },

  // Fallback
  {
    id: "account-statement",
    institution: "The institution",
    title: "Account statement for the period",
    steps: "The institution's site or app → Statements (or Reports) → the account → the dates the item names → Download, as CSV or Excel where offered, else PDF.",
    format: "CSV / XLS / PDF",
    range: "The dates the item names.",
    notes: [PDF_PASSWORD],
  },
];

export const DOCUMENT_GUIDES: readonly DocumentGuide[] = withPrivateText(GENERAL_GUIDES, loadPrivateGuideText());

const GUIDES_BY_ID: ReadonlyMap<string, DocumentGuide> = new Map(DOCUMENT_GUIDES.map((g) => [g.id, g]));

export function guideById(id: string): DocumentGuide {
  const g = GUIDES_BY_ID.get(id);
  if (!g) throw new Error(`Unknown document guide: ${id}`);
  return g;
}

// -- Matching helpers ---------------------------------------------------------------------------------------------------

/**
 * An institution as an account, an import's source id ("hdfc_fd_summary") or a file name ("hdfc-card-2026-09.pdf")
 * names it. Letters on either side break the match but `_`, digits and punctuation do not, so a parser id counts.
 */
const named = (core: string): RegExp => new RegExp(String.raw`(?<![a-z])(?:${core})(?![a-z])`, "i");

/**
 * Payment gateways that print their name glued to the payee's ("ATOMZERODHA", "BILLDESKSBICARD"), as the transfer matching reads them (match.ts).
 * Peeled off in front of a narration word; nothing else may run into its start.
 */
const GLUED_GATEWAY = "(?:atom|billdesk|razorpay|razp|payu|ccavenue|cashfree|juspay|instamojo)?";

/**
 * A word or phrase in a bank or card narration, whole: a word boundary on each side, a gateway's name allowed glued in
 * front, and digits allowed after (the user half of a collect handle, "zerodha1@hdfcbank").
 */
const said = (core: string): RegExp => new RegExp(String.raw`\b${GLUED_GATEWAY}(?:${core})\d*\b`, "i");

/** Bank of India, never State Bank of India or another "… Bank of India". */
const BOI = String.raw`boi|(?<!(?:state|reserve|union|central|development|exim|import)[\W_]{1,3})bank[\W_]*of[\W_]*india`;
/** A deposit word, after the name anywhere later in the text; in a narration, after the company's. */
const DEPOSIT_LATER = String.raw`.*(?<![a-z])(?:fds?|fixed[\W_]*deposits?|term[\W_]*deposits?|deposits?)`;
const DEPOSIT_WORD = String.raw`\b.*\b(?:fds?|(?:fixed\s*|term\s*)?deposits?)`;
/** A card word, after the issuer's name anywhere later in the text. */
const CARD_LATER = String.raw`.*(?<![a-z])(?:credit[\W_]*)?(?:cards?|cc)`;

// -- Plan sources -------------------------------------------------------------------------------------------------------
//
// One entry per institution or kind of account the app reads, by kind and then by name. `importOrder` is the order the plan
// lists them and a folder's files go in: banks first, since the other accounts are paid from them; brokers before the
// depository CAS, which gives a broker's account its demat number; and the CAS before the bond platforms, whose bonds may
// sit in that same demat and are then known to be the same bonds. A source without one comes after those that have it, in
// array order. An institution that sells bonds and FDs is two sources, one of each kind. Lookups that take the first match
// go by the array order.
//
// Merges and splits: a bank whose statement or summary lists its FDs has one source, and they are imported into the savings
// account; a bank with a separate FD advice has a source for its FDs. What a broker keeps in demat (SGBs, gold ETFs,
// funds) comes in with the broker, and a card a bank prints in its monthly statement with the bank.
//
// `institutionMatch` is tested against an account's institution and name, and against an import's source id and file
// name. Where two sources share an institution (HDFC Bank and the HDFC card, Axis Bank and the Axis card, BOI savings and
// BOI FDs), the card and deposit sources also need a card or deposit word, so a savings statement's file never counts as
// the card's. An account of the card's own type gets that word from its type (see `sourceForAccount`).
//
// `narrationWords`: false positives are the main risk, so company-specific forms only. A bank's own name is not used:
// in a narration it names whichever party banks there (an IFSC, a UPI handle's bank half, the payer's bank in a NEFT
// credit), so it cannot say the money went to the user's own account at that bank.

export const PLAN_SOURCES: readonly PlanSource[] = [
  // Banks
  {
    id: "axis-bank",
    institution: "Axis Bank",
    title: "Axis Bank savings, FDs and Forex card",
    group: "banks",
    accountType: "bank",
    institutionMatch: named("axis"),
    narrationWords: [], // a bank's name names whoever banks there
    guides: ["bank-statement-axis", "fd-advice-axis", "axis-forex-statement"],
    importOrder: 1,
  },
  {
    id: "boi-savings",
    institution: "Bank of India",
    title: "Bank of India savings",
    group: "banks",
    accountType: "bank",
    institutionMatch: named(String.raw`(?:${BOI})(?![a-z])(?!${DEPOSIT_LATER})`),
    narrationWords: [], // a bank's name names whoever banks there
    guides: ["bank-statement-boi"],
    importOrder: 2,
  },
  {
    id: "canara-bank",
    institution: "Canara Bank",
    title: "Canara Bank savings",
    group: "banks",
    accountType: "bank",
    institutionMatch: named(String.raw`canara(?![\W_]*(?:robeco|hsbc))`),
    narrationWords: [], // a bank's name names whoever banks there
    guides: ["bank-statement-canara"],
    importOrder: 3,
  },
  {
    id: "dbs-singapore",
    institution: "DBS Bank (Singapore)",
    title: "DBS Singapore SGD account",
    group: "banks",
    accountType: "bank",
    institutionMatch: named("dbs"),
    // Singapore's own SWIFT code and name, never "DBS" alone: DBS Bank India (IFSC DBSS0IN…) is a different bank.
    narrationWords: [said(String.raw`dbsssgsg(?:[a-z0-9]{3})?`), said(String.raw`dbs\s*bank\s*(?:ltd\W*)?singapore`)],
    guides: ["bank-statement-dbs"],
    importOrder: 4,
  },
  {
    id: "hdfc-bank",
    institution: "HDFC Bank",
    title: "HDFC Bank savings and FDs",
    group: "banks",
    accountType: "bank",
    institutionMatch: named(String.raw`hdfc(?![\W_]*sec)`),
    narrationWords: [], // a bank's name names whoever banks there (see above)
    guides: ["bank-statement-hdfc", "fd-advice-hdfc"],
    importOrder: 5,
  },
  {
    id: "jupiter-bank",
    institution: "Jupiter",
    title: "Jupiter (Federal Bank) savings",
    group: "banks",
    accountType: "bank",
    institutionMatch: named("jupiter"),
    narrationWords: [], // a bank's name names whoever banks there
    guides: ["bank-statement-jupiter"],
    importOrder: null,
  },

  // Brokers
  {
    id: "hdfc-securities",
    institution: "HDFC Securities",
    title: "HDFC Securities trades and ledger",
    group: "broker",
    accountType: "broker",
    institutionMatch: named(String.raw`hdfc[\W_]*sec(?:urities)?`),
    narrationWords: [said(String.raw`hdfc\s*sec(?:urities)?`)],
    guides: ["hdfcsec-trades", "hdfcsec-ledger"],
    importOrder: 6,
  },
  {
    id: "zerodha",
    institution: "Zerodha",
    title: "Zerodha tradebooks and Tax P&L",
    group: "broker",
    accountType: "broker",
    institutionMatch: named("zerodha"),
    // ICCL, Indian Clearing Corporation and BSE StAR MF are the rails Coin pays funds through. Other platforms use
    // them too (bond purchases settle through the clearing corporations), so they only count while Zerodha has no account.
    narrationWords: [said("(?:iccl)?zerodha"), said("iccl"), said(String.raw`indian\s*clearing\s*corp[a-z]*`), said(String.raw`bse\s*star\s*mf[a-z]*`), said(String.raw`bse\s*india(?:com)?`)],
    guides: ["zerodha-tradebook-equity", "zerodha-tradebook-mf", "zerodha-taxpnl", "zerodha-funds-statement"],
    importOrder: 7,
  },

  // The depositories
  {
    id: "depository-cas",
    institution: "CDSL / NSDL",
    title: "CDSL / NSDL demat statements",
    group: "checkpoints",
    // Imported into the broker accounts as holding checkpoints; it never gets an account of its own.
    accountType: "broker",
    institutionMatch: named(String.raw`(?:cdsl|nsdl)(?![\W_]*(?:cra|e[\W_]*gov))`),
    narrationWords: [], // no money moves to a depository: DP charges are billed by the broker
    guides: ["depository-cas"],
    importOrder: 8,
  },

  // Bond platforms
  {
    id: "stable-bonds",
    institution: "Stable Money (bonds)",
    title: "Stable Money bonds (Stable Bonds)",
    group: "fixed_income",
    accountType: "bond_platform",
    // "Stable Money" as an account's institution, "Stable Bonds" as the report's file name and parser id (stable_bonds_report).
    institutionMatch: named(String.raw`stable[\W_]*(?:money|bonds?)`),
    // Bond purchases are paid to Stable Money; an FD booked here may be paid straight to the partner bank instead.
    narrationWords: [said(String.raw`stable\s*money`)],
    guides: ["stable-bonds-report"],
    importOrder: 9,
  },
  {
    id: "wint-wealth",
    institution: "Wint Wealth",
    title: "Wint Wealth bonds and SDIs",
    group: "fixed_income",
    accountType: "bond_platform",
    // "Wint Wealth" as an account's institution, "WintWealth_Report_…" as the report's file name; never "WINTER".
    institutionMatch: named(String.raw`wint(?:[\W_]*wealth)?`),
    // Never "WINT" alone ("WINTER"); purchases that settle through a clearing corporation do not name Wint at all.
    narrationWords: [said(String.raw`wint\s*wealth`), said(String.raw`wint\s*capital`)],
    guides: ["wint-holdings"],
    importOrder: 10,
  },

  // Deposits. The companies are the larger lenders that take FDs from the public; most payments to them are a loan's EMIs, so a payment
  // counts where it says that it is for a deposit, or where the name is one that few would pay for anything else
  {
    id: "bajaj-finance",
    institution: "Bajaj Finance",
    title: "Bajaj Finance FDs",
    group: "fixed_income",
    accountType: "fd_platform",
    institutionMatch: named(String.raw`bajaj[\W_]*fin(?:ance|serv)`),
    narrationWords: [said(String.raw`bajaj\s*fin(?:ance|serv)?${DEPOSIT_WORD}`)],
    guides: ["company-fd-statement"],
    importOrder: 11,
  },
  {
    id: "boi-fds",
    institution: "Bank of India FDs",
    title: "Bank of India FDs",
    group: "fixed_income",
    accountType: "fd_platform",
    institutionMatch: named(String.raw`(?:${BOI})(?![a-z])${DEPOSIT_LATER}`),
    narrationWords: [], // an FD is booked from the bank's own savings account; a bank's name names whoever banks there
    guides: ["fd-advice-boi"],
    importOrder: 12,
  },
  {
    id: "lic-housing-finance",
    institution: "LIC Housing Finance",
    title: "LIC Housing Finance FDs",
    group: "fixed_income",
    accountType: "fd_platform",
    institutionMatch: named(String.raw`lic[\W_]*(?:housing|hfl)`),
    narrationWords: [said(String.raw`lic\s*(?:housing\s*fin(?:ance)?|hfl)${DEPOSIT_WORD}`)],
    guides: ["company-fd-statement"],
    importOrder: 13,
  },
  {
    id: "mahindra-finance",
    institution: "Mahindra Finance",
    title: "Mahindra Finance FDs",
    group: "fixed_income",
    accountType: "fd_platform",
    institutionMatch: named(String.raw`mahindra[\W_]*fin(?:ance|ancial)?`),
    narrationWords: [said(String.raw`mahindra\s*fin(?:ance|ancial)?${DEPOSIT_WORD}`)],
    guides: ["company-fd-statement"],
    importOrder: 14,
  },
  {
    id: "shriram-finance",
    institution: "Shriram Finance",
    title: "Shriram Finance FDs",
    group: "fixed_income",
    accountType: "fd_platform",
    institutionMatch: named("shriram"),
    // The company's name only: "SHRIRAM" alone is a common given name. Its pre-2022 names count too (merged into it).
    narrationWords: [said(String.raw`shriram\s*fin(?:ance)?`), said(String.raw`shriram\s*transport\s*fin(?:ance)?`), said(String.raw`shriram\s*city\s*union\s*fin(?:ance)?`)],
    guides: ["company-fd-statement"],
    importOrder: 15,
  },
  {
    id: "stable-fds",
    institution: "Stable Money (FDs)",
    title: "Stable Money FDs",
    group: "fixed_income",
    accountType: "fd_platform",
    // Never "Stable Bonds": the bond report's file must not count as the FDs being in.
    institutionMatch: named(String.raw`stable[\W_]*money`),
    narrationWords: [], // a payment naming Stable Money is counted under its bonds; an FD's may name only the partner bank
    guides: ["stable-fd-receipts"],
    importOrder: 16,
  },
  {
    id: "sundaram-finance",
    institution: "Sundaram Finance",
    title: "Sundaram Finance FDs",
    group: "fixed_income",
    accountType: "fd_platform",
    institutionMatch: named(String.raw`sundaram[\W_]*fin(?:ance)?`),
    narrationWords: [said(String.raw`sundaram\s*fin(?:ance)?${DEPOSIT_WORD}`)],
    guides: ["company-fd-statement"],
    importOrder: 17,
  },

  // EPF, NPS and PPF
  {
    id: "ppf-canara",
    institution: "Canara Bank PPF",
    title: "PPF at Canara Bank",
    group: "retirement",
    accountType: "ppf",
    institutionMatch: named(String.raw`ppf|public[\W_]*provident[\W_]*fund`),
    // PPF as a whole word: never inside another ("PPFAS", Parag Parikh's fund house).
    narrationWords: [said("ppf"), said(String.raw`public\s*provident\s*fund`)],
    guides: ["ppf-statement"],
    importOrder: 18,
  },
  {
    id: "epf",
    institution: "EPFO",
    title: "EPF passbooks",
    group: "retirement",
    accountType: "epf",
    institutionMatch: named(String.raw`epfo?|uan|employees?'?[\W_]*provident[\W_]*fund`),
    // Contributions are paid by the employer and never pass through the bank; only a withdrawal or a final settlement
    // credited by EPFO reaches a bank statement. "PF" or "PROVIDENT FUND" alone would catch salary and PPF lines.
    narrationWords: [said("epfo"), said(String.raw`employees?\s*provident\s*fund`)],
    guides: ["epf-passbook"],
    importOrder: 19,
  },
  {
    id: "nps",
    institution: "NPS (Protean CRA)",
    title: "NPS transaction statement",
    group: "retirement",
    accountType: "nps",
    institutionMatch: named(String.raw`nps|pran|national[\W_]*pension|protean|cra`),
    // Not "NPS" alone (schools, shops). Protean and its old name NSDL e-Gov also take PAN and TAN fees, which are not NPS.
    narrationWords: [
      said(String.raw`nps\s*trust(?:ee)?`),
      said("npscra"),
      said(String.raw`national\s*pension\s*(?:system|scheme)`),
      said(String.raw`protean(?!.*\b(?:pan|tan|tin)\b)`),
      said(String.raw`nsdl\s*e[\s-]*gov(?:ernance)?(?!.*\b(?:pan|tan|tin)\b)`),
    ],
    guides: ["nps-transactions"],
    importOrder: 20,
  },

  // Mutual funds
  {
    id: "cams-kfintech",
    institution: "CAMS / KFintech",
    title: "CAMS + KFintech mutual fund statement",
    group: "mf",
    accountType: "mf_folio_set",
    institutionMatch: named(String.raw`cams|kfin(?:tech)?|karvy|mf[\W_]*central|mutual[\W_]*funds?`),
    // A SIP mandate or purchase names the fund house ("… MUTUAL FUND") or the registrar; bare "CAMS" or "MF" is too short to trust.
    narrationWords: [said(String.raw`mutual\s*funds?`), said(String.raw`kfin\s*tech`), said(String.raw`karvy\s*fintech`), said(String.raw`mf\s*utilit(?:y|ies)`)],
    guides: ["cams-cas"],
    importOrder: 21,
  },

  // Shares abroad and ESOPs
  {
    id: "equitylist",
    institution: "EquityList",
    title: "EquityList option grants",
    group: "us",
    accountType: "esop_plan",
    institutionMatch: named(String.raw`equity[\W_]*list|esops?`),
    narrationWords: [], // an exercise is paid to the employer, not to EquityList
    guides: ["equitylist-grants"],
    importOrder: 22,
  },
  {
    id: "indmoney-us",
    institution: "INDmoney",
    title: "INDmoney US stocks",
    group: "us",
    accountType: "broker",
    institutionMatch: named(String.raw`ind[\W_]*money|indstocks|indwealth`),
    // Finwizard Technology runs INDmoney; INDstocks is its broking arm.
    narrationWords: [said(String.raw`ind\s*money`), said("indwealth"), said(String.raw`ind\s*stocks`), said("finwizard")],
    guides: ["indmoney-us-statement"],
    importOrder: 23,
  },

  // Gold
  {
    id: "digital-gold",
    institution: "Digital gold (SafeGold / MMTC-PAMP / Augmont)",
    title: "digital gold bought through Paytm, PhonePe or Google Pay",
    group: "gold",
    // Held, not cash: purchases are paid from outside and sales leave.
    accountType: "physical",
    institutionMatch: named(String.raw`safe[\W_]*gold|mmtc[\W_]*pamp|augmont|digital[\W_]*gold|(?:paytm|phone[\W_]*pe|google[\W_]*pay|gpay)[\W_]*gold`),
    // The vault providers' names. Payments made inside Paytm, PhonePe or Google Pay name only the app, which is everything.
    narrationWords: [said(String.raw`safe\s*gold`), said(String.raw`digital\s*gold`), said(String.raw`mmtc[\s-]*pamp`), said("augmont")],
    guides: ["digital-gold-statement"],
    importOrder: 24,
  },
  {
    id: "physical-gold",
    institution: "Physical gold",
    title: "physical gold",
    group: "gold",
    accountType: "physical",
    institutionMatch: named(String.raw`physical|locker|home|jewel+e?ry|jewel+ers?`),
    narrationWords: [], // jewellers' names are endless, and not every purchase there is gold
    guides: ["physical-gold-list", "gold-invoice"],
    importOrder: 25,
  },

  // Credit cards
  {
    id: "amex-card",
    institution: "American Express card",
    title: "American Express card",
    group: "cards",
    accountType: "credit_card",
    institutionMatch: named(String.raw`amex|american[\W_]*express`),
    // Never inside a word ("AMEXPRESSO"); the long name is often cut short in a narration ("AMERICAN EXPRES").
    narrationWords: [said("amex"), said(String.raw`american\s*exp(?:ress|res|re|r)?`)],
    guides: ["card-statement-amex"],
    importOrder: null,
  },
  {
    id: "axis-card",
    institution: "Axis Bank credit card",
    title: "Axis credit card",
    group: "cards",
    accountType: "credit_card",
    institutionMatch: named(String.raw`axis(?![a-z])(?!.*forex)${CARD_LATER}`),
    narrationWords: [said(String.raw`axis\s*(?:bank\s*)?credit\s*cards?`)],
    guides: ["card-statement-axis"],
    importOrder: null,
  },
  {
    id: "hdfc-card",
    institution: "HDFC Bank credit card",
    title: "HDFC credit card",
    group: "cards",
    accountType: "credit_card",
    institutionMatch: named(String.raw`hdfc(?![a-z])(?![\W_]*sec)${CARD_LATER}`),
    // "AUTOPAY SI-TAD / SI-MAD" is HDFC Bank paying its own card (total or minimum due).
    narrationWords: [said(String.raw`hdfc\s*(?:bank\s*)?credit\s*cards?`), said(String.raw`autopay\s*si[\s-]*(?:tad|mad)`)],
    guides: ["card-statement-hdfc"],
    importOrder: null,
  },
  {
    id: "icici-card",
    institution: "ICICI Bank Amazon Pay card",
    title: "ICICI Amazon Pay credit card",
    group: "cards",
    accountType: "credit_card",
    institutionMatch: named(String.raw`(?:icici|amazon[\W_]*pay)(?![a-z])${CARD_LATER}`),
    // Not "AMAZON PAY": that is the wallet and UPI merchant on countless purchases.
    narrationWords: [said(String.raw`icici\s*(?:bank\s*)?credit\s*cards?`)],
    guides: ["card-statement-icici"],
    importOrder: null,
  },
  {
    id: "sbi-card",
    institution: "SBI Card",
    title: "SBI Card",
    group: "cards",
    accountType: "credit_card",
    institutionMatch: named(String.raw`sbi[\W_]*cards?|(?:sbi|state[\W_]*bank[\W_]*of[\W_]*india)(?![a-z])${CARD_LATER}`),
    narrationWords: [said(String.raw`sbi\s*(?:credit\s*)?cards?`)],
    guides: ["card-statement-sbi"],
    importOrder: null,
  },
];

export const PLAN_GROUP_LABELS: Record<PlanGroup, string> = {
  banks: "Banks",
  cards: "Credit cards",
  broker: "Brokers",
  mf: "Mutual funds",
  us: "US stocks and ESOPs",
  fixed_income: "Fixed income",
  retirement: "Retirement",
  gold: "Gold",
  checkpoints: "Cross-checks",
};

// -- Lookups by account -------------------------------------------------------------------------------------------------

type AccountLike = { institution: string; name: string; type: AccountType };

/** A word for each account type, added when testing a source of the account's own type: a card at HDFC Bank is the HDFC card. */
const TYPE_WORD: Record<AccountType, string> = {
  bank: "bank",
  broker: "broker",
  mf_folio_set: "mutual fund",
  esop_plan: "ESOP",
  fd_platform: "FD",
  bond_platform: "bonds",
  epf: "EPF",
  ppf: "PPF",
  nps: "NPS",
  credit_card: "credit card",
  physical: "physical",
  property: "property",
};

/**
 * The plan source an account belongs to: a source of the account's own type first, then any other. Within each, a match
 * on the institution beats one on the name, which beats one only the account's type supplies; ties go to the earlier
 * source. Null when nothing matches.
 */
export function sourceForAccount(account: AccountLike): PlanSource | null {
  const both = `${account.institution} ${account.name}`;
  const typed = `${both} ${TYPE_WORD[account.type]}`;
  let best: PlanSource | null = null;
  let bestScore = -1;
  for (const s of PLAN_SOURCES) {
    const same = s.accountType === account.type;
    const m = s.institutionMatch;
    const how = m.test(account.institution) ? 2 : m.test(account.name) || m.test(both) ? 1 : same && m.test(typed) ? 0 : -1;
    if (how < 0) continue;
    const score = (same ? 3 : 0) + how;
    if (score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  return best;
}

/** The statement that itemises the money of each source's own account type. */
const STATEMENT_BY_SOURCE: Readonly<Record<string, string>> = {
  "hdfc-bank": "bank-statement-hdfc",
  "axis-bank": "bank-statement-axis",
  "canara-bank": "bank-statement-canara",
  "boi-savings": "bank-statement-boi",
  "jupiter-bank": "bank-statement-jupiter",
  "dbs-singapore": "bank-statement-dbs",
  "hdfc-card": "card-statement-hdfc",
  "axis-card": "card-statement-axis",
  "amex-card": "card-statement-amex",
  "icici-card": "card-statement-icici",
  "sbi-card": "card-statement-sbi",
  zerodha: "zerodha-funds-statement",
  "hdfc-securities": "hdfcsec-ledger",
  "indmoney-us": "indmoney-us-statement",
  equitylist: "equitylist-grants",
};

/** A deposit's or a platform's own document, by the source its institution belongs to (whatever the account's type). */
const PLATFORM_BY_SOURCE: Readonly<Record<string, string>> = {
  "stable-bonds": "stable-bonds-report",
  "stable-fds": "stable-fd-receipts",
  "wint-wealth": "wint-holdings",
  "bajaj-finance": "company-fd-statement",
  "lic-housing-finance": "company-fd-statement",
  "mahindra-finance": "company-fd-statement",
  "shriram-finance": "company-fd-statement",
  "sundaram-finance": "company-fd-statement",
  "boi-fds": "fd-advice-boi",
  "boi-savings": "fd-advice-boi",
  "hdfc-bank": "fd-advice-hdfc",
  "axis-bank": "fd-advice-axis",
  "canara-bank": "fd-advice-canara",
};

function platformGuide(sourceId: string | undefined, type: AccountType): string {
  const known = sourceId === undefined ? undefined : PLATFORM_BY_SOURCE[sourceId];
  return known ?? (type === "fd_platform" ? "fd-advice" : "account-statement");
}

/** The guide id of the statement that itemises the account's money; `account-statement` when the institution is unknown. */
export function statementGuideFor(account: AccountLike): string {
  const s = sourceForAccount(account);
  const same = s !== null && s.accountType === account.type ? s.id : undefined;
  switch (account.type) {
    case "mf_folio_set":
      return "cams-cas";
    case "ppf":
      return "ppf-statement";
    case "epf":
      return "epf-passbook";
    case "nps":
      return "nps-transactions";
    case "fd_platform":
    case "bond_platform":
      return platformGuide(s?.id, account.type);
    case "physical":
      return same === "digital-gold" ? "digital-gold-statement" : "physical-gold-list";
    default:
      return (same !== undefined ? STATEMENT_BY_SOURCE[same] : undefined) ?? "account-statement";
  }
}

/**
 * The document that shows what the account holds. A demat broker: the depository CAS (never the broker's own holdings
 * export); funds: the CAMS / KFintech CAS; a deposit or bond platform, or FDs kept in a bank account: the platform's
 * or bank's own deposit document. Where the institution's own statement lists the holding (a US broker outside Indian
 * demat, EPF, PPF, NPS units, grants, a digital gold balance), that statement; otherwise a dated
 * manual value.
 */
export function holdingsGuideFor(account: AccountLike): string {
  const s = sourceForAccount(account);
  const same = s !== null && s.accountType === account.type ? s.id : undefined;
  switch (account.type) {
    case "broker":
      return same === "indmoney-us" ? "indmoney-us-statement" : "depository-cas";
    case "mf_folio_set":
      return "cams-cas";
    case "fd_platform":
    case "bond_platform":
      return platformGuide(s?.id, account.type);
    case "bank":
      // a bank account holds deposits, if anything: their terms and month-end values are in the bank's deposit document
      return platformGuide(s?.id, "fd_platform");
    case "epf":
    case "ppf":
    case "nps":
      return statementGuideFor(account);
    case "esop_plan":
      return (same !== undefined ? STATEMENT_BY_SOURCE[same] : undefined) ?? "manual-valuation";
    case "physical":
      return same === "digital-gold" ? "digital-gold-statement" : "manual-valuation";
    default:
      return "manual-valuation";
  }
}

// -- Accounts the guides name -------------------------------------------------------------------------------------------

/** An account a guide says to import into, as the app would create it. */
export interface CatalogueAccount {
  institution: string;
  name: string;
  type: AccountType;
  currency: string;
  country: string;
  /** Its own guide: the first whose `account` starts with it, else the first naming it. */
  guideId: string;
  /** Every guide naming it, its own first: a file of any of them may go into it. */
  guideIds: string[];
  /** The plan source that guide belongs to, if any. */
  sourceId: string | null;
}

const CURRENCY_WORD = /\b(INR|USD|SGD|EUR|GBP|AED)\b/;

/** "Inst · Name" pairs in a guide's `account`, with the words after each name up to the next pair (where its currency is said). */
function accountPairs(text: string): { institution: string; name: string; after: string }[] {
  const out: { institution: string; name: string; after: string }[] = [];
  // "SafeGold (or the provider) · …": an alternative in brackets is not part of the name
  text = text.replace(/\s*\(or\b[^)]*\)/g, "");
  const re = /([^;()·]*?)\s+·\s+([^;(),·]+)/g;
  const found = [...text.matchAll(re)];
  found.forEach((m, k) => {
    // the institution is the last run of words before the dot: after "then", "into", "(and", "(or …)" dropped
    const before = m[1]!.replace(/\([^)]*\)/g, " ").split(/\b(?:then|into|and)\b/).pop()!.replace(/[(),]/g, " ").replace(/\s+/g, " ").trim();
    const name = m[2]!.trim();
    const end = k + 1 < found.length ? found[k + 1]!.index! : text.length;
    out.push({ institution: before, name, after: text.slice(m.index! + m[0].length, end) });
  });
  return out;
}

let catalogueAccountsCache: CatalogueAccount[] | null = null;

/**
 * Every account the guides name ("Import into"), once, in guide order: institution and name as written, the type of the guide
 * that names it first (its own guide: "Wint Wealth · Bonds" is a bond platform, though the depository guide names it too), and
 * the currency said beside it ("SGD", "cash in USD"), else INR. Placeholders ("<employer>") are not accounts the app can make.
 */
export function catalogueAccounts(): CatalogueAccount[] {
  if (catalogueAccountsCache) return catalogueAccountsCache;
  const sourceOfGuide = new Map<string, string>();
  for (const s of PLAN_SOURCES) for (const g of s.guides) if (!sourceOfGuide.has(g)) sourceOfGuide.set(g, s.id);
  // an account's own guide: the first whose `account` starts with it
  const own = new Map<string, { type: AccountType; guideId: string }>();
  for (const g of DOCUMENT_GUIDES) {
    const first = g.account ? accountPairs(g.account)[0] : undefined;
    if (first && g.accountType) {
      const key = `${first.institution} · ${first.name}`;
      if (!own.has(key)) own.set(key, { type: g.accountType, guideId: g.id });
    }
  }
  const out: CatalogueAccount[] = [];
  const seen = new Map<string, CatalogueAccount>();
  const named = new Map<string, CatalogueAccount[]>();
  for (const g of DOCUMENT_GUIDES) {
    if (!g.account || !g.accountType) continue;
    for (const p of accountPairs(g.account)) {
      if (/[<>]/.test(p.institution) || /[<>]/.test(p.name) || !p.institution) continue;
      const key = `${p.institution} · ${p.name}`;
      const currency = CURRENCY_WORD.exec(`${p.name} ${p.after}`)?.[1] ?? "INR";
      const typeKey = `${key}|${currency}`;
      let a = seen.get(typeKey);
      if (!a) {
        const home = own.get(key);
        const guideId = home?.guideId ?? g.id;
        const sourceId = sourceOfGuide.get(guideId) ?? sourceOfGuide.get(g.id) ?? null;
        a = { institution: p.institution, name: p.name, type: home?.type ?? g.accountType, currency, country: sourceId === "dbs-singapore" ? "SG" : "IN", guideId, guideIds: [guideId], sourceId };
        seen.set(typeKey, a);
        out.push(a);
      }
      if (!a.guideIds.includes(g.id)) a.guideIds.push(g.id);
      const list = named.get(g.id) ?? [];
      if (!list.includes(a)) list.push(a);
      named.set(g.id, list);
    }
  }
  catalogueAccountsCache = out;
  accountsOfGuideCache = named;
  return out;
}

let accountsOfGuideCache: Map<string, CatalogueAccount[]> | null = null;

/** The catalogue accounts a guide names, in the order it names them (its "Import into" first). */
export function accountsOfGuide(guideId: string): CatalogueAccount[] {
  if (!accountsOfGuideCache) catalogueAccounts();
  return accountsOfGuideCache?.get(guideId) ?? [];
}

/** The plan source a guide belongs to (the first that lists it), or null. */
export function sourceOfGuide(guideId: string): PlanSource | null {
  return PLAN_SOURCES.find((s) => s.guides.includes(guideId)) ?? null;
}
