// The documents that settle open items, and the import plan's sources. Pure data and lookups: no DB, no DOM.
//
// Guide text is shown to the user step by step under an open item: short sentences, "→" between navigation steps, the
// period to ask for, and passwords only to say the app asks at import and never stores them. There is
// deliberately no broker holdings export anywhere:
// holdings are rebuilt from the Tax P&L and checked against the depository CAS.
//
// The words themselves are in the catalog (src/strings/en/reconcile.json: `guides`, `planSources`, `planGroups`). A guide
// or a source here names each of its texts by key, and the object built from it asks the catalog for the text when it is read,
// never when this module loads, so it follows the language set by then. What code reads as data stays here as written: ids,
// institutions, the `account` a file goes into (parsed below, and the name accounts are created and matched by), file names.

import type { AccountType } from "@/core/model/enums";
import { loadPrivateGuideText, withPrivateText } from "./privateText";
import type { DocumentGuide, PlanGroup, PlanSource, StatementCadence } from "./types";
import { labelsOf, lazily } from "./lazyText";
import { t, type StringKey } from "@/strings";

/** The guides' general wording, before any text of your own (privateText.ts). */
export function generalGuides(): readonly DocumentGuide[] {
  return GENERAL_GUIDES;
}

// -- Document guides ----------------------------------------------------------------------------------------------------

/** A guide as written here: its texts by their keys in the catalog, everything else as the guide has it. */
type GuideSpec = Omit<DocumentGuide, "title" | "steps" | "format" | "range" | "notes" | "cadence"> & {
  title: StringKey;
  steps: StringKey;
  format: StringKey;
  range: StringKey;
  notes?: readonly StringKey[];
  cadence?: Omit<StatementCadence, "note"> & { note?: StringKey };
};

/** The guide a spec stands for: each text read from the catalog when it is asked for. */
function guideOf(spec: GuideSpec): DocumentGuide {
  const { title, steps, format, range, notes, cadence, ...rest } = spec;
  const guide = { ...rest } as DocumentGuide;
  lazily(guide, "title", () => t(title));
  lazily(guide, "steps", () => t(steps));
  lazily(guide, "format", () => t(format));
  lazily(guide, "range", () => t(range));
  if (notes) lazily(guide, "notes", () => notes.map((key) => t(key)));
  if (cadence) {
    const { note, ...when } = cadence;
    const built: StatementCadence = { ...when };
    if (note) lazily(built, "note", () => t(note));
    guide.cadence = built;
  }
  return guide;
}

