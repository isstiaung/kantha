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
//   skipped               "Net settlement for Equity …" / "Net obligation …" / "Bill for …": the
//                         cash leg of trades the tradebook already carries (plus contract-note
//                         charges, which the Tax P&L books per year). Fund purchases and
//                         redemptions through Coin ("MF purchase by …", "AMCMF purchase …",
//                         "Investment in … with settlement no", "MF Redemption for … STT-NO"):
//                         the cash leg of the fund tradebook's rows. Emitting them too
//                         would double-count every trade. "Opening Balance" is skipped as well
//                         (a non-zero one is flagged).
//   orders                a security bought outside the exchange: "Funds blocked for Government
//                         Securities / T-Bills / SGB order <code>", less "Difference in … purchase
//                         price reversed <code>". A T-bill's units are its face value ÷ 100 (the
//                         money blocked is the face), so it is a BUY, and its maturity (the code
//                         prints the day) a MATURITY paid to the bank when the statement covers that
//                         day and shows no credit of it. A G-sec's or an SGB's units the statement
//                         does not show: it is an order the reconstruction books when it finds
//                         them.
//   INTEREST              an overnight liquid fund's return: what came back above what went in.
// Fee and tax lines carry the shared key of Zerodha's account lines: the Tax P&L lists the same
// lines in its "Other Debits and Credits" sheet. Rows carry no running balance: it moves
// with the skipped settlement lines too, so no chain of statements can be judged on it.
// A balance checkpoint is taken from the latest-dated net_balance, skipped rows included.

