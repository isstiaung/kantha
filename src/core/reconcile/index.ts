// Reconciliation (statement checkpoints vs the engine) and data-health checks.
// Pure TS over the drizzle `Db`; no Tauri/DOM.

import { fundHouseWords } from "@/core/holdings/fundHouse";
import { sharingDemat } from "@/core/holdings/demat";
import { ACCOUNT_STEPS } from "@/core/importers/accountSteps";
import type { Db } from "@/core/db/drizzle";
import { sourceIdsFor } from "@/core/market";
import { goldPurityAssumed } from "@/core/market/sources/gold";
import { transferLinks, type Account, type Checkpoint, type Instrument, type Transaction } from "@/core/db/schema";
import { buildPositionBook, instrumentKey, type LedgerWarning, type PositionBook } from "@/core/engine/positions";
import { buildValuationContext, CASH_SWEEP, valuedByInstrument, valuePositions, withoutValue, type ValuationContext } from "@/core/engine/valuation";
import { closeState } from "@/core/model/closeState";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { daysBetween, today, type IsoDate } from "@/core/model/dates";
import { CASH_LEDGER_ACCOUNT_TYPES, LIABILITY_ACCOUNT_TYPES, type CheckpointKind } from "@/core/model/enums";
import { transactionTypeLabel } from "@/core/model/labels";
import * as repo from "@/core/repo";
import { isInflowLeg, isOutflowLeg } from "@/core/transfers/match";
import { doubtfulTransferLinks, namedAccounts, rowIdentity, suggestMirrors, transferMemories, transferState } from "@/core/transfers";
import { INCOME_WINDOW_DAYS, overdueReportedIncome } from "@/core/income";
import { fundRailFloat, ledgerBalance } from "./balance";
import { allDepositChecks, holdingLife, printedValueBasis, termsOf } from "@/core/fixedincome";
import { loadEngineInput } from "./load";
import { ESTIMATED_KINDS, staleDaysFor } from "@/core/engine/market";
import { CASHLESS_ACCOUNT_TYPES } from "@/core/holdings/cashless";
import { settlementDay } from "./exchangeHolidays";
import { t } from "@/strings";
import { money, price, quantity } from "@/strings/format";

export { loadEngineInput } from "./load";
export { ledgerBalance, plugToReach } from "./balance";

const INR = "INR";

/** Statement cash differs from the ledger by at most this many units of currency before it is flagged. */
export const CASH_TOLERANCE: Dec = D(1);
/** Units of an instrument. */
export const HOLDING_QTY_TOLERANCE: Dec = D("0.001");

export type ReconcileStatus = "ok" | "warn" | "fail";
export type AccountReconcileStatus = ReconcileStatus | "none";

export interface ReconciliationLine {
  checkpointId: string;
  date: IsoDate;
  kind: CheckpointKind;
  measure: "value" | "quantity";
  /** "cash": the account's cash position; "account_value": every valued position of the account. */
  basis: "cash" | "account_value" | "holding";
  instrumentId: string | null;
  instrumentName: string | null;
  currency: string;
  statement: Dec;
  /** Null when the engine could not produce a comparable figure (unpriced holding, missing FX). */
  engine: Dec | null;
  /** engine − statement. */
  diff: Dec | null;
  tolerance: Dec;
  status: ReconcileStatus;
  note?: string;
}

export interface AccountReconciliation {
  account: Account;
  /** Latest checkpoint date on/before asOf, across balance and holding checkpoints. */
  checkpointDate: IsoDate | null;
  checkpointSource: string | null;
  checkpointAgeDays: number | null;
  lines: ReconciliationLine[];
  /** Worst line status; "none" when the account has no checkpoint. */
  status: AccountReconcileStatus;
  /** Ledger rows dated after the checkpoint (and on/before asOf), oldest first. */
  transactionsAfter: Transaction[];
}

/** How long after a bond's redemption a depository statement may still list its units. */
export const REDEMPTION_LAG_DAYS = 45;
/**
 * The same, once the whole principal is seen in the bank: the money is back, and the depository removes the units
 * only when the issuer has them extinguished, which takes months. Not for ever: a credit wrongly taken for the principal is
 * contradicted by a statement that still lists the units half a year on.
 */
export const REDEMPTION_PAID_LAG_DAYS = 180;

function worst(a: ReconcileStatus, b: ReconcileStatus): ReconcileStatus {
  const rank = { ok: 0, warn: 1, fail: 2 };
  return rank[a] >= rank[b] ? a : b;
}

/** ok within tolerance; warn up to 10× tolerance or 0.1% of the statement figure; fail beyond. */
export function statusFor(diff: Dec, statement: Dec, tolerance: Dec): ReconcileStatus {
  const abs = diff.abs();
  if (abs.lte(tolerance)) return "ok";
  const warnBand = Dec_max(tolerance.times(10), statement.abs().times("0.001"));
  return abs.lte(warnBand) ? "warn" : "fail";
}

function Dec_max(a: Dec, b: Dec): Dec {
  return a.gte(b) ? a : b;
}

interface Engine {
  ctx: ValuationContext;
  txns: Transaction[];
  books: Map<IsoDate, PositionBook>;
  /** Every checkpoint: a deposit's printed balances say which date a print speaks for. */
  checkpoints?: Checkpoint[];
}

function bookAt(e: Engine, date: IsoDate): PositionBook {
  let b = e.books.get(date);
  if (!b) {
    b = buildPositionBook(e.txns, date);
    e.books.set(date, b);
  }
  return b;
}

/** Sum of the account's valued positions on `date` in `currency` (INR via valueInr, else native values in that currency). */
function accountValue(e: Engine, accountId: string, date: IsoDate, currency: string): { value: Dec | null; note?: string } {
  const book = bookAt(e, date);
  const positions = book.positions().filter((p) => p.accountId === accountId);
  const valued = valuePositions(positions, date, e.ctx).filter((v) => v.position.accountId === accountId);
  let total = ZERO;
  let skipped = 0;
  for (const v of valued) {
    if (currency === INR) {
      if (v.valueInr === null) skipped++;
      else total = total.plus(v.valueInr);
    } else if (v.currency === currency && v.valueNative !== null) {
      total = total.plus(v.valueNative);
    } else if (v.valueNative === null) skipped++;
  }
  if (skipped > 0) return { value: null, note: t("reconcile.lines.notValued", { count: skipped, date }) };
  return { value: total };
}