// The general wording. Your own notes can stand in for a guide's text (privateText.ts).
const GUIDE_SPECS: readonly GuideSpec[] = [
  // Zerodha
  {
    id: "zerodha-funds-statement",
    cadence: { every: "year", availableAfterDays: 10 },
    institution: "Zerodha",
    title: "reconcile.guides.zerodhaFundsStatement.title",
    steps: "reconcile.guides.zerodhaFundsStatement.steps",
    format: "reconcile.guides.formats.xlsxCsv",
    range: "reconcile.guides.zerodhaFundsStatement.range",
    saveAs: "zerodha/zerodha-funds-statement-FY2025-26.xlsx",
    notes: [
      "reconcile.guides.zerodhaFundsStatement.note1",
      "reconcile.guides.zerodhaFundsStatement.note2",
    ],
    account: "Zerodha · Kite-Coin",
    accountType: "broker",
  },
  {
    id: "zerodha-tradebook-equity",
    cadence: { every: "quarter", availableAfterDays: 5, note: "reconcile.guides.zerodhaTradebookEquity.cadenceNote" },
    institution: "Zerodha",
    title: "reconcile.guides.zerodhaTradebookEquity.title",
    steps: "reconcile.guides.zerodhaTradebookEquity.steps",
    format: "reconcile.guides.formats.csvXlsxAlsoReads",
    range: "reconcile.guides.zerodhaTradebookEquity.range",
    saveAs: "zerodha/tradebook-<client id>-EQ-FY2025-26.csv",
    notes: [
      "reconcile.guides.zerodhaTradebookEquity.note1",
      "reconcile.guides.zerodhaTradebookEquity.note2",
      "reconcile.guides.zerodhaTradebookEquity.note3",
    ],
    account: "Zerodha · Kite-Coin",
    accountType: "broker",
  },
  {
    id: "zerodha-tradebook-mf",
    cadence: { every: "quarter", availableAfterDays: 5, note: "reconcile.guides.zerodhaTradebookMf.cadenceNote" },
    institution: "Zerodha",
    title: "reconcile.guides.zerodhaTradebookMf.title",
    steps: "reconcile.guides.zerodhaTradebookMf.steps",
    format: "reconcile.guides.formats.csvXlsxAlsoReads",
    range: "reconcile.guides.zerodhaTradebookMf.range",
    saveAs: "zerodha/tradebook-<client id>-MF-FY2025-26.csv",
    notes: [
      "reconcile.guides.zerodhaTradebookMf.note1",
      "reconcile.guides.zerodhaTradebookMf.note2",
    ],
    account: "Zerodha · Kite-Coin",
    accountType: "broker",
  },
  {
    id: "zerodha-taxpnl",
    cadence: { every: "quarter", availableAfterDays: 5, note: "reconcile.guides.zerodhaTaxpnl.cadenceNote" },
    institution: "Zerodha",
    title: "reconcile.guides.zerodhaTaxpnl.title",
    steps: "reconcile.guides.zerodhaTaxpnl.steps",
    format: "reconcile.guides.formats.xlsx",
    range: "reconcile.guides.zerodhaTaxpnl.range",
    saveAs: "zerodha/taxpnl-<client id>-2025_2026-Q1-Q4.xlsx",
    notes: [
      "reconcile.guides.zerodhaTaxpnl.note1",
      "reconcile.guides.zerodhaTaxpnl.note2",
      "reconcile.guides.zerodhaTaxpnl.note3",
      "reconcile.guides.zerodhaTaxpnl.note4",
    ],
    account: "Zerodha · Kite-Coin",
    accountType: "broker",
  },

  // Holdings and mutual funds
  {
    id: "depository-cas",
    cadence: { every: "month", availableAfterDays: 15, note: "reconcile.guides.depositoryCas.cadenceNote", activityOnly: { counts: "units", quiet: "half" } },
    institution: "CDSL / NSDL",
    title: "reconcile.guides.depositoryCas.title",
    steps:
      "reconcile.guides.depositoryCas.steps",
    format: "reconcile.guides.formats.pdfPassword",
    range: "reconcile.guides.depositoryCas.range",
    saveAs: "checkpoints/cdsl-nsdl-cas-2026-09.pdf",
    notes: [
      "reconcile.guides.depositoryCas.note1",
      "reconcile.guides.depositoryCas.note2",
      "reconcile.guides.depositoryCas.note3",
      "reconcile.guides.depositoryCas.note4",
      "reconcile.guides.depositoryCas.note5",
    ],
    account: "Zerodha · Kite-Coin; then Wint Wealth · Bonds; then CAMS KFintech · Folios",
    accountType: "broker",
  },
  {
    id: "cams-cas",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "CAMS / KFintech",
    title: "reconcile.guides.camsCas.title",
    steps:
      "reconcile.guides.camsCas.steps",
    format: "reconcile.guides.formats.pdfPassword",
    range: "reconcile.guides.camsCas.range",
    saveAs: "mf/cams-cas-detailed-2026-10-29.pdf",
    notes: [
      "reconcile.guides.camsCas.note1",
      "reconcile.guides.camsCas.note2",
      "reconcile.guides.camsCas.note3",
      "reconcile.guides.camsCas.note4",
      "reconcile.guides.camsCas.note5",
    ],
    account: "CAMS KFintech · Folios",
    accountType: "mf_folio_set",
  },

  // Bank statements
  {
    id: "bank-statement-hdfc",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "HDFC Bank",
    title: "reconcile.guides.bankStatementHdfc.title",
    steps: "reconcile.guides.bankStatementHdfc.steps",
    format: "reconcile.guides.formats.pdf",
    range: "reconcile.guides.bankStatementHdfc.range",
    saveAs: "banks/hdfc-<account>_<from>_TO_<today>.pdf",
    notes: [
      "reconcile.guides.bankStatementHdfc.note1",
      "reconcile.guides.bankStatementHdfc.note2",
      "reconcile.guides.shared.pdfPassword",
    ],
    account: "HDFC · Savings",
    accountType: "bank",
  },
  {
    id: "bank-statement-axis",
    cadence: { every: "month", availableAfterDays: 5, note: "reconcile.guides.bankStatementAxis.cadenceNote" },
    institution: "Axis Bank",
    title: "reconcile.guides.bankStatementAxis.title",
    steps:
      "reconcile.guides.bankStatementAxis.steps",
    format: "reconcile.guides.formats.pdfMonthlyXlsCurrentPeriod",
    range: "reconcile.guides.bankStatementAxis.range",
    saveAs: "banks/axis/2026-09.pdf",
    notes: [
      "reconcile.guides.bankStatementAxis.note1",
      "reconcile.guides.bankStatementAxis.note2",
      "reconcile.guides.bankStatementAxis.note3",
      "reconcile.guides.shared.pdfPassword",
    ],
    account: "Axis · Savings (and the Forex months into Axis · Forex, SGD)",
    accountType: "bank",
  },
  {
    id: "axis-forex-statement",
    institution: "Axis Bank",
    title: "reconcile.guides.axisForexStatement.title",
    steps:
      "reconcile.guides.axisForexStatement.steps",
    format: "reconcile.guides.formats.pdf",
    range: "reconcile.guides.axisForexStatement.range",
    saveAs: "banks/axis/forex-<yyyy-mm>.pdf",
    notes: ["reconcile.guides.axisForexStatement.note1", "reconcile.guides.shared.pdfPassword"],
    account: "Axis · Forex (SGD)",
    accountType: "bank",
  },
  {
    id: "bank-statement-canara",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "Canara Bank",
    title: "reconcile.guides.bankStatementCanara.title",
    steps: "reconcile.guides.bankStatementCanara.steps",
    format: "reconcile.guides.formats.csv",
    range: "reconcile.guides.bankStatementCanara.range",
    saveAs: "banks/canara/canara-savings-FY2025-26.csv",
    notes: ["reconcile.guides.bankStatementCanara.note1", "reconcile.guides.bankStatementCanara.note2"],
    account: "Canara · Savings",
    accountType: "bank",
  },
  {
    id: "bank-statement-jupiter",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "Jupiter",
    title: "reconcile.guides.bankStatementJupiter.title",
    steps: "reconcile.guides.bankStatementJupiter.steps",
    format: "reconcile.guides.formats.xlsx",
    range: "reconcile.guides.bankStatementJupiter.range",
    saveAs: "banks/jupiter/AccountStatement_01-JAN-2025_to_31-DEC-2025.xlsx",
    notes: ["reconcile.guides.bankStatementJupiter.note1", "reconcile.guides.bankStatementJupiter.note2"],
    account: "Jupiter · Savings",
    accountType: "bank",
  },
  {
    id: "bank-statement-boi",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "Bank of India",
    title: "reconcile.guides.bankStatementBoi.title",
    steps: "reconcile.guides.bankStatementBoi.steps",
    format: "reconcile.guides.formats.xlsCsvPdf",
    range: "reconcile.guides.bankStatementBoi.range",
    saveAs: "banks/boi/boi-savings-FY2025-26.xls",
    notes: ["reconcile.guides.bankStatementBoi.note1", "reconcile.guides.shared.pdfPassword"],
    account: "Bank of India · Savings",
    accountType: "bank",
  },
  {
    id: "bank-statement-dbs",
    cadence: { every: "month", availableAfterDays: 5 },
    institution: "DBS Bank (Singapore)",
    title: "reconcile.guides.bankStatementDbs.title",
    steps: "reconcile.guides.bankStatementDbs.steps",
    format: "reconcile.guides.formats.csvPdf",
    range: "reconcile.guides.bankStatementDbs.range",
    saveAs: "banks/dbs/dbs-2026-01.pdf",
    notes: ["reconcile.guides.bankStatementDbs.note1", "reconcile.guides.bankStatementDbs.note2"],
    account: "DBS · SGD savings (cash in SGD)",
    accountType: "bank",
  },

  // Card statements
  {
    id: "card-statement-hdfc",
    cadence: { every: "month", availableAfterDays: 3, anchor: "statement", note: "reconcile.guides.cardStatementHdfc.cadenceNote", activityOnly: { counts: "any" } },
    institution: "HDFC Bank",
    title: "reconcile.guides.cardStatementHdfc.title",
    steps: "reconcile.guides.cardStatementHdfc.steps",
    format: "reconcile.guides.formats.pdfXls",
    range: "reconcile.guides.cardStatementHdfc.range",
    saveAs: "cards/hdfc-card-2026-09.pdf",
    notes: ["reconcile.guides.cardStatementHdfc.note1", "reconcile.guides.shared.pdfPassword"],
    account: "HDFC · Credit card",
    accountType: "credit_card",
  },
  {
    id: "card-statement-axis",
    cadence: { every: "month", availableAfterDays: 3, anchor: "statement", note: "reconcile.guides.cardStatementAxis.cadenceNote", activityOnly: { counts: "any" } },
    institution: "Axis Bank",
    title: "reconcile.guides.cardStatementAxis.title",
    steps: "reconcile.guides.cardStatementAxis.steps",
    format: "reconcile.guides.formats.pdfXls",
    range: "reconcile.guides.cardStatementAxis.range",
    saveAs: "cards/axis-card-2026-09.pdf",
    notes: ["reconcile.guides.cardStatementAxis.note1", "reconcile.guides.shared.pdfPassword"],
    account: "Axis · Credit card",
    accountType: "credit_card",
  },
  {
    id: "card-statement-amex",
    cadence: { every: "month", availableAfterDays: 3, anchor: "statement", note: "reconcile.guides.cardStatementAmex.cadenceNote", activityOnly: { counts: "any" } },
    institution: "American Express",
    title: "reconcile.guides.cardStatementAmex.title",
    steps: "reconcile.guides.cardStatementAmex.steps",
    format: "reconcile.guides.formats.csvXlsPdf",
    range: "reconcile.guides.cardStatementAmex.range",
    saveAs: "cards/amex-2026-09.csv",
    notes: ["reconcile.guides.cardStatementAmex.note1"],
    account: "American Express · Card",
    accountType: "credit_card",
  },
  {
    id: "card-statement-icici",
    cadence: { every: "month", availableAfterDays: 3, anchor: "statement", note: "reconcile.guides.cardStatementIcici.cadenceNote", activityOnly: { counts: "any" } },
    institution: "ICICI Bank",
    title: "reconcile.guides.cardStatementIcici.title",
    steps: "reconcile.guides.cardStatementIcici.steps",
    format: "reconcile.guides.formats.pdfXls",
    range: "reconcile.guides.cardStatementIcici.range",
    saveAs: "cards/icici-amazonpay-card-2026-09.pdf",
    notes: ["reconcile.guides.shared.pdfPassword"],
    account: "ICICI · Amazon Pay credit card",
    accountType: "credit_card",
  },
  {
    id: "card-statement-sbi",
    cadence: { every: "month", availableAfterDays: 3, anchor: "statement", note: "reconcile.guides.cardStatementSbi.cadenceNote", activityOnly: { counts: "any" } },
    institution: "SBI Card",
    title: "reconcile.guides.cardStatementSbi.title",
    steps: "reconcile.guides.cardStatementSbi.steps",
    format: "reconcile.guides.formats.pdfXls",
    range: "reconcile.guides.cardStatementSbi.range",
    saveAs: "cards/sbi-card-2026-09.pdf",
    notes: ["reconcile.guides.shared.pdfPassword"],
    account: "SBI Card · Credit card",
    accountType: "credit_card",
  },

  // Deposits and bonds
  {
    id: "fd-advice",
    noReader: true,
    institution: "The bank or NBFC",
    title: "reconcile.guides.fdAdvice.title",
    steps: "reconcile.guides.fdAdvice.steps",
    format: "reconcile.guides.formats.pdfScreenshot",
    range: "reconcile.guides.fdAdvice.range",
    notes: [
      "reconcile.guides.fdAdvice.note1",
      "reconcile.guides.fdAdvice.note2",
    ],
  },
  {
    id: "fd-advice-hdfc",
    institution: "HDFC Bank",
    title: "reconcile.guides.fdAdviceHdfc.title",
    steps: "reconcile.guides.fdAdviceHdfc.steps",
    format: "reconcile.guides.formats.pdf",
    range: "reconcile.guides.fdAdviceHdfc.range",
    saveAs: "banks/hdfc/hdfc-fd-summary-2026-10-28.pdf",
    notes: [
      "reconcile.guides.fdAdviceHdfc.note1",
      "reconcile.guides.fdAdviceHdfc.note2",
      "reconcile.guides.shared.pdfPassword",
    ],
    account: "HDFC · Savings",
    accountType: "bank",
  },
  {
    id: "fd-advice-axis",
    institution: "Axis Bank",
    title: "reconcile.guides.fdAdviceAxis.title",
    steps:
      "reconcile.guides.fdAdviceAxis.steps",
    format: "reconcile.guides.formats.pdf",
    range: "reconcile.guides.fdAdviceAxis.range",
    saveAs: "banks/axis/2026-09.pdf",
    notes: ["reconcile.guides.fdAdviceAxis.note1", "reconcile.guides.shared.pdfPassword"],
    account: "Axis · Savings",
    accountType: "bank",
  },
  {
    id: "fd-advice-canara",
    noReader: true,
    institution: "Canara Bank",
    title: "reconcile.guides.fdAdviceCanara.title",
    steps: "reconcile.guides.fdAdviceCanara.steps",
    format: "reconcile.guides.formats.pdfScreenshot",
    range: "reconcile.guides.fdAdviceCanara.range",
    notes: ["reconcile.guides.fdAdviceCanara.note1", "reconcile.guides.fdAdviceCanara.note2"],
    account: "Canara · Savings",
    accountType: "bank",
  },
  {
    id: "fd-advice-boi",
    noReader: true,
    institution: "Bank of India",
    title: "reconcile.guides.fdAdviceBoi.title",
    steps: "reconcile.guides.fdAdviceBoi.steps",
    format: "reconcile.guides.formats.pdfScreenshot",
    range: "reconcile.guides.fdAdviceBoi.range",
    saveAs: "deposits/boi/boi-fd-<deposit number tail>.pdf",
    notes: ["reconcile.guides.fdAdviceBoi.note1", "reconcile.guides.fdAdviceBoi.note2"],
    account: "Bank of India · FDs",
    accountType: "fd_platform",
  },
  {
    id: "bond-terms",
    institution: "Issuer / platform / NSDL",
    title: "reconcile.guides.bondTerms.title",
    steps:
      "reconcile.guides.bondTerms.steps",
    format: "reconcile.guides.formats.pdfWebPageScreenshot",
    range: "reconcile.guides.bondTerms.range",
    notes: [
      "reconcile.guides.bondTerms.note1",
      "reconcile.guides.bondTerms.note2",
    ],
  },

  // Gold and manual values
  {
    id: "gold-invoice",
    institution: "Jeweller / BIS",
    title: "reconcile.guides.goldInvoice.title",
    steps:
      "reconcile.guides.goldInvoice.steps",
    format: "reconcile.guides.formats.pdfPhoto",
    range: "reconcile.guides.goldInvoice.range",
    notes: [
      "reconcile.guides.goldInvoice.note1",
      "reconcile.guides.goldInvoice.note2",
    ],
  },
  {
    id: "manual-valuation",
    institution: "Wherever the value is shown",
    title: "reconcile.guides.manualValuation.title",
    steps: "reconcile.guides.manualValuation.steps",
    format: "reconcile.guides.formats.screenshotPdf",
    range: "reconcile.guides.manualValuation.range",
    notes: ["reconcile.guides.manualValuation.note1", "reconcile.guides.manualValuation.note2"],
  },
  {
    id: "manual-template",
    institution: "You",
    title: "reconcile.guides.manualTemplate.title",
    steps:
      "reconcile.guides.manualTemplate.steps",
    format: "reconcile.guides.formats.csv",
    range: "reconcile.guides.manualTemplate.range",
    saveAs: "own/my-trades.csv",
    notes: [
      "reconcile.guides.manualTemplate.note1",
      "reconcile.guides.manualTemplate.note2",
      "reconcile.guides.manualTemplate.note3",
      "reconcile.guides.manualTemplate.note4",
      "reconcile.guides.manualTemplate.note5",
      "reconcile.guides.manualTemplate.note6",
    ],
  },
  {
    id: "ghostfolio-activities",
    institution: "Ghostfolio, Maybe",
    title: "reconcile.guides.ghostfolioActivities.title",
    steps:
      "reconcile.guides.ghostfolioActivities.steps",
    format: "reconcile.guides.formats.jsonCsv",
    range: "reconcile.guides.ghostfolioActivities.range",
    saveAs: "stocks/ghostfolio-export.json",
    notes: [
      "reconcile.guides.ghostfolioActivities.note1",
      "reconcile.guides.ghostfolioActivities.note2",
    ],
  },

  // Plan guides
  {
    id: "stable-bonds-report",
    cadence: { every: "quarter", availableAfterDays: 10, note: "reconcile.guides.stableBondsReport.cadenceNote" },
    institution: "Stable Money (Stable Bonds)",
    title: "reconcile.guides.stableBondsReport.title",
    steps: "reconcile.guides.stableBondsReport.steps",
    format: "reconcile.guides.formats.pdf",
    range: "reconcile.guides.stableBondsReport.range",
    saveAs: "bonds/investment-report_FY25-26_Stable_Bonds_2026-12-20.pdf",
    notes: [
      "reconcile.guides.stableBondsReport.note1",
      "reconcile.guides.stableBondsReport.note2",
      "reconcile.guides.stableBondsReport.note3",
      "reconcile.guides.stableBondsReport.note4",
    ],
    account: "Stable Money · Bonds",
    accountType: "bond_platform",
  },
  {
    id: "stable-fd-receipts",
    noReader: true,
    institution: "Stable Money (partner banks and NBFCs)",
    title: "reconcile.guides.stableFdReceipts.title",
    steps:
      "reconcile.guides.stableFdReceipts.steps",
    format: "reconcile.guides.formats.pdf",
    range: "reconcile.guides.stableFdReceipts.range",
    saveAs: "deposits/stable-money-fd-<partner>-<start date>.pdf",
    notes: [
      "reconcile.guides.stableFdReceipts.note1",
      "reconcile.guides.stableFdReceipts.note2",
      "reconcile.guides.shared.pdfPassword",
    ],
    account: "Stable Money · FDs",
    accountType: "fd_platform",
  },
  {
    id: "wint-holdings",
    cadence: { every: "quarter", availableAfterDays: 10, note: "reconcile.guides.wintHoldings.cadenceNote" },
    institution: "Wint Wealth",
    title: "reconcile.guides.wintHoldings.title",
    steps: "reconcile.guides.wintHoldings.steps",
    format: "reconcile.guides.formats.xlsx",
    range: "reconcile.guides.wintHoldings.range",
    saveAs: "bonds/WintWealth_Report_INVESTMENT_TRANSACTIONS_ALL_TIME.xlsx",
    notes: [
      "reconcile.guides.wintHoldings.note1",
      "reconcile.guides.wintHoldings.note2",
      "reconcile.guides.wintHoldings.note3",
      "reconcile.guides.wintHoldings.note4",
      "reconcile.guides.wintHoldings.note5",
    ],
    account: "Wint Wealth · Bonds",
    accountType: "bond_platform",
  },
  {
    id: "ppf-statement",
    cadence: { every: "year", availableAfterDays: 15, note: "reconcile.guides.ppfStatement.cadenceNote" },
    institution: "Canara Bank",
    title: "reconcile.guides.ppfStatement.title",
    steps: "reconcile.guides.ppfStatement.steps",
    format: "reconcile.guides.formats.csvPdf",
    range: "reconcile.guides.ppfStatement.range",
    saveAs: "retirement/ppf-canara-statement.pdf",
    notes: ["reconcile.guides.ppfStatement.note1", "reconcile.guides.ppfStatement.note2"],
    account: "Canara · PPF",
    accountType: "ppf",
  },
  {
    id: "epf-passbook",
    cadence: { every: "quarter", availableAfterDays: 15, note: "reconcile.guides.epfPassbook.cadenceNote" },
    institution: "EPFO",
    title: "reconcile.guides.epfPassbook.title",
    steps:
      "reconcile.guides.epfPassbook.steps",
    format: "reconcile.guides.formats.pdfXls",
    range: "reconcile.guides.epfPassbook.range",
    saveAs: "retirement/epf-passbook-<member-id>.pdf",
    notes: [
      "reconcile.guides.epfPassbook.note1",
      "reconcile.guides.epfPassbook.note2",
      "reconcile.guides.epfPassbook.note3",
      "reconcile.guides.epfPassbook.note4",
    ],
    account: "EPFO · <employer>, one account per Member ID",
    accountType: "epf",
  },
  {
    id: "nps-transactions",
    cadence: { every: "quarter", availableAfterDays: 10 },
    institution: "Protean CRA (NPS)",
    title: "reconcile.guides.npsTransactions.title",
    steps: "reconcile.guides.npsTransactions.steps",
    format: "reconcile.guides.formats.pdfCsv",
    range: "reconcile.guides.npsTransactions.range",
    saveAs: "retirement/nps-tier1-2026-27.csv",
    notes: ["reconcile.guides.npsTransactions.note1", "reconcile.guides.npsTransactions.note2", "reconcile.guides.shared.pdfPassword"],
    account: "NPS · Tier I (and NPS · Tier II)",
    accountType: "nps",
  },
  {
    id: "company-fd-statement",
    noReader: true,
    institution: "The company",
    title: "reconcile.guides.companyFdStatement.title",
    steps:
      "reconcile.guides.companyFdStatement.steps",
    format: "reconcile.guides.formats.pdf",
    range: "reconcile.guides.companyFdStatement.range",
    saveAs: "deposits/<company>/fd-statement.pdf",
    notes: [
      "reconcile.guides.companyFdStatement.note1",
      "reconcile.guides.companyFdStatement.note2",
      "reconcile.guides.companyFdStatement.note3",
      "reconcile.guides.shared.pdfPassword",
    ],
    account: "<company> · FDs",
    accountType: "fd_platform",
  },
  {
    id: "equitylist-grants",
    cadence: { every: "year", availableAfterDays: 15, note: "reconcile.guides.equitylistGrants.cadenceNote" },
    institution: "EquityList",
    title: "reconcile.guides.equitylistGrants.title",
    steps: "reconcile.guides.equitylistGrants.steps",
    format: "reconcile.guides.formats.csvXlsx",
    range: "reconcile.guides.equitylistGrants.range",
    saveAs: "us/equitylist-grants-2026-10-29.csv",
    notes: [
      "reconcile.guides.equitylistGrants.note1",
      "reconcile.guides.equitylistGrants.note2",
    ],
    account: "EquityList · <company> ESOP",
    accountType: "esop_plan",
  },
  {
    id: "indmoney-us-statement",
    cadence: { every: "year", availableAfterDays: 15 },
    institution: "INDmoney",
    title: "reconcile.guides.indmoneyUsStatement.title",
    steps:
      "reconcile.guides.indmoneyUsStatement.steps",
    format: "reconcile.guides.formats.xlsxCsv",
    range: "reconcile.guides.indmoneyUsStatement.range",
    saveAs: "us/indmoney-trades-report-2026.xlsx",
    notes: [
      "reconcile.guides.indmoneyUsStatement.note1",
      "reconcile.guides.indmoneyUsStatement.note2",
      "reconcile.guides.indmoneyUsStatement.note3",
    ],
    account: "INDmoney · US Stocks (cash in USD)",
    accountType: "broker",
  },
  {
    id: "digital-gold-statement",
    noReader: true,
    institution: "SafeGold / MMTC-PAMP / Augmont",
    title: "reconcile.guides.digitalGoldStatement.title",
    steps:
      "reconcile.guides.digitalGoldStatement.steps",
    format: "reconcile.guides.formats.pdfScreenshot",
    range: "reconcile.guides.digitalGoldStatement.range",
    saveAs: "gold/digital-gold-2026-10-29.pdf",
    notes: [
      "reconcile.guides.digitalGoldStatement.note1",
      "reconcile.guides.digitalGoldStatement.note2",
    ],
    account: "SafeGold (or the provider) · Digital gold",
    accountType: "physical",
  },
  {
    id: "physical-gold-list",
    noReader: true,
    institution: "You",
    title: "reconcile.guides.physicalGoldList.title",
    steps:
      "reconcile.guides.physicalGoldList.steps",
    format: "reconcile.guides.formats.enteredByHand",
    range: "reconcile.guides.physicalGoldList.range",
    notes: ["reconcile.guides.physicalGoldList.note1"],
    account: "Bank Locker · Physical Gold",
    accountType: "physical",
  },
  {
    id: "hdfcsec-trades",
    institution: "HDFC Securities",
    title: "reconcile.guides.hdfcsecTrades.title",
    steps: "reconcile.guides.hdfcsecTrades.steps",
    format: "reconcile.guides.formats.xls",
    range: "reconcile.guides.shared.fullHistory",
    saveAs: "hdfcsec/hdfcsec-trades-FY2025-26.xls",
    notes: ["reconcile.guides.hdfcsecTrades.note1", "reconcile.guides.hdfcsecTrades.note2"],
    account: "HDFC Securities · Demat",
    accountType: "broker",
  },
  {
    id: "hdfcsec-ledger",
    institution: "HDFC Securities",
    title: "reconcile.guides.hdfcsecLedger.title",
    steps: "reconcile.guides.hdfcsecLedger.steps",
    format: "reconcile.guides.formats.xls",
    range: "reconcile.guides.shared.fullHistory",
    saveAs: "hdfcsec/hdfcsec-ledger-FY2025-26.xls",
    notes: ["reconcile.guides.hdfcsecLedger.note1"],
    account: "HDFC Securities · Demat",
    accountType: "broker",
  },

  // Tax documents (src/core/taxdocs): no account's statements, so no account, no cadence and no plan source. The folder import
  // reads them wherever they are kept; `saveAs` suggests one folder a kind under tax/.
  {
    id: "tax-ais",
    institution: "Income Tax Department",
    title: "reconcile.guides.taxAis.title",
    steps: "reconcile.guides.taxAis.steps",
    format: "reconcile.guides.formats.pdfPassword",
    range: "reconcile.guides.taxShared.everyYear",
    saveAs: "tax/ais/ais-FY2025-26.pdf",
    notes: ["reconcile.guides.taxShared.password", "reconcile.guides.taxShared.noAccount"],
  },
  {
    id: "tax-tis",
    institution: "Income Tax Department",
    title: "reconcile.guides.taxTis.title",
    steps: "reconcile.guides.taxTis.steps",
    format: "reconcile.guides.formats.pdfPassword",
    range: "reconcile.guides.taxShared.everyYear",
    saveAs: "tax/tis/tis-FY2025-26.pdf",
    notes: ["reconcile.guides.taxShared.password", "reconcile.guides.taxShared.noAccount"],
  },
  {
    id: "tax-return",
    institution: "Income Tax Department",
    title: "reconcile.guides.taxReturn.title",
    steps: "reconcile.guides.taxReturn.steps",
    format: "reconcile.guides.taxReturn.format",
    range: "reconcile.guides.taxReturn.range",
    saveAs: "tax/returns/itr-AY2026-27.json",
    notes: ["reconcile.guides.taxShared.noAccount"],
  },
  {
    id: "tax-intimation",
    institution: "Income Tax Department",
    title: "reconcile.guides.taxIntimation.title",
    steps: "reconcile.guides.taxIntimation.steps",
    format: "reconcile.guides.formats.pdfPassword",
    range: "reconcile.guides.taxIntimation.range",
    saveAs: "tax/intimation/intimation-AY2026-27.pdf",
    notes: ["reconcile.guides.taxIntimation.note1", "reconcile.guides.taxShared.password", "reconcile.guides.taxShared.noAccount"],
  },

  // Fallback
  {
    id: "account-statement",
    institution: "The institution",
    title: "reconcile.guides.accountStatement.title",
    steps: "reconcile.guides.accountStatement.steps",
    format: "reconcile.guides.formats.csvXlsPdf",
    range: "reconcile.guides.accountStatement.range",
    notes: ["reconcile.guides.shared.pdfPassword"],
  },
];

