// Built-in column-mapping presets for bank and card statement exports.
//
// A preset is recognised by its header signature: every listed header must be present in the
// parsed grid, compared case-, whitespace- and dot-insensitively so "Withdrawal Amt." and
// "WITHDRAWAL AMT" both match. The longest matching signature wins. `toColumnMapping` then
// rebinds the preset's column names to the grid's actual spelling, because `applyMapping`
// looks columns up by exact header text.
//
// `confidence` is honest provenance: "known" presets follow a real export's layout, which the invented
// one in fixtures/ copies; "guess" presets are reconstructed from memory of the issuer's layout and need a real
// header row from the user before they can be promoted.
//
// Type rules are direction-scoped: FEE/TAX rules only catch debits and INTEREST/DIVIDEND/
// CARD_PAYMENT/refund rules only credits, so a "REFUND OF SMS CHARGES" credit stays a deposit and
// a "CASHBACK REVERSAL" debit stays a spend. A rule without a direction would override the sign.

import type { AccountType } from "@/core/model/enums";
import type { ColumnMapping, TypeRule } from "../generic/mapping";
import type { Grid } from "../types";

export type PresetConfidence = "known" | "guess";

export interface BuiltinPreset {
  id: string;
  institution: string;
  label: string;
  accountType: AccountType;
  confidence: PresetConfidence;
  /** Headers that must all be present (compared via `normaliseHeader`). */
  headerSignature: string[];
  mapping: Omit<ColumnMapping, "headerRow" | "currency">;
  /** What the user should check before trusting a "guess". */
  notes?: string;
}

/** Lower-case, no whitespace, no dots: "Withdrawal Amt." → "withdrawalamt". */
export function normaliseHeader(h: string): string {
  // "Closing Balance*" carries a footnote marker in HDFC's PDF; dots and spaces vary between exports.
  return h.toLowerCase().replace(/[\s.*]+/g, "");
}

// -- Shared rule sets -----------------------------------------------------------

/**
 * Savings-account narrations. Order matters: first match wins. The FEE rules read the bank's own lines: on a transfer that
 * names the other side (UPI, IMPS, NEFT to somebody) the same words are what the payer typed, and `applyMapping` passes
 * the FEE rules over (`paidToSomebody`).
 */
export const BANK_TYPE_RULES: TypeRule[] = [
  // Credits that mention a fee word: keep them as deposits rather than flipping them to FEE.
  { pattern: "\\bREVERS(AL|ED)?\\b|\\bWAIVE[DR]?\\b", type: "DEPOSIT", direction: "credit" },
  // A tax paid to the government (a GST or income-tax challan) is money leaving, not a charge of the account: before the
  // fee rule, whose "GST" means the GST a bank adds to its own charges. A GST challan paid by net banking prints "GST/" and the
  // challan's identification number (CIN), with no word "payment"
  {
    pattern: "GST\\s*COLLECTION|GST\\s*PAYMENT|GSTPAYMENT|\\bCPIN\\b|\\bGST\\/.*\\bCIN\\b|\\bCHALLAN\\b|INCOME\\s*TAX|ADVANCE\\s*TAX|SELF\\s*ASSESSMENT|\\bCBDT\\b|TIN[-\\s]?NSDL|\\bOLTAS\\b|TAX\\s*PAYMENT|E-?PAY\\s*TAX",
    type: "WITHDRAWAL",
    direction: "debit",
  },
  { pattern: "\\bFEES?\\b", type: "FEE", direction: "debit" },
  { pattern: "\\bTDS\\b|TAX\\s+DEDUCTED", type: "TAX", direction: "debit" },
  {
    pattern:
      "^INT\\.?\\s*PD|\\bINT\\.?\\s*PD\\b|\\bINT\\.?\\s*PAID\\b|CREDIT\\s+INTEREST|INTEREST\\s+CAPITALI|INTEREST\\s+(CREDIT|EARNED|PAID)|\\bSB\\s*INT(EREST)?\\b|\\bSAVINGS?\\s+INT(EREST)?\\b|\\bFD\\s+INT(EREST)?\\b",
    type: "INTEREST",
    direction: "credit",
  },
  {
    pattern:
      "\\bCHARGES?\\b|\\bCHRGS?\\b|\\bCHGS?\\b|\\bGST\\b|\\bDEMAT\\s+AMC\\b|\\bAMC\\s+CHARGES?\\b|SMS\\s+(ALERT\\s+)?CHG|DEBIT\\s+CARD\\s+FEE|ANNUAL\\s+FEE|SERVICE\\s+CHARGE|\\bPENAL\\b|MIN\\s*BAL|NON[-\\s]?MAINT",
    type: "FEE",
    direction: "debit",
  },
  { pattern: "\\bDIVIDEND\\b|\\bDIV\\b", type: "DIVIDEND", direction: "credit" },
];

