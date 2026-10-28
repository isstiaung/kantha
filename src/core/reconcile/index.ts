// Reconciliation (statement checkpoints vs the engine) and data-health checks.
// Pure TS over the drizzle `Db`; no Tauri/DOM.

import type { Db } from "@/core/db/drizzle";
import { sourceIdsFor } from "@/core/market";
import { transferLinks, type Account, type Checkpoint, type Instrument, type Transaction } from "@/core/db/schema";
import { buildPositionBook, cashKey, instrumentKey, type PositionBook } from "@/core/engine/positions";
import { buildValuationContext, valuePositions, type ValuationContext } from "@/core/engine/valuation";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { daysBetween, today, type IsoDate } from "@/core/model/dates";
import { LIABILITY_ACCOUNT_TYPES, type AccountType, type CheckpointKind } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { isInflowLeg, isOutflowLeg, institutionTokens } from "@/core/transfers/match";
import { loadEngineInput } from "./load";

export { loadEngineInput } from "./load";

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

/** Account types whose "balance" checkpoint is the cash ledger rather than the whole account's value. */
const CASH_BASIS_TYPES: ReadonlySet<AccountType> = new Set(["bank", "credit_card", "broker"]);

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
  if (skipped > 0) return { value: null, note: `${skipped} position(s) could not be valued on ${date}` };
  return { value: total };
}