const GENERAL_GUIDES: readonly DocumentGuide[] = GUIDE_SPECS.map(guideOf);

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

/** A plan source as written here: its title by its key in the catalog. */
type PlanSourceSpec = Omit<PlanSource, "title"> & { title: StringKey };

const PLAN_SOURCE_SPECS: readonly PlanSourceSpec[] = [
  // Banks
  {
    id: "axis-bank",
    institution: "Axis Bank",
    title: "reconcile.planSources.axisBank",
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
    title: "reconcile.planSources.boiSavings",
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
    title: "reconcile.planSources.canaraBank",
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
    title: "reconcile.planSources.dbsSingapore",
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
    title: "reconcile.planSources.hdfcBank",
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
    title: "reconcile.planSources.jupiterBank",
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
    title: "reconcile.planSources.hdfcSecurities",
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
    title: "reconcile.planSources.zerodha",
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
    title: "reconcile.planSources.depositoryCas",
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
    title: "reconcile.planSources.stableBonds",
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
    title: "reconcile.planSources.wintWealth",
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
    title: "reconcile.planSources.bajajFinance",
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
    title: "reconcile.planSources.boiFds",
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
    title: "reconcile.planSources.licHousingFinance",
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
    title: "reconcile.planSources.mahindraFinance",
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
    title: "reconcile.planSources.shriramFinance",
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
    title: "reconcile.planSources.stableFds",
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
    title: "reconcile.planSources.sundaramFinance",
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
    title: "reconcile.planSources.ppfCanara",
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
    title: "reconcile.planSources.epf",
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
    title: "reconcile.planSources.nps",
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
    title: "reconcile.planSources.camsKfintech",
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
    title: "reconcile.planSources.equitylist",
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
    title: "reconcile.planSources.indmoneyUs",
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
    title: "reconcile.planSources.digitalGold",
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
    title: "reconcile.planSources.physicalGold",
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
    title: "reconcile.planSources.amexCard",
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
    title: "reconcile.planSources.axisCard",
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
    title: "reconcile.planSources.hdfcCard",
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
    title: "reconcile.planSources.iciciCard",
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
    title: "reconcile.planSources.sbiCard",
    group: "cards",
    accountType: "credit_card",
    institutionMatch: named(String.raw`sbi[\W_]*cards?|(?:sbi|state[\W_]*bank[\W_]*of[\W_]*india)(?![a-z])${CARD_LATER}`),
    narrationWords: [said(String.raw`sbi\s*(?:credit\s*)?cards?`)],
    guides: ["card-statement-sbi"],
    importOrder: null,
  },
];