/** Credit-card narrations. CARD_PAYMENT is the only inflow type on a card, so refunds and cashback use it too. */
export const CARD_TYPE_RULES: TypeRule[] = [
  { pattern: "WAIVER|REVERS(AL|ED)|REFUND|CASH\\s*BACK|CREDIT\\s+ADJUSTMENT", type: "CARD_PAYMENT", direction: "credit" },
  {
    pattern:
      "\\bFEES?\\b|\\bCHARGES?\\b|\\bGST\\b|\\bIGST\\b|\\bCGST\\b|\\bSGST\\b|SURCHARGE|LATE\\s+PAYMENT|FINANCE\\s+CHARGE|\\bINTEREST\\b|OVER\\s*LIMIT|MARK[-\\s]?UP|SERVICE\\s+TAX|RENEWAL|MEMBERSHIP|JOINING",
    type: "FEE",
    direction: "debit",
  },
  {
    pattern:
      "PAYMENT\\s+RECEIVED|THANK\\s*YOU|\\bAUTOPAY\\b|AUTO\\s*PAY|AUTO\\s*DEBIT|\\bBILLDESK\\b|\\bCRED\\b|\\bBBPS\\b|NEFT.*PAYMENT|IMPS.*PAYMENT|PAYMENT.*(NEFT|IMPS|UPI)|ONLINE\\s+PAYMENT|PAYMENT\\s+CREDIT|INFINITY\\s+PAYMENT|MOBILE\\s+PAYMENT",
    type: "CARD_PAYMENT",
    direction: "credit",
  },
];

/** Opening/closing/total lines that carry a date or an amount and would otherwise become rows. */
export const BANK_SKIP_ROW = "\\b(opening|closing)\\s+balance\\b|balance\\s+(b/f|c/f|brought\\s+forward|carried\\s+forward)|^\\s*(grand\\s+)?total\\b|statement\\s+summary";
export const CARD_SKIP_ROW = "\\b(opening|closing|previous|outstanding)\\s+balance\\b|^\\s*total\\b|minimum\\s+(amount\\s+)?due|payment\\s+due|statement\\s+summary|credit\\s+limit";

// -- Presets -------------------------------------------------------------------