function reconcileBalance(e: Engine, account: Account, cp: Checkpoint): ReconciliationLine {
  const statement = cp.value ?? ZERO;
  const liability = LIABILITY_ACCOUNT_TYPES.has(account.type);
  let engine: Dec | null;
  let basis: ReconciliationLine["basis"];
  let note: string | undefined;
  if (CASH_LEDGER_ACCOUNT_TYPES.has(account.type)) {
    basis = "cash";
    // cash, read as amount owed on a card
    engine = ledgerBalance(bookAt(e, cp.date), account, cp.currency, (id) => e.ctx.instruments.get(id)?.symbol);
    if (liability) note = t("reconcile.lines.owed");
    // a broker's statement balance is its trading ledger: money in the fund rails on that day is not in it
    if (account.type === "broker" && engine !== null) {
      const byId = new Map(e.txns.map((x) => [x.id, x]));
      const float = fundRailFloat(e.txns.filter((x) => x.accountId === account.id && x.currency === cp.currency), cp.date, (id) => byId.get(id)?.narration, (id) => e.ctx.instruments.get(id)?.kind === "mf", (id) => ["mf", "etf"].includes(e.ctx.instruments.get(id)?.kind ?? ""));
      if (!float.isZero()) {
        engine = engine.minus(float);
        note = t("reconcile.lines.fundRails", { amount: money(float, cp.currency) });
      }
    }
  } else {
    basis = "account_value";
    const r = accountValue(e, account.id, cp.date, cp.currency);
    engine = r.value;
    note = r.note;
  }
  const diff = engine === null ? null : engine.minus(statement);
  return {
    checkpointId: cp.id,
    date: cp.date,
    kind: "balance",
    measure: "value",
    basis,
    instrumentId: null,
    instrumentName: null,
    currency: cp.currency,
    statement,
    engine,
    diff,
    tolerance: CASH_TOLERANCE,
    status: diff === null ? "warn" : statusFor(diff, statement, CASH_TOLERANCE),
    ...(note !== undefined ? { note } : {}),
  };
}

function reconcileHolding(e: Engine, account: Account, cp: Checkpoint, instruments: Map<string, Instrument>, holders: ReadonlySet<string> = new Set([account.id]), unlisted = false): ReconciliationLine {
  const instrument = cp.instrumentId ? instruments.get(cp.instrumentId) : undefined;
  const base = {
    checkpointId: cp.id,
    date: cp.date,
    kind: "holding" as const,
    basis: "holding" as const,
    instrumentId: cp.instrumentId,
    instrumentName: instrument?.name ?? null,
    currency: cp.currency,
  };
  if (cp.instrumentId === null) {
    return { ...base, measure: "quantity", statement: cp.quantity ?? ZERO, engine: null, diff: null, tolerance: HOLDING_QTY_TOLERANCE, status: "warn", note: t("reconcile.lines.noInstrument") };
  }
  const book = bookAt(e, cp.date);
  const pos = book.get(instrumentKey(account.id, cp.instrumentId));
  if (cp.quantity !== null) {
    // what the accounts sharing this demat hold is in it too
    let engine = [...holders].reduce((q, id) => q.plus(book.get(instrumentKey(id, cp.instrumentId!))?.quantity ?? ZERO), ZERO);
    let note: string | undefined;
    if (holders.size > 1 && !engine.eq(pos?.quantity ?? ZERO)) note = t("reconcile.lines.sharedDemat");
    for (const step of ACCOUNT_STEPS) {
      const more = instrument ? step.holding?.(book, account, instrument) : null;
      if (!more) continue;
      engine = engine.plus(more.units);
      note = more.note;
    }
    // a depository statement "as on" a date has not seen the trades that settle after it
    if (cp.source === "nsdl_cdsl_cas") {
      // a trade settles one settlement day later (two before 27 Jan 2023), skipping weekends, exchange holidays and days the
      // clearing house does not settle: one on or before the statement date that settles after it is not in it yet
      const sameDay = e.txns.filter((t) => holders.has(t.accountId) && t.instrumentId === cp.instrumentId && t.tradeDate <= cp.date && settlementDay(t.tradeDate) > cp.date && (t.type === "BUY" || t.type === "SELL"));
      if (sameDay.length > 0) {
        engine = sameDay.reduce((q, t) => (t.type === "BUY" ? q.minus(t.quantity ?? ZERO) : q.plus(t.quantity ?? ZERO)), engine);
        note = t("reconcile.lines.settlingAfter");
      }
    }
    // a bond that repaid part of its principal: the ledger books the repayment as units redeemed at face, while the
    // depository still counts those units (each now worth less face); count them back for the comparison
    if (instrument && (instrument.kind === "bond" || instrument.kind === "sdi")) {
      const partial = e.txns
        .filter((t) => holders.has(t.accountId) && t.instrumentId === cp.instrumentId && t.type === "MATURITY" && t.tradeDate <= cp.date && (t.raw as Record<string, unknown> | null)?.redemption === "partial")
        .reduce((s, t) => s.plus(t.quantity ?? ZERO), ZERO);
      // only while units remain: after the final redemption nothing is held, whatever was repaid in parts before
      if (partial.gt(0) && engine.gt(0)) {
        engine = engine.plus(partial);
        note = t("reconcile.lines.partRedeemed", { units: quantity(partial) });
      }
    }
    // a bond redeemed shortly before the statement date, against the issuer's payment: depositories extinguish redeemed
    // units some days after the money is paid, so the statement can still list them. The ledger is right
    // (one whose whole principal reached the bank is given longer, REDEMPTION_PAID_LAG_DAYS, as a repaid debenture
    // can stay on the statement for weeks)
    if (instrument && (instrument.kind === "bond" || instrument.kind === "sdi") && engine.isZero() && cp.quantity.gt(0)) {
      const redeemed = e.txns.find((t) => holders.has(t.accountId) && t.instrumentId === cp.instrumentId && t.type === "MATURITY" && t.tradeDate <= cp.date && t.tradeDate >= addDaysIso(cp.date, typeof (t.raw as Record<string, unknown> | null)?.redeems === "string" ? -REDEMPTION_PAID_LAG_DAYS : -REDEMPTION_LAG_DAYS) && (t.raw as Record<string, unknown> | null)?.redemption === "full" && (cp.quantity !== null && (t.quantity?.eq(cp.quantity) ?? false)));
      if (redeemed) {
        return { ...base, measure: "quantity", statement: cp.quantity, engine, diff: ZERO, tolerance: HOLDING_QTY_TOLERANCE, status: "ok", note: t("reconcile.lines.redeemed", { date: redeemed.tradeDate, amount: money(redeemed.amount, redeemed.currency) }) };
      }
    }
    if (unlisted && !engine.isZero()) note = note ? t("reconcile.lines.unlistedNote", { units: quantity(engine), note }) : t("reconcile.lines.unlisted", { units: quantity(engine) });
    const diff = engine.minus(cp.quantity);
    return { ...base, measure: "quantity", statement: cp.quantity, engine, diff, tolerance: HOLDING_QTY_TOLERANCE, status: statusFor(diff, cp.quantity, HOLDING_QTY_TOLERANCE), ...(note ? { note } : {}) };
  }
  const statement = cp.value ?? ZERO;
  let engine: Dec | null = null;
  let note: string | undefined;
  // A deposit the bank's summary reports but the ledger has not booked yet: a to-do, not a discrepancy.
  if (!pos && instrument && (instrument.kind === "fd" || instrument.kind === "bond" || instrument.kind === "sdi")) {
    return { ...base, measure: "value", statement, engine: ZERO, diff: statement.neg(), tolerance: CASH_TOLERANCE, status: "warn", note: t("reconcile.lines.notBooked", { section: t("fixedincome.found.title") }) };
  }
  // a deposit whose bank prints a balance that steps only when interest is credited (Axis, quarterly) speaks for the last
  // crediting date, plus the instalments paid since; terms that reproduce what the bank paid need no print to check
  const basis = instrument && pos && !pos.quantity.isZero() && (instrument.kind === "fd") ? printedValueBasis(instrument, e.checkpoints ?? [], e.txns.filter((t) => t.accountId === account.id && t.instrumentId === instrument.id), cp.date) : null;
  if (basis?.verified) {
    // the terms reproduce what the bank paid, and the print lags at most one crediting period's interest: within that it
    // agrees; a deposit booked twice, or a print the ledger cannot reach (a part withdrawn it never saw), still fails
    const terms = termsOf(instrument!);
    const [v] = valuePositions([pos!], cp.date, e.ctx);
    const valued = v && !v.atCost ? (cp.currency === INR ? v.valueInr : v.currency === cp.currency ? v.valueNative : null) : null;
    const slack = terms ? statement.times(terms.rate).div(400).plus(1) : D(1);
    const oneDeposit = !terms || terms.unit === "rupee" || terms.kind === "rd" || pos!.quantity.eq(1);
    if (valued !== null && oneDeposit && valued.minus(statement).abs().lte(slack)) {
      return { ...base, measure: "value", statement, engine: valued, diff: valued.minus(statement), tolerance: slack, status: "ok", note: t("reconcile.lines.depositVerified") };
    }
  }
  if (basis && basis.date !== cp.date) {
    const [v] = valuePositions([bookAt(e, basis.date).get(instrumentKey(account.id, instrument!.id)) ?? pos!], basis.date, e.ctx);
    const at = v && !v.atCost ? (cp.currency === INR ? v.valueInr : v.currency === cp.currency ? v.valueNative : null) : null;
    if (at !== null) {
      const engineValue = at.plus(basis.paidIn);
      const diff = engineValue.minus(statement);
      return { ...base, measure: "value", statement, engine: engineValue, diff, tolerance: CASH_TOLERANCE, status: statusFor(diff, statement, CASH_TOLERANCE), note: basis.paidIn.isZero() ? t("reconcile.lines.speaksFor", { date: basis.date }) : t("reconcile.lines.speaksForPaidIn", { date: basis.date, amount: money(basis.paidIn, cp.currency) }) };
    }
  }
  if (!pos || pos.quantity.isZero()) engine = ZERO;
  else {
    const [v] = valuePositions([pos], cp.date, e.ctx);
    // a value carried at cost (no price yet) is not a figure to check a statement against
    if (!v || v.atCost) engine = null;
    else if (cp.currency === INR) engine = v.valueInr;
    else if (v.currency === cp.currency) engine = v.valueNative;
    if (engine === null) note = t("reconcile.lines.noValue", { currency: cp.currency, name: instrument?.name ?? t("reconcile.names.aHolding"), date: cp.date });
  }
  const diff = engine === null ? null : engine.minus(statement);
  return {
    ...base,
    measure: "value",
    statement,
    engine,
    diff,
    tolerance: CASH_TOLERANCE,
    status: diff === null ? "warn" : statusFor(diff, statement, CASH_TOLERANCE),
    ...(note !== undefined ? { note } : {}),
  };
}