import { D, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { parseDate } from "../generic/parse";
import type { InstrumentRef } from "../toTransactions";
import type { CanonicalRow } from "../types";
import { ZERODHA_ACCOUNT_LINES } from "../hash";
import { cellAt, dec, emptyResult, finishResult, findColumn, gridAt, gridFor, isBlankRow, isPdfInput, rawOf } from "../bespoke/helpers";
import type { BespokeParser, BrokerOrder, InstrumentSeen, ParseInput } from "../bespoke/types";
import { withHints, zerodhaHints } from "../accountHints";
import { money as showMoney } from "@/strings/format";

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

const SKIP_SETTLEMENT = /net obligation|bill for|contract note|obligation for|settlement of (trades|equity|f&o)|^net settlement\s+for\b/i;
/** The cash leg of a fund bought or sold through Coin: the fund tradebook carries the trade. */
/** A contract note's brokerage on a bond or T-bill order: the Tax P&L books it in the year's brokerage and GST. */
const SKIP_CONTRACT_CHARGE = /^brokerage charges for\b/i;
const SKIP_FUND_LEG = /^(?:amc)?mf purchase by\b|^investment in .+ with settlement no|^mf redemption for\b/i;
const ORDER_RE = /^funds blocked for (government securities|t-bills|sgb) order\s*-?\s*([A-Z0-9]+)/i;
const ORDER_REVERSAL_RE = /^difference in (?:government securities|t-bills|sgb) purchase price reversed\s*-?\s*([A-Z0-9]+)/i;
const OVERNIGHT_RE = /^overnight liquid fund (investment|redemption)\b/i;
/**
 * Whether money back from the overnight fund is this investment's: put in on an earlier day (the fund is redeemed each morning and
 * bought again each evening, so a day's own investment is the next one), within a week (a weekend and holidays), and back within
 * 1% of what went in. Anything else is some other investment's money, one a missing file holds.
 */
export function overnightReturns(put: { date: IsoDate; amount: Dec }, back: { date: IsoDate; amount: Dec }): boolean {
  if (put.date >= back.date) return false;
  const days = (Date.parse(`${back.date}T00:00:00Z`) - Date.parse(`${put.date}T00:00:00Z`)) / 86_400_000;
  return days <= 7 && back.amount.minus(put.amount).abs().lte(put.amount.times("0.01"));
}

/** What money swept into the overnight fund is held as while the file that shows it back is not in: a rupee a unit, at cost. */
export const OVERNIGHT_FUND = { symbol: "OVERNIGHT", name: "Overnight liquid fund" } as const;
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
  if (SKIP_FUND_LEG.test(p)) return { kind: "skip", reason: "fund trade (the fund tradebook carries it)", warn: false };
  if (SKIP_CONTRACT_CHARGE.test(p)) return { kind: "skip", reason: "contract charge (the Tax P&L books the year's)", warn: false };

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

function orderKind(what: string): BrokerOrder["kind"] {
  return /t-bills/i.test(what) ? "tbill" : /sgb/i.test(what) ? "sgb" : "gsec";
}

/** "91T150224" → 2024-02-15: a T-bill's code ends in its maturity day (ddmmyy). */
export function tbillMaturity(code: string): IsoDate | null {
  const m = code.match(/^\d{2,3}T(\d{2})(\d{2})(\d{2})$/i);
  if (!m) return null;
  const iso = `20${m[3]}-${m[2]}-${m[1]}`;
  return parseDate(iso, "auto") === iso ? iso : null;
}

/** The period the statement prints above its table ("Ledger for Equity from 2023-04-01 to 2024-03-31"): what it covers. */
function printedPeriod(input: ParseInput): { from: IsoDate; to: IsoDate; scope?: string } | null {
  const top = gridAt(input, 0);
  if (!top) return null;
  const text = [top.headers, ...top.rows.slice(0, 60)].flat().join(" ");
  const m = text.match(/from\s+(\d{4}-\d{2}-\d{2})\s+to\s+(\d{4}-\d{2}-\d{2})/i);
  if (!m || m[1]! > m[2]!) return null;
  // the segment it is for ("Ledger for Equity …", "Ledger for Commodity …"): two segments' statements of one year are not one file
  const segment = text.match(/ledger for\s+(.+?)\s+from\s+\d{4}-/i)?.[1]?.trim();
  return { from: m[1]!, to: m[2]!, ...(segment ? { scope: segment.toLowerCase() } : {}) };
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
    const tbills: InstrumentSeen[] = [];
    const orders = new Map<string, { code: string; kind: BrokerOrder["kind"]; blocked: Dec; returned: Dec; blockedOn: IsoDate; settledOn: IsoDate | null; rowIndex: number }>();
    const overnightIn: { amount: Dec; date: IsoDate; particulars: string; rowIndex: number; raw: Record<string, string> }[] = [];
    for (const [rowIndex, row] of grid.rows.entries()) {
      if (isBlankRow(row)) continue;
      const sheetRow = grid.headerRow + 2 + rowIndex;
      const particulars = cellAt(row, c.particulars);
      const date = parseDate(cellAt(row, c.postingDate), "auto");
      const debit = dec(cellAt(row, c.debit)) ?? ZERO;
      const credit = dec(cellAt(row, c.credit)) ?? ZERO;
      const balance = dec(cellAt(row, c.netBalance));
      if (!date) {
        // the statement opens and closes with undated balance lines (the files join: each opens at the last one's close)
        if (particulars && !/^(total|closing|opening balance)/i.test(particulars)) result.warnings.push(`Row ${sheetRow}: no posting date ("${particulars}"); skipped`);
        continue;
      }
      // Checkpoint candidate: the statement's last known balance, settlement rows included.
      if (balance !== null && (!latest || date >= latest.date)) latest = { date, balance };

      const order = particulars.match(ORDER_RE);
      if (order && debit.gt(0)) {
        const code = order[2]!.toUpperCase();
        const o = orders.get(code) ?? { code, kind: orderKind(order[1]!), blocked: ZERO, returned: ZERO, blockedOn: date, settledOn: null as IsoDate | null, rowIndex };
        o.blocked = o.blocked.plus(debit.abs());
        orders.set(code, o);
        continue;
      }
      const back = particulars.match(ORDER_REVERSAL_RE);
      if (back && credit.gt(0)) {
        const code = back[1]!.toUpperCase();
        const o = orders.get(code);
        if (o) {
          o.returned = o.returned.plus(credit.abs());
          o.settledOn = date;
        } else if (/t-bills/i.test(particulars)) {
          // the difference on an order blocked in the previous file: the T-bill was bought there at the money blocked, so what comes
          // back is part of what it earns (its discount)
          result.rows.push({ tradeDate: date, type: "INTEREST", amount: credit.abs(), fees: ZERO, taxes: ZERO, currency, narration: particulars, instrumentRef: { symbol: code }, rowIndex, raw: rawOf(grid, row) });
        } else {
          // the order is in the previous file: what comes back lowers its cost (brokerOrders nets an order's lines by code)
          (result.orders ??= []).push({ date, code, kind: orderKind(particulars.match(/government securities|t-bills|sgb/i)?.[0] ?? ""), amount: credit.abs().neg() });
        }
        continue;
      }
      // a T-bill's face credited back here (the statement names its code): the maturity step books it here, not to the bank
      const billBack = credit.gt(0) ? particulars.match(/\b(\d{2,3}T\d{6})\b/i) : null;
      if (billBack && !DEPOSIT_RE.test(particulars)) {
        (result.orders ??= []).push({ date, code: billBack[1]!.toUpperCase(), kind: "tbill", amount: credit.abs(), credit: true });
        continue;
      }
      const overnight = particulars.match(OVERNIGHT_RE);
      if (overnight) {
        if (/investment/i.test(overnight[1]!)) overnightIn.push({ amount: debit.abs(), date, particulars, rowIndex, raw: rawOf(grid, row) });
        else {
          // the oldest investment this can be the return of (overnightReturns): never one of its own day
          const at = overnightIn.findIndex((p) => overnightReturns(p, { date, amount: credit.abs() }));
          const put = at >= 0 ? overnightIn.splice(at, 1)[0]!.amount : null;
          const gain = put ? credit.abs().minus(put) : null;
          if (gain === null) {
            // its investment is in the previous file: kept with the import, and booked against that investment once both are in
            (result.overnight ??= []).push({ date, amount: credit.abs() });
            result.warnings.push(`Row ${sheetRow}: an overnight fund redemption of ${showMoney(credit.abs(), currency)} whose investment is not in this file; its return is booked when the file that shows the investment is in`);
          } else if (!gain.isZero()) result.rows.push({ tradeDate: date, type: gain.gt(0) ? "INTEREST" : "FEE", amount: gain.abs(), fees: ZERO, taxes: ZERO, currency, narration: `${particulars}: return on ${put!.toFixed(2)}`, rowIndex, raw: rawOf(grid, row) });
        }
        continue;
      }
      const cls = classify(particulars, cellAt(row, c.voucherType), debit.abs(), credit.abs());
      if (cls.kind === "skip") {
        if (cls.warn) result.warnings.push(`Row ${sheetRow}: ${cls.reason}: "${particulars}" (Dr ${showMoney(debit, currency)} / Cr ${showMoney(credit, currency)}); skipped`);
        if (cls.reason === "opening balance" && balance !== null && !balance.isZero()) {
          result.warnings.push(`Row ${sheetRow}: opening balance of ${showMoney(balance, currency)} on ${date} — the ledger does not start from zero; enter an OPENING_BALANCE for this account's cash`);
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
      if (cls.instrumentRef) canonical.instrumentRef = cls.instrumentRef;
      // the same charge the Tax P&L lists in its "Other Debits and Credits" sheet: one line, whichever file comes first
      if (cls.type === "FEE" || cls.type === "TAX") canonical.dedupeAs = ZERODHA_ACCOUNT_LINES;
      result.rows.push(canonical);
    }

    for (const o of orders.values()) {
      const cost = o.blocked.minus(o.returned);
      const on = o.settledOn ?? o.blockedOn;
      (result.orders ??= []).push({ date: on, code: o.code, kind: o.kind, amount: cost });
      if (o.kind !== "tbill") continue;
      // a T-bill: the money blocked is its face value, ₹100 a unit; it matures on the day its code prints (91T150224: 15 Feb 2024)
      const units = o.blocked.div(100);
      const maturity = tbillMaturity(o.code);
      const name = `${o.code.match(/^\d+/)?.[0] ?? ""}-day T-bill${maturity ? ` maturing ${maturity}` : ""}`;
      const ref = { symbol: o.code, name };
      result.rows.push({ tradeDate: on, type: "BUY", amount: cost, quantity: units, price: cost.div(units).toDecimalPlaces(6), fees: ZERO, taxes: ZERO, currency, narration: `${name}: ${units.toFixed()} units bought for ${cost.toFixed(2)} (${o.blocked.toFixed(2)} blocked, ${o.returned.toFixed(2)} returned)`, instrumentRef: ref, rowIndex: o.rowIndex, raw: { order: o.code } });
      tbills.push({ ...ref, kind: "bond", terms: { kind: "bond", faceValue: "100", couponRate: "0", couponFrequency: "at_maturity", principal: cost.toFixed(2), startDate: on, ...(maturity ? { maturityDate: maturity } : {}) } });
      // its maturity is booked after the import (matureTreasuryBills): the statement that shows the purchase may end before it
    }
    // money still in the overnight fund when the file ends: out of the cash (the closing balance is printed without it) and held
    // at cost, a rupee a unit, until the next file shows it back (settleOvernightFunds)
    for (const put of overnightIn) {
      result.rows.push({ tradeDate: put.date, type: "BUY", amount: put.amount, quantity: put.amount, price: D(1), fees: ZERO, taxes: ZERO, currency, narration: put.particulars, instrumentRef: { ...OVERNIGHT_FUND }, rowIndex: put.rowIndex, raw: { ...put.raw, overnight: "investment" } });
      result.warnings.push(`An overnight fund investment of ${showMoney(put.amount, currency)} on ${put.date} comes back after this file ends: held at cost until the next file is in`);
    }
    if (latest) result.checkpoints.push({ date: latest.date, kind: "balance", value: latest.balance, currency });
    const period = printedPeriod(input);
    if (period) result.period = period;
    const done = finishResult(result);
    // a T-bill is known by its terms (face 100, no coupon, the maturity its code prints), kept past finishResult's list of references
    done.instrumentsSeen = done.instrumentsSeen.map((s) => tbills.find((t) => t.symbol === s.symbol) ?? (s.symbol === OVERNIGHT_FUND.symbol ? { ...s, kind: "mf" as const } : s));
    return withHints(done, zerodhaHints(input));
  },
};
