// Zerodha Console → Funds → Statement (ledger), XLSX/CSV:
//   particulars, posting_date, cost_center, voucher_type, debit, credit, net_balance
//
// What we take from it and why:
//   DEPOSIT / WITHDRAWAL  fund transfers to/from the bank ("Funds added using UPI",
//                         "Payout of …") — these pair with bank rows via transfer_links.
//   FEE                   AMC, DP charges, call & trade, payment-gateway charges,
//                         delayed-payment charges. A *reversal* of a fee is a credit;
//                         it is emitted as FEE with a negative amount so the cash
//                         position comes out right (engine applies −amount).
//   TAX                   TDS / stamp duty / STT lines where they appear standalone.
//   DIVIDEND / INTEREST   when the ledger shows one ("Dividend …"); rare — Indian
//                         dividends normally go to the bank.
//   skipped               "Net obligation …" / "Bill for …" settlement lines: they are
//                         the cash leg of trades the tradebook already carries (plus
//                         contract-note charges, see known gaps). Emitting them too
//                         would double-count every trade. "Opening Balance" is skipped
//                         as well — opening balances are a user decision — but a
//                         non-zero one is flagged so the cash gap is entered, not discovered
//                         later as a reconciliation mismatch.
// A balance checkpoint is taken from the latest-dated net_balance, skipped rows included.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { parseDate } from "../generic/parse";
import type { InstrumentRef } from "../toTransactions";
import type { CanonicalRow } from "../types";
import { cellAt, dec, emptyResult, finishResult, findColumn, gridFor, isBlankRow, isPdfInput, rawOf } from "../bespoke/helpers";
import type { BespokeParser, ParseInput } from "../bespoke/types";
import { withHints, zerodhaHints } from "../accountHints";

interface Cols {
  particulars: number;
  postingDate: number;
  costCenter: number;
  voucherType: number;
  debit: number;
  credit: number;
  netBalance: number;
}

function columns(headers: readonly string[]): Cols {
  return {
    particulars: findColumn(headers, ["particulars", "narration", "description"]),
    postingDate: findColumn(headers, ["posting date", "date"]),
    costCenter: findColumn(headers, ["cost center", "cost centre"]),
    voucherType: findColumn(headers, ["voucher type"]),
    debit: findColumn(headers, ["debit", "debit amount", "dr"]),
    credit: findColumn(headers, ["credit", "credit amount", "cr"]),
    netBalance: findColumn(headers, ["net balance", "balance", "running balance"]),
  };
}

const HEADERS = { required: ["particulars", "posting date", "debit", "credit", "net balance"] };

function detectScore(input: ParseInput): number {
  if (isPdfInput(input)) return 0;
  const grid = gridFor(input, HEADERS);
  if (!grid) return 0;
  const c = columns(grid.headers);
  // "particulars" + "posting_date" + "net_balance" is Zerodha's vocabulary; a generic bank
  // statement with debit/credit/balance but "Narration"/"Date" headers must not score.
  if (findColumn(grid.headers, ["particulars"]) < 0 || findColumn(grid.headers, ["posting date"]) < 0) return 0;
  if (c.debit < 0 || c.credit < 0 || findColumn(grid.headers, ["net balance"]) < 0) return 0;
  let score = 0.85;
  if (c.voucherType >= 0) score += 0.05;
  if (c.costCenter >= 0) score += 0.05;
  if (/ledger|funds/i.test(input.filename)) score += 0.05;
  return Math.min(1, score);
}

type Classified =
  | { kind: "skip"; reason: string; warn: boolean }
  | { kind: "row"; type: CanonicalRow["type"]; amount: Dec; instrumentRef?: InstrumentRef };

const SKIP_SETTLEMENT = /net obligation|bill for|contract note|obligation for|settlement of (trades|equity|f&o)/i;
const DEPOSIT_RE = /funds added|fund transfer from|pay-?in|funds transferred from|received from|transfer in|credited by/i;
const WITHDRAWAL_RE = /payout|funds withdrawn|withdraw|pay-?out|transferred to bank|transfer to bank/i;
const DIVIDEND_RE = /dividend/i;
const INTEREST_RE = /\binterest\b/i;
const FEE_RE = /\bamc\b|dp charges|call ?(?:&|and) ?trade|brokerage|charges?|\bfee\b|payment gateway|delayed payment|penalty|reversal|subscription/i;
const TAX_RE = /\btds\b|tax deducted|securities transaction tax|\bstt\b|stamp duty/i;

/** "Dividend received for INFY" / "Dividend on TCS" → INFY / TCS. */
function symbolFromNarration(particulars: string): string | undefined {
  const m = particulars.match(/(?:dividend|interest)\b[^A-Z0-9]*(?:received\s+)?(?:for|on|of|from)\s+([A-Z][A-Z0-9&-]{1,20})/i);
  return m?.[1]?.toUpperCase();
}