/** Instrument kinds a depository holds: what its statement lists when the demat holds it. */
const DEPOSITORY_KINDS: ReadonlySet<string> = new Set(["equity", "etf", "mf", "sgb", "bond", "sdi"]);
/** Checkpoint sources that list every holding of a demat: what they leave out is not held. */
const DEPOSITORY_SOURCES: ReadonlySet<string> = new Set(["nsdl_cdsl_cas"]);

/** A checkpoint's content, for an order that does not depend on when rows were written. */
function checkpointContent(c: Checkpoint): string {
  return [c.source ?? "", c.kind, c.instrumentId ?? "", c.quantity?.toFixed() ?? "", c.value?.toFixed() ?? "", c.currency, c.id].join("|");
}

/** Latest row by date; on one date, the same winner whatever order the rows were written in (by content). */
function latest(rows: readonly Checkpoint[]): Checkpoint | undefined {
  let best: Checkpoint | undefined;
  for (const r of rows) {
    if (!best || r.date > best.date || (r.date === best.date && checkpointContent(r) > checkpointContent(best))) best = r;
  }
  return best;
}

/**
 * Per account: the latest balance checkpoint and the latest set of holding checkpoints (one per
 * instrument on the most recent holdings date), each compared with the engine on the checkpoint's
 * own date. Checkpoints after `asOf` are ignored.
 */