export const BUILTIN_PRESETS: readonly BuiltinPreset[] = [
  {
    id: "hdfc_savings_pdf",
    institution: "HDFC Bank",
    label: "HDFC Bank savings statement (PDF)",
    accountType: "bank",
    confidence: "known",
    headerSignature: ["Date", "Narration", "Withdrawal Amount", "Deposit Amount", "Closing Balance"],
    mapping: {
      version: 1,
      date: "Date",
      dateFormat: "DD/MM/YYYY",
      amount: { mode: "debit_credit", debit: "Withdrawal Amount", credit: "Deposit Amount" },
      balance: "Closing Balance",
      narration: "Narration",
      typeRules: BANK_TYPE_RULES,
      skipRowPattern: BANK_SKIP_ROW,
    },
    notes: "Verified on a real NetBanking PDF statement: Date, Narration, Chq./Ref.No., Value Dt, Withdrawal Amount, Deposit Amount, Closing Balance*.",
  },
  {
    id: "hdfc_savings",
    institution: "HDFC Bank",
    label: "HDFC Bank savings statement (Amt. headers)",
    accountType: "bank",
    confidence: "known",
    headerSignature: ["Date", "Narration", "Withdrawal Amt.", "Deposit Amt.", "Closing Balance"],
    mapping: {
      version: 1,
      date: "Date",
      dateFormat: "DD/MM/YY",
      amount: { mode: "debit_credit", debit: "Withdrawal Amt.", credit: "Deposit Amt." },
      balance: "Closing Balance",
      narration: "Narration",
      typeRules: BANK_TYPE_RULES,
      skipRowPattern: BANK_SKIP_ROW,
    },
    notes: "Abbreviated headers, two-digit years: the XLS export, and NetBanking's PDF with handles masked by asterisks and narrations cut every 40 characters.",
  },
  {
    id: "axis_savings",
    institution: "Axis Bank",
    label: "Axis Bank savings statement (XLS)",
    accountType: "bank",
    confidence: "known",
    headerSignature: ["Tran Date", "PARTICULARS", "DR", "CR", "BAL"],
    mapping: {
      version: 1,
      date: "Tran Date",
      dateFormat: "auto",
      amount: { mode: "debit_credit", debit: "DR", credit: "CR" },
      balance: "BAL",
      narration: "PARTICULARS",
      typeRules: BANK_TYPE_RULES,
      skipRowPattern: BANK_SKIP_ROW,
    },
    notes: "Verified on real NetBanking XLS exports: SRL NO, Tran Date, CHQNO, PARTICULARS, DR, CR, BAL, SOL.",
  },
  {
    id: "axis_savings_pdf",
    institution: "Axis Bank",
    label: "Axis Bank monthly e-statement (PDF)",
    accountType: "bank",
    confidence: "known",
    headerSignature: ["Date", "Transaction Details", "Withdrawal", "Deposits", "Balance"],
    mapping: {
      version: 1,
      date: "Date",
      dateFormat: "DD-MM-YYYY",
      amount: { mode: "debit_credit", debit: "Withdrawal", credit: "Deposits" },
      balance: "Balance",
      narration: "Transaction Details",
      typeRules: BANK_TYPE_RULES,
      skipRowPattern: BANK_SKIP_ROW,
    },
    notes: "Verified on real e-mailed relationship statements: the savings table is Date, Transaction Details, Chq No., Withdrawal, Deposits, Balance, between an Opening Balance line and Closing Balance / Total lines; deposit, interest and card sections follow it.",
  },
  {
    id: "axis_savings_typed",
    institution: "Axis Bank",
    label: "Axis Bank savings statement (Amount + Dr/Cr column)",
    accountType: "bank",
    confidence: "guess",
    headerSignature: ["Tran Date", "Particulars", "Amount(INR)", "Dr/Cr", "Balance(INR)"],
    mapping: {
      version: 1,
      date: "Tran Date",
      dateFormat: "auto",
      amount: { mode: "typed", column: "Amount(INR)", typeColumn: "Dr/Cr", debitValues: ["DR", "Dr", "D", "DEBIT"] },
      balance: "Balance(INR)",
      narration: "Particulars",
      typeRules: BANK_TYPE_RULES,
      skipRowPattern: BANK_SKIP_ROW,
    },
    notes: "Layout of fixtures/generic/axis_like.csv; a synthetic sample, not a real export.",
  },
  {
    id: "canara_savings",
    institution: "Canara Bank",
    label: "Canara Bank savings statement",
    accountType: "bank",
    confidence: "known",
    headerSignature: ["Txn Date", "Description", "Branch Code", "Debit", "Credit", "Balance"],
    mapping: {
      version: 1,
      date: "Txn Date",
      dateFormat: "auto",
      amount: { mode: "debit_credit", debit: "Debit", credit: "Credit" },
      balance: "Balance",
      narration: "Description",
      typeRules: BANK_TYPE_RULES,
      skipRowPattern: BANK_SKIP_ROW,
    },
    notes: "Verified on real NetBanking CSV exports: Txn Date, Value Date, Cheque No., Description, Branch Code, Debit, Credit, Balance; every cell wrapped as =\"…\".",
  },
  {
    id: "boi_savings",
    institution: "Bank of India",
    label: "Bank of India savings statement",
    accountType: "bank",
    confidence: "guess",
    headerSignature: ["Transaction Date", "Value Date", "Narration", "Debit", "Credit", "Balance"],
    mapping: {
      version: 1,
      date: "Transaction Date",
      dateFormat: "auto",
      amount: { mode: "debit_credit", debit: "Debit", credit: "Credit" },
      balance: "Balance",
      narration: "Narration",
      typeRules: BANK_TYPE_RULES,
      skipRowPattern: BANK_SKIP_ROW,
    },
    notes: "Needs a real BOI export to confirm the header names and whether dates carry a time.",
  },
  {
    id: "jupiter_federal",
    institution: "Jupiter",
    label: "Jupiter (Federal Bank) account statement (XLSX)",
    accountType: "bank",
    confidence: "known",
    headerSignature: ["Date", "Value Date", "Particulars", "Tran Type", "Withdrawals", "Deposits", "Balance"],
    mapping: {
      version: 1,
      date: "Date",
      dateFormat: "DD/MM/YYYY",
      amount: { mode: "debit_credit", debit: "Withdrawals", credit: "Deposits" },
      balance: "Balance",
      narration: "Particulars",
      typeRules: BANK_TYPE_RULES,
      skipRowPattern: BANK_SKIP_ROW,
    },
    notes:
      "Verified on the app's XLSX account statements: an account-details block, then Date, Value Date, Particulars, Tran Type, Cheque Details, Withdrawals, Deposits, Balance, Dr/Cr, a row of asterisks, an Opening Balance row, the rows oldest first and a GRAND TOTAL. Dr/Cr says the row's side, not the balance's. A narration longer than 42 characters is broken over lines inside its cell; the break is read as a space. Money moved to a Pot leaves the balance and is a withdrawal here.",
  },
  {
    id: "dbs_sg",
    institution: "DBS",
    label: "DBS Singapore iBanking CSV",
    accountType: "bank",
    confidence: "guess",
    headerSignature: ["Transaction Date", "Reference", "Debit Amount", "Credit Amount", "Transaction Ref1"],
    mapping: {
      version: 1,
      date: "Transaction Date",
      dateFormat: "DD MMM YYYY",
      amount: { mode: "debit_credit", debit: "Debit Amount", credit: "Credit Amount" },
      narration: "Transaction Ref1",
      narrationExtra: ["Transaction Ref2", "Transaction Ref3"],
      typeRules: BANK_TYPE_RULES,
      skipRowPattern: BANK_SKIP_ROW,
    },
    notes: "DBS splits the narration across Transaction Ref1/Ref2/Ref3 (joined on import) and has no running balance column, so no checkpoint is recorded.",
  },
  // -- Credit cards --------------------------------------------------------------
  {
    id: "hdfc_card",
    institution: "HDFC Bank",
    label: "HDFC credit card statement",
    accountType: "credit_card",
    confidence: "guess",
    headerSignature: ["Date", "Transaction Description", "Amount (in Rs.)"],
    mapping: {
      version: 1,
      date: "Date",
      dateFormat: "auto",
      amount: { mode: "signed", column: "Amount (in Rs.)", debitIsNegative: false },
      narration: "Transaction Description",
      typeRules: CARD_TYPE_RULES,
      skipRowPattern: CARD_SKIP_ROW,
    },
    notes: "Credits carry a trailing Cr marker. Layout of fixtures/generic/card_like.csv; confirm against a real XLS.",
  },
  {
    id: "axis_card",
    institution: "Axis Bank",
    label: "Axis Bank credit card statement",
    accountType: "credit_card",
    confidence: "guess",
    headerSignature: ["Transaction Date", "Transaction Details", "Amount (INR)", "Debit/Credit"],
    mapping: {
      version: 1,
      date: "Transaction Date",
      dateFormat: "auto",
      amount: { mode: "typed", column: "Amount (INR)", typeColumn: "Debit/Credit", debitValues: ["Debit", "DEBIT", "DR", "Dr", "D"] },
      narration: "Transaction Details",
      typeRules: CARD_TYPE_RULES,
      skipRowPattern: CARD_SKIP_ROW,
    },
    notes: "Needs a real Axis card XLS to confirm.",
  },
  {
    id: "icici_amazon_card",
    institution: "ICICI Bank",
    label: "ICICI Amazon Pay credit card statement",
    accountType: "credit_card",
    confidence: "guess",
    headerSignature: ["Date", "Transaction Details", "Amount(in Rs)", "BillingAmountSign"],
    mapping: {
      version: 1,
      date: "Date",
      dateFormat: "auto",
      amount: { mode: "typed", column: "Amount(in Rs)", typeColumn: "BillingAmountSign", debitValues: ["DR", "Dr", "D", "DEBIT"] },
      narration: "Transaction Details",
      typeRules: CARD_TYPE_RULES,
      skipRowPattern: CARD_SKIP_ROW,
    },
    notes: "Needs a real ICICI card XLS to confirm BillingAmountSign values.",
  },
  {
    id: "sbi_card",
    institution: "SBI Card",
    label: "SBI Card statement",
    accountType: "credit_card",
    confidence: "guess",
    headerSignature: ["Date", "Transaction Description", "Amount (Rs.)", "Debit/Credit"],
    mapping: {
      version: 1,
      date: "Date",
      dateFormat: "auto",
      amount: { mode: "typed", column: "Amount (Rs.)", typeColumn: "Debit/Credit", debitValues: ["D", "DR", "Dr", "Debit", "DEBIT"] },
      narration: "Transaction Description",
      typeRules: CARD_TYPE_RULES,
      skipRowPattern: CARD_SKIP_ROW,
    },
    notes: "Needs a real SBI Card export to confirm.",
  },
  {
    id: "amex_card",
    institution: "Amex",
    label: "American Express statement CSV",
    accountType: "credit_card",
    confidence: "guess",
    headerSignature: ["Date", "Description", "Amount"],
    mapping: {
      version: 1,
      date: "Date",
      dateFormat: "auto",
      amount: { mode: "signed", column: "Amount", debitIsNegative: false },
      narration: "Description",
      typeRules: CARD_TYPE_RULES,
      skipRowPattern: CARD_SKIP_ROW,
    },
    notes: "Amex CSVs list charges positive and payments negative. The real file has more columns; only these three are required.",
  },
];