function reconcileBalance(e: Engine, account: Account, cp: Checkpoint): ReconciliationLine {
  const statement = cp.value ?? ZERO;
  const liability = LIABILITY_ACCOUNT_TYPES.has(account.type);
  let engine: Dec | null;
  let basis: ReconciliationLine["basis"];
  let note: string | undefined;
  if (CASH_BASIS_TYPES.has(account.type)) {
    basis = "cash";
    const book = bookAt(e, cp.date);
    engine = book.get(cashKey(account.id, cp.currency))?.quantity ?? ZERO;
    // Card statements report the amount owed as a positive figure (a credit balance is negative); the ledger carries it the other way round.
    if (liability) {
      engine = engine.neg();
      note = "shown as amount owed";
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

function reconcileHolding(e: Engine, account: Account, cp: Checkpoint, instruments: Map<string, Instrument>): ReconciliationLine {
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
    return { ...base, measure: "quantity", statement: cp.quantity ?? ZERO, engine: null, diff: null, tolerance: HOLDING_QTY_TOLERANCE, status: "warn", note: "holding checkpoint without an instrument" };
  }
  const book = bookAt(e, cp.date);
  const pos = book.get(instrumentKey(account.id, cp.instrumentId));
  if (cp.quantity !== null) {
    const engine = pos?.quantity ?? ZERO;
    const diff = engine.minus(cp.quantity);
    return { ...base, measure: "quantity", statement: cp.quantity, engine, diff, tolerance: HOLDING_QTY_TOLERANCE, status: statusFor(diff, cp.quantity, HOLDING_QTY_TOLERANCE) };
  }
  const statement = cp.value ?? ZERO;
  let engine: Dec | null = null;
  let note: string | undefined;
  // A deposit the bank's summary reports but the ledger has not booked yet: a to-do, not a discrepancy.
  if (!pos && instrument && (instrument.kind === "fd" || instrument.kind === "bond" || instrument.kind === "sdi")) {
    return { ...base, measure: "value", statement, engine: ZERO, diff: statement.neg(), tolerance: CASH_TOLERANCE, status: "warn", note: "not booked yet: add it from Fixed income → Deposits found in bank statements" };
  }
  if (!pos || pos.quantity.isZero()) engine = ZERO;
  else {
    const [v] = valuePositions([pos], cp.date, e.ctx);
    if (!v) engine = ZERO;
    else if (cp.currency === INR) engine = v.valueInr;
    else if (v.currency === cp.currency) engine = v.valueNative;
    if (engine === null) note = `no ${cp.currency} value for ${instrument?.name ?? cp.instrumentId} on ${cp.date}`;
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

/** Latest row by date, then createdAt. */
function latest<T extends { date: IsoDate; createdAt: string }>(rows: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const r of rows) {
    if (!best || r.date > best.date || (r.date === best.date && r.createdAt > best.createdAt)) best = r;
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
  const e: Engine = { ctx: buildValuationContext(input), txns: input.transactions, books: new Map() };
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
        if (!prev || c.createdAt > prev.createdAt) perInstrument.set(key, c);
      }
      for (const c of [...perInstrument.values()].sort((a, b) => (a.instrumentId ?? "").localeCompare(b.instrumentId ?? ""))) {
        lines.push(reconcileHolding(e, account, c, instruments));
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
  | "ledger_warning";

export type HealthSeverity = "info" | "warn" | "error";
export type HealthRoute = "/accounts" | "/instruments" | "/market" | "/transfers" | "/transactions" | "/reconcile";

export interface HealthIssue {
  /** Stable per (kind, subject) so the UI can key on it. */
  id: string;
  kind: HealthKind;
  severity: HealthSeverity;
  title: string;
  detail?: string;
  route: HealthRoute;
  accountId?: string;
  instrumentId?: string;
  transactionId?: string;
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

export async function dataHealth(db: Db, asOf?: IsoDate, opts: HealthOptions = {}): Promise<HealthIssue[]> {
  const date = asOf ?? today();
  const [input, checkpoints, links] = await Promise.all([
    loadEngineInput(db),
    repo.allCheckpoints(db),
    db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks),
  ]);
  const staleDays = opts.staleDays ?? input.staleDays ?? 7;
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
    if (cp === undefined) {
      issues.push({ id: `no_checkpoint:${a.id}`, kind: "no_checkpoint", severity: "warn", title: `${label} has no statement checkpoint`, detail: "Import a statement with a closing balance, or add a checkpoint by hand.", route: "/accounts", accountId: a.id });
    } else {
      const age = daysBetween(cp, date);
      if (age > checkpointStaleDays) {
        issues.push({ id: `stale_checkpoint:${a.id}`, kind: "stale_checkpoint", severity: "info", title: `${label}: last checkpoint is ${age} days old`, detail: `Latest checkpoint ${cp}.`, route: "/reconcile", accountId: a.id });
      }
    }
  }

  // Prices and valuations for what is actually held today.
  const book = buildPositionBook(input.transactions, date);
  const heldInstruments = new Set<string>();
  const heldIn = new Map<string, string[]>();
  for (const p of book.positions()) {
    if (p.instrumentId === null || p.quantity.isZero()) continue;
    heldInstruments.add(p.instrumentId);
    const list = heldIn.get(p.instrumentId);
    if (list) list.push(p.accountId);
    else heldIn.set(p.instrumentId, [p.accountId]);
  }
  for (const inst of input.instruments) {
    const held = heldInstruments.has(inst.id);
    if (inst.manualValued && inst.priceSource !== "accrual") {
      if (!held) continue;
      const missing = (heldIn.get(inst.id) ?? []).filter((acc) => ctx.valuations.latest(acc, inst.id, date, staleDays) === null && ctx.valuations.latest(acc, null, date, staleDays) === null);
      if (missing.length > 0) {
        issues.push({ id: `no_valuation:${inst.id}`, kind: "no_valuation", severity: "warn", title: `${inst.name} is manually valued but has no valuation`, detail: "Add a valuation so it counts in net worth.", route: "/instruments", instrumentId: inst.id });
      }
      continue;
    }
    if (held) {
      const p = ctx.prices.latest(inst.id, date, staleDays);
      if (p === null) {
        issues.push({ id: `no_price:${inst.id}`, kind: "no_price", severity: "error", title: `${inst.name} has no price at all`, detail: "It is held but cannot be valued.", route: "/market", instrumentId: inst.id });
      } else if (p.stale && inst.priceSource === "accrual") {
        issues.push({ id: `stale_price:${inst.id}`, kind: "stale_price", severity: "warn", title: `${inst.name}: still held, but its accrual stopped on ${p.date}`, detail: "Past the maturity date it was booked with and no closure in the statement: renewed, or the terms are wrong? Edit the terms, or import the bank's deposit summary.", route: "/instruments", instrumentId: inst.id });
      } else if (p.stale) {
        const age = daysBetween(p.date, date);
        issues.push({ id: `stale_price:${inst.id}`, kind: "stale_price", severity: "warn", title: `${inst.name}: last price is ${age} days old`, detail: `Latest price ${p.date} (${p.price.toFixed()} ${p.currency}).`, route: "/market", instrumentId: inst.id });
      }
    }
    if (!inst.manualValued && sourceIdsFor(inst).length === 0) {
      issues.push({ id: `no_price_source:${inst.id}`, kind: "no_price_source", severity: held ? "warn" : "info", title: `${inst.name} has no price source`, detail: held ? "No feed can price it from its symbol or identifiers; add one (yahoo / amfi / gold) or mark it manually valued." : "Not currently held.", route: "/instruments", instrumentId: inst.id });
    }
  }

  // Large cash legs nobody has classified or linked.
  const linked = new Set<string>();
  for (const l of links) {
    linked.add(l.outTxnId);
    linked.add(l.inTxnId);
  }
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  for (const t of input.transactions) {
    if (t.tradeDate > date) continue;
    if (!(isOutflowLeg(t) || isInflowLeg(t))) continue;
    if (linked.has(t.id) || t.flowClass !== null) continue;
    let inr: Dec | null = t.amount;
    if (t.currency !== INR) {
      const rate = t.fxRateToInr ?? ctx.fx.rate(t.currency, INR, t.tradeDate);
      inr = rate === null ? null : t.amount.times(rate);
    }
    if (inr === null || inr.lt(largeInr)) continue;
    // Only a leg that names one of the user's other accounts looks like a transfer between them;
    // salary, vendor and family payments are large too, and are not the transfer page's business.
    // Bank names inside the counterparty's details are theirs, not ours: a UPI handle ("cred.club@axisb"),
    // an IFSC code ("HDFC0000001"), an IMPS bank code with a masked account ("/HDFC/XXXXXX0001").
    // A UPI merchant payment (P2M) is never a transfer between own accounts. Tokens match whole words.
    const text = (t.narration ?? "")
      .toLowerCase()
      .replace(/\S+@\S+/g, " ")
      .replace(/\b[a-z]{4}0[a-z0-9]{6}\b/g, " ")
      .replace(/\/[a-z]{2,6}\/x{4,}\d*/g, " ");
    if (/\bupi\/p2m\b|\bp2m\b/.test(text)) continue;
    const wordRe = (tok: string) => new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    const namesOwnAccount = input.accounts.some((o) => o.id !== t.accountId && institutionTokens(o.institution).some((tok) => wordRe(tok).test(text)));
    if (!namesOwnAccount) continue;
    const a = accountById.get(t.accountId);
    issues.push({
      id: `unmatched_transfer:${t.id}`,
      kind: "unmatched_transfer",
      severity: "warn",
      title: `${t.type} of ${t.amount.toFixed(2)} ${t.currency} on ${t.tradeDate} is neither linked nor classified`,
      detail: `${a ? `${a.institution} · ${a.name}` : t.accountId}${t.narration ? ` · ${t.narration}` : ""}`,
      route: "/transfers",
      accountId: t.accountId,
      transactionId: t.id,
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
    issues.push({ id: `missing_fx:${ccy}`, kind: "missing_fx", severity: "error", title: `${m.count} ${ccy} transaction(s) have no INR rate`, detail: `No ${ccy}/INR rate on or before ${m.earliest}. Fetch or enter FX rates.`, route: "/market" });
  }

  // Ledger anomalies the position engine noticed (oversells, buys without instrument, ...).
  const LEDGER_CAP = 20;
  book.warnings.slice(0, LEDGER_CAP).forEach((w, i) => {
    issues.push({ id: `ledger_warning:${i}`, kind: "ledger_warning", severity: "warn", title: "Ledger anomaly", detail: w, route: "/transactions" });
  });
  if (book.warnings.length > LEDGER_CAP) {
    issues.push({ id: "ledger_warning:more", kind: "ledger_warning", severity: "info", title: `${book.warnings.length - LEDGER_CAP} more ledger anomalies`, route: "/transactions" });
  }

  const rank: Record<HealthSeverity, number> = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => rank[a.severity] - rank[b.severity] || a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title));
  return issues;
}