export async function reconcileAccounts(db: Db, asOf?: IsoDate): Promise<AccountReconciliation[]> {
  const [input, checkpoints] = await Promise.all([loadEngineInput(db), repo.allCheckpoints(db)]);
  const e: Engine = { ctx: buildValuationContext(input), txns: input.transactions, books: new Map(), checkpoints };
  const instruments = new Map(input.instruments.map((i) => [i.id, i]));
  const byAccount = new Map<string, Checkpoint[]>();
  for (const cp of checkpoints) {
    if (asOf !== undefined && cp.date > asOf) continue;
    const list = byAccount.get(cp.accountId);
    if (list) list.push(cp);
    else byAccount.set(cp.accountId, [cp]);
  }
  const txnsByAccount = new Map<string, Transaction[]>();
  for (const t of input.transactions) {
    const list = txnsByAccount.get(t.accountId);
    if (list) list.push(t);
    else txnsByAccount.set(t.accountId, [t]);
  }
  const refDate = asOf ?? today();

  const out: AccountReconciliation[] = [];
  for (const account of input.accounts) {
    const cps = byAccount.get(account.id) ?? [];
    if (cps.length === 0) {
      out.push({ account, checkpointDate: null, checkpointSource: null, checkpointAgeDays: null, lines: [], status: "none", transactionsAfter: [] });
      continue;
    }
    const lines: ReconciliationLine[] = [];
    const balance = latest(cps.filter((c) => c.kind === "balance"));
    if (balance) lines.push(reconcileBalance(e, account, balance));
    const holdings = cps.filter((c) => c.kind === "holding");
    const latestHolding = latest(holdings);
    if (latestHolding) {
      // One line per instrument on the latest holdings date; a duplicate for the same instrument keeps the newest row.
      const perInstrument = new Map<string, Checkpoint>();
      for (const c of holdings) {
        if (c.date !== latestHolding.date) continue;
        const key = c.instrumentId ?? "";
        const prev = perInstrument.get(key);
        if (!prev || checkpointContent(c) > checkpointContent(prev)) perInstrument.set(key, c);
      }
      const holders = new Set([account.id, ...sharingDemat(input.accounts, account).map((a) => a.id)]);
      for (const c of [...perInstrument.values()].sort((a, b) => (a.instrumentId ?? "").localeCompare(b.instrumentId ?? ""))) {
        lines.push(reconcileHolding(e, account, c, instruments, holders));
      }
      // a depository statement lists every holding of the demat: one the holders hold that it leaves out is a difference
      if (latestHolding.source !== null && DEPOSITORY_SOURCES.has(latestHolding.source)) {
        const book = bookAt(e, latestHolding.date);
        const missing = new Set<string>();
        for (const p of book.positions()) {
          if (!holders.has(p.accountId) || p.instrumentId === null || !p.quantity.gt(0) || perInstrument.has(p.instrumentId)) continue;
          if (DEPOSITORY_KINDS.has(instruments.get(p.instrumentId)?.kind ?? "")) missing.add(p.instrumentId);
        }
        for (const instrumentId of [...missing].sort()) {
          const cp: Checkpoint = { ...latestHolding, id: `${latestHolding.id}:unlisted:${instrumentId}`, instrumentId, quantity: ZERO, value: null };
          lines.push(reconcileHolding(e, account, cp, instruments, holders, true));
        }
      }
    }
    const checkpointDate = lines.reduce<IsoDate | null>((m, l) => (m === null || l.date > m ? l.date : m), null);
    const newest = latest(cps);
    const transactionsAfter = (txnsByAccount.get(account.id) ?? [])
      .filter((t) => checkpointDate !== null && t.tradeDate > checkpointDate && (asOf === undefined || t.tradeDate <= asOf))
      .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.createdAt.localeCompare(b.createdAt));
    out.push({
      account,
      checkpointDate,
      checkpointSource: newest?.source ?? null,
      checkpointAgeDays: checkpointDate === null ? null : daysBetween(checkpointDate, refDate),
      lines,
      status: lines.reduce<ReconcileStatus>((s, l) => worst(s, l.status), "ok"),
      transactionsAfter,
    });
  }
  return out;
}

// -- Data health ---------------------------------------------------------------

export type HealthKind =
  | "no_checkpoint"
  | "stale_checkpoint"
  | "no_price"
  | "stale_price"
  | "no_valuation"
  | "no_price_source"
  | "unmatched_transfer"
  | "missing_fx"
  | "ledger_warning"
  | "unmatched_income"
  | "reconstructed_holdings"
  | "missing_counterparts"
  | "doubtful_transfers"
  | "deposit_check"
  | "assumed_purity"
  | "counted_twice"
  | "sweep_out"
  | "closed_no_date";

/** A listed price older than this is not a quiet market but a feed that ended: the instrument was wound up, merged or delisted. */
export const FEED_ENDED_DAYS = 90;

export { fundHouseWords };
const addDaysIso = (iso: IsoDate, days: number): IsoDate => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export type HealthSeverity = "info" | "warn" | "error";
export type HealthRoute = "/accounts" | "/instruments" | "/market" | "/transfers" | "/transactions" | "/reconcile" | "/fixed-income";

export interface HealthIssue {
  /** Stable per (kind, subject) so the UI can key on it. */
  id: string;
  kind: HealthKind;
  severity: HealthSeverity;
  title: string;
  detail?: string;
  route: HealthRoute;
  /** The account it is about; for a holding fixed from the Accounts page, the account that holds it. */
  accountId?: string;
  instrumentId?: string;
  transactionId?: string;
  /** The transactions it is about, where it is about given ones: the row a ledger warning was noticed in, the rows the app rebuilt. */
  transactionIds?: string[];
  /**
   * A finer reason within the kind: a stale_price whose feed ended (the fund was wound up or the share delisted), or whose
   * deposit or bond is past its maturity with nothing paying it back (`accountId` holds it).
   */
  subtype?: "feed_ended" | "matured_unpaid";
  /** An unmatched transfer: the accounts of the user's it names, for "Not a transfer" (`transfer.decline`). */
  namedAccountIds?: string[];
}

export interface HealthOptions {
  /** Price/valuation staleness threshold; defaults to settings.staleDays. */
  staleDays?: number;
  /** A checkpoint older than this (days) is flagged. Default 90. */
  checkpointStaleDays?: number;
  /** Unlinked cash legs at/above this INR magnitude are flagged. Default 50,000. */
  largeTransferInr?: Dec;
}

const DEFAULT_LARGE_TRANSFER_INR = D(50_000);
const DEFAULT_CHECKPOINT_STALE_DAYS = 90;

/** What a warning of the position book says is wrong, in the catalog's words, with names for the ids it carries. */
function ledgerWarningWhat(w: LedgerWarning, instrumentName: () => string, accountName: (id: string) => string): string {
  const type = transactionTypeLabel(w.type);
  switch (w.code) {
    case "oversold":
      return t("core.positions.oversold", { units: quantity(w.units), instrument: instrumentName() });
    case "coveredShort":
      return t("core.positions.coveredShort", { count: w.units.toNumber(), units: quantity(w.units), cost: money(w.cost, w.currency) });
    case "removesMoreThanHeld":
      return t("core.positions.removesMoreThanHeld", { units: quantity(w.units), instrument: instrumentName(), held: quantity(w.held) });
    case "lotsNotCarriedHere":
      return t("core.positions.lotsNotCarriedHere", { account: accountName(w.otherAccountId) });
    case "lotsNotCarriedThere":
      return t("core.positions.lotsNotCarriedThere", { account: accountName(w.otherAccountId) });
    case "currencyDiffers":
      return t("core.positions.currencyDiffers", { currency: w.currency, holdingCurrency: w.holdingCurrency });
    case "costNotConverted":
      return t("core.positions.costNotConverted", { currency: w.currency, holdingCurrency: w.holdingCurrency });
    case "notHandled":
      return t("core.positions.notHandled", { type });
    case "vestIgnored":
      return t("core.positions.vestIgnored", { type });
    case "vestNoStrike":
      return t("core.positions.vestNoStrike");
    case "noInstrumentMoneyOnly":
      return t("core.positions.noInstrumentMoneyOnly", { type });
    case "noQuantityNothingHeld":
      return t("core.positions.noQuantityNothingHeld", { type });
    case "noInstrumentAsCash":
      return t("core.positions.noInstrumentAsCash", { type });
    case "noInstrumentIgnored":
      return t("core.positions.noInstrumentIgnored", { type });
  }
}