export const PLAN_SOURCES: readonly PlanSource[] = PLAN_SOURCE_SPECS.map(({ title, ...rest }) => lazily({ ...rest } as PlanSource, "title", () => t(title)));

/** A plan source's title as the pages show it, by its id; null for an id no source has. */
export function planSourceTitle(sourceId: string): string | null {
  return PLAN_SOURCES.find((s) => s.id === sourceId)?.title ?? null;
}

const PLAN_GROUP_KEY: Record<PlanGroup, StringKey> = {
  banks: "reconcile.planGroups.banks",
  cards: "reconcile.planGroups.cards",
  broker: "reconcile.planGroups.broker",
  mf: "reconcile.planGroups.mf",
  us: "reconcile.planGroups.us",
  fixed_income: "reconcile.planGroups.fixedIncome",
  retirement: "reconcile.planGroups.retirement",
  gold: "reconcile.planGroups.gold",
  checkpoints: "reconcile.planGroups.crossChecks",
};

/** What a group of the import plan is called. */
export const planGroupLabel = (group: PlanGroup): string => t(PLAN_GROUP_KEY[group]);

/** The same as a map, for code that reads it as one: each label is asked for when it is read. */
export const PLAN_GROUP_LABELS: Record<PlanGroup, string> = labelsOf(PLAN_GROUP_KEY);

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