export function findBuiltinPreset(id: string): BuiltinPreset | undefined {
  return BUILTIN_PRESETS.find((p) => p.id === id);
}

export interface MatchPresetOptions {
  /** Only presets for this account type are considered: a card preset must never be proposed for a bank account. */
  accountType?: AccountType;
}

/**
 * The preset whose header signature is fully present in `grid.headers`, among those for
 * `opts.accountType` when given. Longest signature wins, then definition order. Null when
 * nothing matches (the column heuristic takes over).
 */
/** Header signatures of the presets that fit an account type: what a PDF table builder should prefer. */
export function headerSignatures(accountType?: AccountType): string[][] {
  return BUILTIN_PRESETS.filter((p) => accountType === undefined || p.accountType === accountType).map((p) => [...p.headerSignature]);
}

export function matchBuiltinPreset(grid: Grid, opts: MatchPresetOptions = {}): BuiltinPreset | null {
  const present = new Set(grid.headers.map(normaliseHeader));
  let best: BuiltinPreset | null = null;
  for (const p of BUILTIN_PRESETS) {
    if (opts.accountType !== undefined && p.accountType !== opts.accountType) continue;
    if (!p.headerSignature.every((h) => present.has(normaliseHeader(h)))) continue;
    if (best === null || p.headerSignature.length > best.headerSignature.length) best = p;
  }
  return best;
}