/**
 * A warning of the position book in words and names, with what to do: "24 Dec 2026 Sell [Zerodha · Demat]: removes 3 more of
 * Infosys than held…". The book gives a code and values (`LedgerWarning`); which warning it is is read from the code, and the
 * sentence is made here, in the language and the formats of the moment it is shown.
 */
export function describeLedgerWarning(w: LedgerWarning, instruments: ReadonlyMap<string, Instrument>, accounts: ReadonlyMap<string, Account>): { title: string; detail: string; instrumentId?: string } {
  const accountLabel = (id: string): string | undefined => {
    const a = accounts.get(id);
    return a ? `${a.institution} · ${a.name}` : undefined;
  };
  const instrumentId = "instrumentId" in w && w.instrumentId !== null && instruments.has(w.instrumentId) ? w.instrumentId : undefined;
  const name = instrumentId ? instruments.get(instrumentId)!.name : t("reconcile.names.aHolding");
  // inside the sentence a holding or an account with no name is "a holding", "another account"; the title begins with it
  const what = ledgerWarningWhat(w, () => (instrumentId ? name : t("core.positions.aHolding")), (id) => accountLabel(id) ?? t("core.positions.anotherAccount"));
  const account = accountLabel(w.accountId);
  const type = transactionTypeLabel(w.type);
  const line = account ? t("core.positions.line", { date: w.date, type, account, what }) : t("core.positions.lineNoAccount", { date: w.date, type, what });
  const about = instrumentId ? { instrumentId } : {};
  if (w.code === "oversold") return { title: t("reconcile.health.ledger.oversold", { name }), detail: t("reconcile.health.ledger.oversoldDetail", { warning: line }), ...about };
  if (w.code === "coveredShort") return { title: t("reconcile.health.ledger.covered", { name }), detail: t("reconcile.health.ledger.coveredDetail", { warning: line }), ...about };
  return { title: t("reconcile.health.ledger.other"), detail: line, ...about };
}