function classify(particulars: string, voucherType: string, debit: Dec, credit: Dec): Classified {
  const p = particulars.trim();
  const vt = voucherType.toLowerCase();
  if (/^opening balance/i.test(p)) return { kind: "skip", reason: "opening balance", warn: false };
  if (debit.isZero() && credit.isZero()) return { kind: "skip", reason: "zero amount", warn: false };

  // Income credits first: "Dividend received from INFY" contains a transfer phrase ("received from")
  // but is a dividend. An interest credit that is a fee reversal ("reversal of … interest") stays a FEE.
  if (DIVIDEND_RE.test(p) && credit.gt(0)) {
    const symbol = symbolFromNarration(p);
    return { kind: "row", type: "DIVIDEND", amount: credit, ...(symbol ? { instrumentRef: { symbol } } : {}) };
  }
  if (INTEREST_RE.test(p) && credit.gt(0) && !FEE_RE.test(p)) {
    const symbol = symbolFromNarration(p);
    return { kind: "row", type: "INTEREST", amount: credit, ...(symbol ? { instrumentRef: { symbol } } : {}) };
  }
  // Transfers: "Quarterly settlement - funds transferred to bank" is a payout, not a trade settlement.
  if (DEPOSIT_RE.test(p) && credit.gt(0)) return { kind: "row", type: "DEPOSIT", amount: credit };
  if (WITHDRAWAL_RE.test(p) && debit.gt(0)) return { kind: "row", type: "WITHDRAWAL", amount: debit };
  if (SKIP_SETTLEMENT.test(p)) return { kind: "skip", reason: "trade settlement (tradebook carries it)", warn: false };
  // Fee rules before tax: "AMC … incl. GST" is a charge, not a tax line.
  if (FEE_RE.test(p)) return { kind: "row", type: "FEE", amount: debit.gt(0) ? debit : credit.neg() };
  if (TAX_RE.test(p)) return { kind: "row", type: "TAX", amount: debit.gt(0) ? debit : credit.neg() };
  if (INTEREST_RE.test(p) && debit.gt(0)) return { kind: "row", type: "FEE", amount: debit }; // interest charged on a debit balance
  // Voucher type as a fallback signal: bank vouchers are transfers even with an odd narration.
  if (/bank receipt/.test(vt) && credit.gt(0)) return { kind: "row", type: "DEPOSIT", amount: credit };
  if (/bank payment/.test(vt) && debit.gt(0)) return { kind: "row", type: "WITHDRAWAL", amount: debit };
  return { kind: "skip", reason: "unrecognised narration", warn: true };
}

export const zerodhaLedger: BespokeParser = {
  id: "zerodha_ledger",
  label: "Zerodha Console ledger (funds statement)",
  accountTypes: ["broker"],

  async detect(input) {
    return detectScore(input);
  },

  async parse(input, opts) {
    const result = emptyResult();
    const grid = gridFor(input, HEADERS);
    if (!grid) {
      result.warnings.push("Not a tabular file");
      return result;
    }
    const c = columns(grid.headers);
    if (c.particulars < 0 || c.postingDate < 0 || c.debit < 0 || c.credit < 0) {
      result.warnings.push("Missing one of particulars / posting_date / debit / credit");
      return result;
    }
    const currency = opts.accountCurrency || "INR";

    let latest: { date: IsoDate; balance: Dec } | null = null;
    for (const [rowIndex, row] of grid.rows.entries()) {
      if (isBlankRow(row)) continue;
      const sheetRow = grid.headerRow + 2 + rowIndex;
      const particulars = cellAt(row, c.particulars);
      const date = parseDate(cellAt(row, c.postingDate), "auto");
      const debit = dec(cellAt(row, c.debit)) ?? ZERO;
      const credit = dec(cellAt(row, c.credit)) ?? ZERO;
      const balance = dec(cellAt(row, c.netBalance));
      if (!date) {
        if (particulars && !/^(total|closing)/i.test(particulars)) result.warnings.push(`Row ${sheetRow}: no posting date ("${particulars}"); skipped`);
        continue;
      }
      // Checkpoint candidate: the statement's last known balance, settlement rows included.
      if (balance !== null && (!latest || date >= latest.date)) latest = { date, balance };

      const cls = classify(particulars, cellAt(row, c.voucherType), debit.abs(), credit.abs());
      if (cls.kind === "skip") {
        if (cls.warn) result.warnings.push(`Row ${sheetRow}: ${cls.reason}: "${particulars}" (Dr ${debit.toFixed()} / Cr ${credit.toFixed()}); skipped`);
        if (cls.reason === "opening balance" && balance !== null && !balance.isZero()) {
          result.warnings.push(`Row ${sheetRow}: opening balance of ${balance.toFixed()} on ${date} — the ledger does not start from zero; enter an OPENING_BALANCE for this account's cash`);
        }
        continue;
      }
      const raw = rawOf(grid, row);
      if (cls.amount.isNegative()) raw.reversal = "true";
      const canonical: CanonicalRow = {
        tradeDate: date,
        type: cls.type,
        amount: cls.amount,
        fees: ZERO,
        taxes: ZERO,
        currency,
        narration: particulars,
        rowIndex,
        raw,
      };
      if (balance !== null) canonical.balance = balance;
      if (cls.instrumentRef) canonical.instrumentRef = cls.instrumentRef;
      result.rows.push(canonical);
    }

    if (latest) result.checkpoints.push({ date: latest.date, kind: "balance", value: latest.balance, currency });
    return withHints(finishResult(result), zerodhaHints(input));
  },
};