/** Resolve a preset column name to the grid's actual header text (same normalised form), else leave it. */
function rebind(name: string, grid: Grid): string {
  if (grid.headers.includes(name)) return name;
  const want = normaliseHeader(name);
  return grid.headers.find((h) => normaliseHeader(h) === want) ?? name;
}

/** Full ColumnMapping for this grid: header row from the grid, currency from the account, columns rebound to the grid's spelling. */
export function toColumnMapping(preset: BuiltinPreset, grid: Grid, currency: string): ColumnMapping {
  const m = preset.mapping;
  const amount: ColumnMapping["amount"] =
    m.amount.mode === "debit_credit"
      ? { mode: "debit_credit", debit: rebind(m.amount.debit, grid), credit: rebind(m.amount.credit, grid) }
      : m.amount.mode === "signed"
        ? { mode: "signed", column: rebind(m.amount.column, grid), debitIsNegative: m.amount.debitIsNegative }
        : { mode: "typed", column: rebind(m.amount.column, grid), typeColumn: rebind(m.amount.typeColumn, grid), debitValues: [...m.amount.debitValues] };
  const opt = (v: string | undefined): string | undefined => (v === undefined ? undefined : rebind(v, grid));
  const out: ColumnMapping = {
    version: 1,
    headerRow: grid.headerRow,
    date: rebind(m.date, grid),
    dateFormat: m.dateFormat,
    amount,
    currency,
  };
  if (m.dataStartRow !== undefined) out.dataStartRow = m.dataStartRow;
  if (m.sheet !== undefined) out.sheet = m.sheet;
  for (const key of ["balance", "balanceTypeColumn", "narration", "quantity", "price", "fees", "taxes", "symbol", "isin", "name"] as const) {
    const v = opt(m[key]);
    if (v !== undefined) out[key] = v;
  }
  if (m.narrationExtra) {
    // rebind each extra column; drop the ones this grid lacks instead of failing the whole mapping
    const extra = m.narrationExtra.map((n) => rebind(n, grid)).filter((n) => grid.headers.includes(n));
    if (extra.length) out.narrationExtra = extra;
  }
  if (m.typeRules) out.typeRules = m.typeRules.map((r) => ({ ...r }));
  if (m.skipRowPattern !== undefined) out.skipRowPattern = m.skipRowPattern;
  return out;
}