export async function dataHealth(db: Db, asOf?: IsoDate, opts: HealthOptions = {}): Promise<HealthIssue[]> {
  const date = asOf ?? today();
  const [input, checkpoints, links] = await Promise.all([
    loadEngineInput(db),
    repo.allCheckpoints(db),
    db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks),
  ]);
  const staleDays = opts.staleDays ?? input.staleDays ?? 7;
  // the last refresh of every instrument: only a refresh long after a price can say its feed ended
  const lastFullRefresh = ((await repo.getSetting<{ lastFullRefreshAt?: string | null }>(db, "market"))?.lastFullRefreshAt ?? null)?.slice(0, 10) ?? null;
  const checkpointStaleDays = opts.checkpointStaleDays ?? DEFAULT_CHECKPOINT_STALE_DAYS;
  const largeInr = opts.largeTransferInr ?? DEFAULT_LARGE_TRANSFER_INR;
  const ctx = buildValuationContext(input);
  const issues: HealthIssue[] = [];

  // Checkpoints per open account.
  const latestCp = new Map<string, IsoDate>();
  for (const cp of checkpoints) {
    if (cp.date > date) continue;
    const prev = latestCp.get(cp.accountId);
    if (prev === undefined || cp.date > prev) latestCp.set(cp.accountId, cp.date);
  }
  for (const a of input.accounts) {
    if (a.status === "closed") continue;
    const label = `${a.institution} · ${a.name}`;
    const cp = latestCp.get(a.id);
    // an account that holds things, not money (a locker, a property), has no statement balance to check against
    if (CASHLESS_ACCOUNT_TYPES.has(a.type)) continue;
    if (cp === undefined) {
      issues.push({ id: `no_checkpoint:${a.id}`, kind: "no_checkpoint", severity: "warn", title: t("reconcile.health.noBalance.title", { account: label }), detail: t("reconcile.health.noBalance.detail"), route: "/accounts", accountId: a.id });
    } else {
      const age = daysBetween(cp, date);
      if (age > checkpointStaleDays) {
        issues.push({ id: `stale_checkpoint:${a.id}`, kind: "stale_checkpoint", severity: "info", title: t("reconcile.health.oldBalance.title", { account: label, count: age }), detail: t("reconcile.health.oldBalance.detail", { date: cp }), route: "/reconcile", accountId: a.id });
      }
    }
  }

  // Prices and valuations for what is actually held today.
  const book = buildPositionBook(input.transactions, date, ctx.fx);

  // Accounts said to be closed with no closing date: nothing is written off, so what is left on them counts (a write-off needs a day)
  const undated = input.accounts.filter((a) => closeState(a.status, a.closedAt, date).k === "closed_undated");
  if (undated.length > 0) {
    const ids = new Set(undated.map((a) => a.id));
    const left = [...book.positions()].some((p) => ids.has(p.accountId) && !p.quantity.isZero());
    issues.push({
      id: "closed_no_date",
      kind: "closed_no_date",
      severity: left ? "warn" : "info",
      title: t("reconcile.health.closedNoDate.title", { count: undated.length, accounts: undated.map((a) => `${a.institution} · ${a.name}`).join(", ") }),
      detail: t(left ? "reconcile.health.closedNoDate.detailLeft" : "reconcile.health.closedNoDate.detail"),
      route: "/accounts",
      ...(undated.length === 1 ? { accountId: undated[0]!.id } : {}),
    });
  }
  // what each is valued by is the engine's word (`ValuedBy`), so nothing here can say "no price" of what net worth has a value for
  const holdings = valuedByInstrument([...book.positions()], date, { ...ctx, staleDays });
  for (const inst of input.instruments) {
    const holders = holdings.get(inst.id) ?? [];
    const held = holders.length > 0;
    const without = holders.filter((h) => withoutValue(h.by));
    if (inst.manualValued && inst.priceSource !== "accrual") {
      if (!held) continue;
      if (without.length > 0) {
        issues.push({ id: `no_valuation:${inst.id}`, kind: "no_valuation", severity: "warn", title: t("reconcile.health.noValue.title", { name: inst.name }), detail: t("reconcile.health.noValue.detail"), route: "/market", instrumentId: inst.id });
      }
      continue;
    }
    const estimate = ESTIMATED_KINDS.get(inst.kind);
    if (held) {
      const p = ctx.prices.latest(inst.id, date, staleDaysFor(inst.kind, staleDays)) ?? (estimate ? ctx.prices.earliest(inst.id) : null);
      // a price there is, yet no value (vested options with no strike): the price is not what is missing
      const missing = p === null && without.length > 0;
      // a dated value newer than the price is what the holding is counted at: the price's age is not its value's (To settle
      // lists a value entered by hand once it is old)
      const old = p !== null && p.stale && holders.some((h) => h.by.kind !== "valuation");
      if (p === null && inst.identifiers?.[CASH_SWEEP] !== undefined && holders.some((h) => h.by.date === null)) {
        // money in the broker's overnight fund when its last funds statement ends: worth what was put in; the next statement shows
        // it back. A warning only when a later funds statement is already in and it is still out: a statement between
        // them is missing
        const holderIds = new Set(holders.map((h) => h.position.accountId));
        const puts = input.transactions.filter((x) => x.instrumentId === inst.id && x.type === "BUY" && x.tradeDate <= date).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
        const since = puts[puts.length - 1]?.tradeDate ?? date;
        const out = [...book.positions()].filter((x) => x.instrumentId === inst.id && x.quantity.gt(0)).reduce((sum, x) => sum.plus(x.quantity), ZERO);
        // "later rows": of a funds statement, the kind of import that showed the money going in (a tradebook says nothing of it)
        const sourceOf = new Map((await repo.listImportBatches(db)).map((b) => [b.id, b.source]));
        const fundsStatement = sourceOf.get(puts[puts.length - 1]?.importBatchId ?? "");
        const laterIn = fundsStatement !== undefined && input.transactions.some((t) => holderIds.has(t.accountId) && t.importBatchId !== null && sourceOf.get(t.importBatchId) === fundsStatement && t.tradeDate <= date && t.tradeDate > addDaysIso(since, 7));
        issues.push({
          id: `sweep_out:${inst.id}`,
          kind: "sweep_out",
          severity: laterIn ? "warn" : "info",
          title: t("reconcile.health.overnight.title", { amount: money(out, inst.currency), date: since }),
          detail: laterIn ? t("reconcile.health.overnight.detailMissing") : t("reconcile.health.overnight.detail"),
          route: "/accounts",
          instrumentId: inst.id,
          accountId: holders[0]!.position.accountId,
        });
      } else if (missing && estimate) {
        issues.push({ id: `no_price:${inst.id}`, kind: "no_price", severity: "warn", title: t(estimate.none, { name: inst.name }), detail: t(estimate.noneDetail), route: "/accounts", instrumentId: inst.id, accountId: holders[0]!.position.accountId });
      } else if (missing) {
        // the engine carries a held instrument with no price at what it cost: say so, rather than "cannot be valued"
        const cost = without.filter((h) => h.position.quantity.gt(0)).reduce((sum, h) => (h.position.costInr ? sum.plus(h.position.costInr) : sum), ZERO);
        issues.push(cost.gt(0)
          ? { id: `no_price:${inst.id}`, kind: "no_price", severity: "warn", title: t("reconcile.health.noPrice.atCost", { name: inst.name, cost: money(cost, INR) }), detail: t("reconcile.health.noPrice.atCostDetail"), route: "/market", instrumentId: inst.id }
          : { id: `no_price:${inst.id}`, kind: "no_price", severity: "error", title: t("reconcile.health.noPrice.none", { name: inst.name }), detail: t("reconcile.health.noPrice.noneDetail"), route: "/market", instrumentId: inst.id });
      } else if (old && inst.priceSource === "accrual" && holdingLife(termsOf(inst), input.transactions.filter((x) => x.instrumentId === inst.id), date) === "matured_unpaid") {
        const holder = holders.find((h) => h.by.kind !== "valuation")!.position.accountId;
        issues.push({ id: `stale_price:${inst.id}`, kind: "stale_price", subtype: "matured_unpaid", severity: "warn", title: t("reconcile.health.maturedUnpaid.title", { name: inst.name, date: termsOf(inst)!.maturityDate }), detail: t("reconcile.health.maturedUnpaid.detail"), route: "/fixed-income", instrumentId: inst.id, accountId: holder });
      } else if (old && inst.priceSource === "accrual") {
        issues.push({ id: `stale_price:${inst.id}`, kind: "stale_price", severity: "warn", title: t("reconcile.health.accrualStopped.title", { name: inst.name, date: p.date }), detail: t("reconcile.health.accrualStopped.detail"), route: "/instruments", instrumentId: inst.id });
      } else if (old && estimate) {
        issues.push({ id: `stale_price:${inst.id}`, kind: "stale_price", severity: "info", title: t(estimate.old, { name: inst.name, date: p.date }), detail: t(estimate.oldDetail), route: "/accounts", instrumentId: inst.id, accountId: holders[0]!.position.accountId });
      } else if (old) {
        const age = daysBetween(p.date, date);
        // a feed ended only when a refresh of everything ran long after the last price and still found nothing newer; an app left
        // unrefreshed for months is merely stale
        const refreshedAfter = lastFullRefresh !== null && daysBetween(p.date, lastFullRefresh) > FEED_ENDED_DAYS;
        if (age > FEED_ENDED_DAYS && refreshedAfter && (inst.kind === "mf" || inst.kind === "equity" || inst.kind === "etf")) {
          // what the fund house has paid into the bank since it stopped being priced: a wind-up pays out in tranches
          const house = inst.kind === "mf" ? fundHouseWords(inst.name) : [];
          const paid = house.length === 0 ? [] : input.transactions.filter((x) => input.accounts.find((a) => a.id === x.accountId)?.type === "bank" && (x.type === "DEPOSIT" || x.type === "MATURITY") && x.tradeDate >= addDaysIso(p.date, -730) && /REDEMPTION|REDEEM|LIQUIDAT|FUNDS? MANAGEMENT|MUTUAL/i.test(x.narration ?? "") && house.some((w) => new RegExp(`\\b${w}\\b`, "i").test(x.narration ?? "")));
          // whole sentences: what happened, what the bank shows of it (when it shows any), and what settles it
          const detail = [
            t(inst.kind === "mf" ? "reconcile.health.sourceEnded.fund" : "reconcile.health.sourceEnded.share"),
            ...(paid.length === 0 ? [] : [t("reconcile.health.sourceEnded.paid", { count: paid.length, total: money(paid.reduce((sum, x) => sum.plus(x.amount), ZERO), paid[0]!.currency), from: paid[0]!.tradeDate, to: paid[paid.length - 1]!.tradeDate })]),
            t(inst.kind === "mf" ? "reconcile.health.sourceEnded.fundSettles" : "reconcile.health.sourceEnded.shareSettles"),
          ].join(" ");
          issues.push({ id: `stale_price:${inst.id}`, kind: "stale_price", subtype: "feed_ended", severity: "warn", title: t("reconcile.health.sourceEnded.title", { name: inst.name, date: p.date, count: age }), detail, route: "/market", instrumentId: inst.id });
        } else {
          issues.push({ id: `stale_price:${inst.id}`, kind: "stale_price", severity: "warn", title: t("reconcile.health.oldPrice.title", { name: inst.name, count: age }), detail: t("reconcile.health.oldPrice.detail", { date: p.date, price: price(p.price, p.currency) }), route: "/market", instrumentId: inst.id });
        }
      }
    }
    if (held && goldPurityAssumed(inst)) {
      issues.push({ id: `assumed_purity:${inst.id}`, kind: "assumed_purity", severity: "info", title: t("reconcile.health.purity.title", { name: inst.name }), detail: t("reconcile.health.purity.detail"), route: "/instruments", instrumentId: inst.id });
    }
    // a kind valued by estimates is priced by those entered for it, not by a feed
    if (!inst.manualValued && inst.priceSource !== "manual" && !estimate && sourceIdsFor(inst).length === 0) {
      issues.push({ id: `no_price_source:${inst.id}`, kind: "no_price_source", severity: held ? "warn" : "info", title: t("reconcile.health.noPriceSource.title", { name: inst.name }), detail: held ? t("reconcile.health.noPriceSource.detailHeld") : t("reconcile.health.noPriceSource.detailNotHeld"), route: "/instruments", instrumentId: inst.id });
    }
  }

  // A fund bought through a broker's platform sits in its demat and is in the broker's account; a fund-folio statement that lists
  // the same purchases (same fund, same units, within three days) counts it again.
  {
    const typeOf = new Map(input.accounts.map((a) => [a.id, a]));
    const instOf = new Map(input.instruments.map((i) => [i.id, i]));
    const buys = input.transactions.filter((t) => t.type === "BUY" && t.instrumentId && t.quantity && t.tradeDate <= date);
    const brokerBuys = buys.filter((t) => typeOf.get(t.accountId)?.type === "broker");
    const taken = new Set<string>();
    const twice = new Map<string, { folio: string; broker: string; instrumentId: string; n: number; units: Dec }>();
    for (const f of buys.filter((t) => typeOf.get(t.accountId)?.type === "mf_folio_set")) {
      const b = brokerBuys.find((x) => !taken.has(x.id) && x.instrumentId === f.instrumentId && x.quantity!.eq(f.quantity!) && x.tradeDate >= addDaysIso(f.tradeDate, -3) && x.tradeDate <= addDaysIso(f.tradeDate, 3));
      if (!b) continue;
      taken.add(b.id);
      const k = `${f.accountId}|${b.accountId}|${f.instrumentId}`;
      const e = twice.get(k) ?? { folio: f.accountId, broker: b.accountId, instrumentId: f.instrumentId!, n: 0, units: ZERO };
      e.n++;
      e.units = e.units.plus(f.quantity!);
      twice.set(k, e);
    }
    const label = (id: string) => `${typeOf.get(id)?.institution} · ${typeOf.get(id)?.name}`;
    for (const e of twice.values()) {
      issues.push({
        id: `counted_twice:${e.folio}:${e.instrumentId}`,
        kind: "counted_twice",
        severity: "error",
        title: t("reconcile.health.countedTwice.title", { name: instOf.get(e.instrumentId)?.name ?? t("reconcile.names.aFund"), count: e.n, units: quantity(e.units), folio: label(e.folio), broker: label(e.broker) }),
        detail: t("reconcile.health.countedTwice.detail", { broker: label(e.broker), folio: label(e.folio) }),
        route: "/accounts",
        instrumentId: e.instrumentId,
        // the folio account is the one that counts the purchase again
        accountId: e.folio,
      });
    }
  }

  // Large cash legs nobody has classified or linked.
  const linked = new Set<string>();
  for (const l of links) {
    linked.add(l.outTxnId);
    linked.add(l.inTxnId);
  }
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  const memories = await transferMemories(db, input.transactions);
  for (const row of input.transactions) {
    if (row.tradeDate > date) continue;
    if (!(isOutflowLeg(row) || isInflowLeg(row))) continue;
    if (linked.has(row.id) || row.flowClass !== null) continue;
    let inr: Dec | null = row.amount;
    if (row.currency !== INR) {
      const rate = row.fxRateToInr ?? ctx.fx.rate(row.currency, INR, row.tradeDate);
      inr = rate === null ? null : row.amount.times(rate);
    }
    if (inr === null || inr.lt(largeInr)) continue;
    // Only a leg that names one of the user's other accounts looks like a transfer between them;
    // salary, vendor and family payments are large too, and are not the transfer page's business.
    // only a leg that names one of the user's other institutions looks like a transfer between own accounts
    // and not one the user has said went to none of them: asked once (rejected, unlinked, "None of these")
    const state = transferState({ identity: rowIdentity(row), names: namedAccounts(row, input.accounts).map((o) => o.id) }, memories);
    if (state.k !== "plain" || state.names.length === 0) continue;
    const a = accountById.get(row.accountId);
    issues.push({
      id: `unmatched_transfer:${row.id}`,
      kind: "unmatched_transfer",
      severity: "warn",
      title: t(isOutflowLeg(row) ? "reconcile.health.unlinked.out" : "reconcile.health.unlinked.in", { amount: money(row.amount, row.currency), date: row.tradeDate }),
      detail: `${a ? `${a.institution} · ${a.name}` : t("reconcile.names.anAccount")}${row.narration ? ` · ${row.narration}` : ""}`,
      route: "/transfers",
      accountId: row.accountId,
      transactionId: row.id,
      namedAccountIds: state.names,
    });
  }

  // A deposit whose ledger misses an RD instalment, or whose terms miss the maturity amount the bank printed
  const currencyOf = (instrumentId: string): string => input.instruments.find((i) => i.id === instrumentId)?.currency ?? INR;
  for (const c of await allDepositChecks(db, date)) {
    issues.push({ id: `deposit_check:${c.instrumentId}:${c.kind}`, kind: "deposit_check", severity: "warn", title: t("reconcile.health.depositCheck.title", { name: c.name, message: c.message }), detail: t("reconcile.health.depositCheck.detail", { expected: money(c.expected, currencyOf(c.instrumentId)), actual: money(c.actual, currencyOf(c.instrumentId)) }), route: "/instruments", instrumentId: c.instrumentId });
  }

  // Transfers to or from an account of ours whose other side no statement can show: every one, whatever its size, so
  // money that moved between our accounts never reads as money spent
  const pendingMirrors = await suggestMirrors(db);
  // a large leg the line below lists is not listed again as an unmatched transfer
  const pendingLegs = new Set(pendingMirrors.map((m) => m.leg.id));
  for (let i = issues.length - 1; i >= 0; i--) if (issues[i]!.kind === "unmatched_transfer" && issues[i]!.transactionId && pendingLegs.has(issues[i]!.transactionId!)) issues.splice(i, 1);
  if (pendingMirrors.length > 0) {
    // one total per currency: amounts in different currencies are not added
    const byCurrency = new Map<string, Dec>();
    for (const m of pendingMirrors) byCurrency.set(m.leg.currency, (byCurrency.get(m.leg.currency) ?? ZERO).plus(m.leg.amount));
    const total = [...byCurrency].map(([c, v]) => money(v, c)).join(" + ");
    const byPair = new Map<string, number>();
    for (const m of pendingMirrors) byPair.set(`${m.fromAccount.institution} → ${m.toAccount.institution} · ${m.toAccount.name}`, (byPair.get(`${m.fromAccount.institution} → ${m.toAccount.institution} · ${m.toAccount.name}`) ?? 0) + 1);
    issues.push({
      id: "missing_counterparts",
      kind: "missing_counterparts",
      severity: "warn",
      title: t("reconcile.health.otherSides.title", { count: pendingMirrors.length, total }),
      detail: t("reconcile.health.otherSides.detail", { list: [...byPair].map(([accounts, n]) => t("reconcile.health.otherSides.each", { accounts, count: n })).join("; ") }),
      route: "/transfers",
    });
  }

  // Linked transfers today's rules would not confirm on their own: a refund, a merchant payment, money to somebody
  // else's account at another bank, two different parties. Each is undone from the Transfers page, or kept there.
  const doubtful = await doubtfulTransferLinks(db);
  if (doubtful.length > 0) {
    // one total per currency, as for the transfers with no other side: amounts in different currencies are not added
    const byCurrency = new Map<string, Dec>();
    for (const d of doubtful) byCurrency.set(d.out.currency, (byCurrency.get(d.out.currency) ?? ZERO).plus(d.out.amount));
    const total = [...byCurrency].map(([c, v]) => money(v, c)).join(" + ");
    const each = doubtful.map((d) => {
      const values = { from: d.fromAccount.institution, to: d.toAccount.institution, date: d.out.tradeDate, amount: money(d.out.amount, d.out.currency), reasons: d.reasons.join("; ") };
      return d.better ? t("reconcile.health.doubtedLinks.eachBetter", { ...values, institution: d.better.account.institution, betterDate: d.better.leg.tradeDate }) : t("reconcile.health.doubtedLinks.each", { ...values });
    });
    issues.push({
      id: "doubtful_transfers",
      kind: "doubtful_transfers",
      severity: "warn",
      title: t("reconcile.health.doubtedLinks.title", { count: doubtful.length, total }),
      detail: t("reconcile.health.doubtedLinks.detail", { list: each.join("; ") }),
      route: "/transfers",
    });
  }

  // Foreign-currency rows with no way to reach INR.
  const missingFx = new Map<string, { count: number; earliest: IsoDate }>();
  for (const t of input.transactions) {
    if (t.currency === INR || t.fxRateToInr !== null) continue;
    if (ctx.fx.rate(t.currency, INR, t.tradeDate) !== null) continue;
    const m = missingFx.get(t.currency);
    if (!m) missingFx.set(t.currency, { count: 1, earliest: t.tradeDate });
    else {
      m.count++;
      if (t.tradeDate < m.earliest) m.earliest = t.tradeDate;
    }
  }
  for (const [ccy, m] of missingFx) {
    issues.push({ id: `missing_fx:${ccy}`, kind: "missing_fx", severity: "error", title: t("reconcile.health.noExchangeRate.title", { count: m.count, currency: ccy }), detail: t("reconcile.health.noExchangeRate.detail", { currency: ccy, date: m.earliest }), route: "/market" });
  }

  // Dividends / interest a broker reported whose bank credit never turned up.
  const overdue = (await overdueReportedIncome(db, date)).filter((r) => r.date <= date);
  const overdueByAccount = new Map<string, typeof overdue>();
  for (const r of overdue) overdueByAccount.set(r.accountId, [...(overdueByAccount.get(r.accountId) ?? []), r]);
  for (const [accountId, rows] of overdueByAccount) {
    const a = accountById.get(accountId);
    const label = a ? `${a.institution} · ${a.name}` : t("reconcile.names.anAccount");
    const sample = rows.slice(0, 4).map((r) => t("reconcile.health.income.each", { what: r.symbol ?? r.isin ?? t("reconcile.health.income.unknown"), date: r.date, amount: money(r.amount, r.currency) })).join("; ");
    issues.push({
      id: `unmatched_income:${accountId}`,
      kind: "unmatched_income",
      severity: "warn",
      title: t("reconcile.health.income.title", { count: rows.length, account: label }),
      detail: t("reconcile.health.income.detail", { list: rows.length > 4 ? t("reconcile.health.income.andMore", { list: sample }) : sample, days: INCOME_WINDOW_DAYS }),
      route: "/transactions",
      accountId,
    });
  }

  // Holdings the app reconstructed from the broker's own reports: assumptions, listed so they are seen.
  const reconstructed = new Map<string, string[]>();
  for (const row of input.transactions) if ((row.raw as Record<string, unknown> | null)?.reconstructed) reconstructed.set(row.accountId, [...(reconstructed.get(row.accountId) ?? []), row.id]);
  for (const [accountId, rebuiltIds] of reconstructed) {
    const n = rebuiltIds.length;
    const a = accountById.get(accountId);
    issues.push({
      id: `reconstructed_holdings:${accountId}`,
      kind: "reconstructed_holdings",
      severity: "info",
      title: t("reconcile.health.rebuilt.title", { count: n, account: a ? `${a.institution} · ${a.name}` : t("reconcile.names.anAccount") }),
      detail: t("reconcile.health.rebuilt.detail"),
      route: "/transactions",
      accountId,
      transactionIds: rebuiltIds,
    });
  }

  // Ledger anomalies the position engine noticed (oversells, buys without instrument, ...), said in the user's terms.
  const LEDGER_CAP = 20;
  const instrumentById = new Map(input.instruments.map((i) => [i.id, i]));
  book.warnings.slice(0, LEDGER_CAP).forEach((w, i) => {
    const d = describeLedgerWarning(w, instrumentById, accountById);
    issues.push({ id: `ledger_warning:${i}`, kind: "ledger_warning", severity: "warn", title: d.title, detail: d.detail, route: "/transactions", accountId: w.accountId, transactionIds: [w.txnId], ...(d.instrumentId ? { instrumentId: d.instrumentId } : {}) });
  });
  if (book.warnings.length > LEDGER_CAP) {
    // the rows the warnings not listed were noticed in, each once
    const rest = [...new Set(book.warnings.slice(LEDGER_CAP).map((w) => w.txnId))];
    issues.push({ id: "ledger_warning:more", kind: "ledger_warning", severity: "info", title: t("reconcile.health.ledger.more", { count: book.warnings.length - LEDGER_CAP }), route: "/transactions", transactionIds: rest });
  }

  const rank: Record<HealthSeverity, number> = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => rank[a.severity] - rank[b.severity] || a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title));
  return issues;
}
