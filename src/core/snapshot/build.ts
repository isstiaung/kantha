// Build a results snapshot from the data as it stands: what the app computes as of a date, keyed so that a rebuild
// from the same statements and decisions after a Start over produces the same file. Reads only: nothing here writes,
// and the To settle list is built with `openItems` (the part of `settleList` that records nothing).
//
// As of: every figure is computed from the rows dated on or before `asOf`, so statements imported later do not show as
// differences. Reconcile is the app's own list for that As-of date; To settle is built from what there was on it (rows,
// balances, statements, links and their coverage cut to it), so a statement imported later settles nothing of the past.
// Prices, NAVs, FX rates and valuations are read as the latest on or before the date valued, never after `asOf`. A snapshot
// is saved as of the last complete day (`lastCompleteDay`, the latest day every feed has closed): what is dated after it is provisional.
//
// Pure TS over the drizzle `Db`: no Tauri, no DOM.

import type { Db } from "@/core/db/drizzle";
import type { Account, Checkpoint, FundEventRow, Instrument, Transaction } from "@/core/db/schema";
import { allDisposals, buildAnalytics, indianFy, realisedPnl } from "@/core/analytics";
import { earliestDate, netWorthAt } from "@/core/engine/networth";
import { PositionBook, sortTransactions } from "@/core/engine/positions";
import { ValuationMemo, buildValuationContext, valuePositions, type EngineInput, type ValuationContext, type ValuedPosition } from "@/core/engine/valuation";
import { TERM_KEYS } from "@/core/fixedincome/terms";
import { MANUAL_SOURCE } from "@/core/market/types";
import { lastCompleteDay } from "@/core/market/closes";
import { ZERO, type Dec } from "@/core/model/decimal";
import { eachMonthEnd, isIsoDate, nowIso, type IsoDate } from "@/core/model/dates";
import { CASH_LEDGER_ACCOUNT_TYPES } from "@/core/model/enums";
import { reconcileAccounts } from "@/core/reconcile";
import { fundRailFloat, ledgerBalance } from "@/core/reconcile/balance";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { openItems } from "@/core/settle/items";
import { standings } from "@/core/settle/stage";
import { loadAccepted } from "@/core/settle/state";
import { listTransferLinks } from "@/core/transfers";
import { writtenByApp } from "@/core/transfers/coverage";
import { t } from "@/strings";
import { SNAPSHOT_KIND, SNAPSHOT_VERSION, compareKeys, type ResultsSnapshot, type SectionId, type SnapshotRecord, type SnapshotSection } from "./types";

const INR = "INR";
/** Separates the parts of a key. */
const SEP = " | ";

/** A Decimal written exactly: full precision, no exponent, and one zero. */
export function dec(d: Dec): string {
  return d.isZero() ? "0" : d.toFixed();
}
const decOrNull = (d: Dec | null | undefined): string | null => (d === null || d === undefined ? null : dec(d));

// -- Stable keys ------------------------------------------------------------------------------------------------------------

/** A UUID anywhere in a text (internal ids are fresh after Start over). */
export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export function accountBaseKey(a: Pick<Account, "institution" | "name">): string {
  return `${a.institution.trim()} · ${a.name.trim()}`;
}

export function instrumentBaseKey(i: Pick<Instrument, "isin" | "kind" | "symbol" | "name">): string {
  const isin = i.isin?.trim();
  return isin ? isin : `${i.kind}:${(i.symbol?.trim() || i.name.trim())}`;
}

export interface StableKeys {
  account(id: string): string;
  instrument(id: string): string;
  /** Any internal id inside a text (a To settle item's id, a fund event's figures) rewritten to its stable key. */
  rewrite(text: string): string;
}

/** An account number's tail the account carries (`identifiers.last4`), or null. */
export function accountTail(a: Pick<Account, "identifiers">): string | null {
  const v = a.identifiers?.["last4"];
  return typeof v === "string" && /^\d{4}$/.test(v) ? v : null;
}

/**
 * Keys for every account and instrument. Two accounts with the same institution and name are told apart by type and currency,
 * then by their account number's tail when each has its own, else numbered in the order of their first row up to `asOf` (its
 * date, type, amount and narration), which a rebuild reproduces: never by how many rows they hold, which a later statement
 * changes. Two instruments with the same key (one security entered twice) share it, so their figures add up under it. A fund
 * event's id is keyed as the fundEvents section keys it.
 */
export function stableKeys(
  accounts: readonly Account[],
  instruments: readonly Instrument[],
  txns: readonly Transaction[],
  asOf?: IsoDate,
  fundEvents: readonly Pick<FundEventRow, "id" | "accountId" | "instrumentId" | "date" | "kind">[] = [],
): StableKeys {
  const accountKey = new Map<string, string>();
  const groups = new Map<string, Account[]>();
  for (const a of accounts) {
    const k = accountBaseKey(a);
    groups.set(k, [...(groups.get(k) ?? []), a]);
  }
  // each account's first row up to asOf, the same whichever order the rows were stored in
  const firstRow = new Map<string, string>();
  for (const t of txns) {
    if (asOf !== undefined && t.tradeDate > asOf) continue;
    const sig = [t.tradeDate, t.type, dec(t.amount), t.currency, t.narration ?? ""].join("|");
    const f = firstRow.get(t.accountId);
    if (f === undefined || compareKeys(sig, f) < 0) firstRow.set(t.accountId, sig);
  }
  for (const [base, list] of groups) {
    if (list.length === 1) {
      accountKey.set(list[0]!.id, base);
      continue;
    }
    const withKind = new Map<string, Account[]>();
    for (const a of list) {
      const k = `${base} (${a.type}, ${a.currency})`;
      withKind.set(k, [...(withKind.get(k) ?? []), a]);
    }
    for (const [k, same] of withKind) {
      if (same.length === 1) {
        accountKey.set(same[0]!.id, k);
        continue;
      }
      // still the same: each by its own account number's tail, else in the order of what they first held
      const tails = same.map(accountTail);
      if (tails.every((t) => t !== null) && new Set(tails).size === same.length) {
        same.forEach((a, n) => accountKey.set(a.id, `${k} ••${tails[n]}`));
        continue;
      }
      const sig = (a: Account) => `${accountTail(a) ?? ""}|${firstRow.get(a.id) ?? "9999"}|${a.openedAt ?? ""}|${a.closedAt ?? ""}|${a.status}`;
      same.sort((x, y) => compareKeys(sig(x), sig(y)));
      same.forEach((a, n) => accountKey.set(a.id, `${k} #${n + 1}`));
    }
  }
  const instrumentKey = new Map(instruments.map((i) => [i.id, instrumentBaseKey(i)]));
  const txnById = new Map(txns.map((t) => [t.id, t]));
  const eventKey = new Map(
    fundEvents.map((e) => [e.id, [accountKey.get(e.accountId) ?? "(unknown account)", instrumentKey.get(e.instrumentId) ?? "(unknown instrument)", e.date, e.kind].join(SEP)]),
  );
  const one = (id: string): string | undefined => {
    const a = accountKey.get(id) ?? instrumentKey.get(id) ?? eventKey.get(id);
    if (a !== undefined) return a;
    const t = txnById.get(id);
    return t ? `${accountKey.get(t.accountId) ?? "?"} ${t.tradeDate} ${t.type} ${dec(t.amount)}` : undefined;
  };
  return {
    account: (id) => accountKey.get(id) ?? "(unknown account)",
    instrument: (id) => instrumentKey.get(id) ?? "(unknown instrument)",
    rewrite: (text) =>
      text
        .split(":")
        .map((seg) => one(seg) ?? seg)
        .join(":")
        .replace(UUID_RE, (id) => one(id) ?? "(unknown id)"),
  };
}

// -- Section helpers ----------------------------------------------------------------------------------------------------------

type Acc = Record<string, Dec | number | null>;

/**
 * Lines whose figures add up when two rows share a key: Decimals add, counts add, and an unknown figure (null: no FX rate, no
 * price) keeps the sum unknown. A field one row lacks takes the other's.
 */
class Sums {
  private readonly lines = new Map<string, Acc>();
  add(key: string, fields: Acc): void {
    const cur = this.lines.get(key);
    if (!cur) {
      this.lines.set(key, { ...fields });
      return;
    }
    for (const [f, v] of Object.entries(fields)) {
      const c = cur[f];
      if (c === undefined) cur[f] = v;
      else if (c === null || v === null) cur[f] = null;
      else if (typeof c === "number" && typeof v === "number") cur[f] = c + v;
      else if (typeof c !== "number" && typeof v !== "number") cur[f] = c.plus(v);
    }
  }
  section(): SnapshotSection {
    const out: SnapshotSection = {};
    for (const k of [...this.lines.keys()].sort(compareKeys)) {
      const line = this.lines.get(k)!;
      const rec: SnapshotRecord = {};
      for (const f of Object.keys(line).sort(compareKeys)) {
        const v = line[f];
        rec[f] = v === null || v === undefined ? null : typeof v === "number" ? v : dec(v);
      }
      out[k] = rec;
    }
    return out;
  }
}

/** Lines that do not add up: two that share a key get " (1)", " (2)" in the order of their contents, which a rebuild reproduces. */
function uniqueLines(entries: readonly [string, SnapshotRecord][]): SnapshotSection {
  const by = new Map<string, SnapshotRecord[]>();
  for (const [k, r] of entries) {
    const list = by.get(k);
    if (list) list.push(r);
    else by.set(k, [r]);
  }
  const out: SnapshotSection = {};
  for (const k of [...by.keys()].sort(compareKeys)) {
    const list = by.get(k)!;
    if (list.length === 1) {
      out[k] = sortRecord(list[0]!);
      continue;
    }
    const sorted = list.map(sortRecord).sort((x, y) => compareKeys(JSON.stringify(x), JSON.stringify(y)));
    sorted.forEach((r, n) => (out[`${k} (${n + 1})`] = r));
  }
  return out;
}

function sortRecord(r: SnapshotRecord): SnapshotRecord {
  const out: SnapshotRecord = {};
  for (const f of Object.keys(r).sort(compareKeys)) out[f] = r[f] ?? null;
  return out;
}

const year = (iso: IsoDate) => iso.slice(0, 4);
/**
 * A financial year as part of a record's key: "FY 2024-25", written here and nowhere else. A key is data, the same in every
 * language: two files saved under different languages must still line up record for record, so this is never the catalog's
 * text for a financial year (`fyLabel`), which is for the reader and may be worded another way. It is the form every
 * file saved so far has, so an earlier file compares as before.
 */
export const fyKey = (startYear: number): string => `FY ${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`;
const fy = (iso: IsoDate) => fyKey(indianFy(iso));

// -- The build ----------------------------------------------------------------------------------------------------------------

interface Ctx {
  db: Db;
  asOf: IsoDate;
  version: number;
  input: EngineInput;
  /** Rows dated on or before asOf. */
  txns: Transaction[];
  /** The engine input over those rows. */
  inputAsOf: EngineInput;
  keys: StableKeys;
  accounts: Map<string, Account>;
  instruments: Map<string, Instrument>;
  checkpoints: Checkpoint[];
  /** Every position valued at asOf. */
  valuedAsOf: ValuedPosition[];
}

/** The date a snapshot is saved as of: the last day every feed has closed (00:30 UTC the day after, `market/closes`). */
export { lastCompleteDay };

/** The results snapshot as of `asOf`, as `version` works its figures out. Reads only. */
export async function buildSnapshot(db: Db, asOf: IsoDate, version: number = SNAPSHOT_VERSION): Promise<ResultsSnapshot> {
  if (!isIsoDate(asOf)) throw new Error(t("settings.check.errors.notADate", { date: asOf }));
  const [input, checkpoints, fundEvents] = await Promise.all([loadEngineInput(db), repo.allCheckpoints(db), repo.listFundEvents(db)]);
  const txns = input.transactions.filter((t) => t.tradeDate <= asOf);
  const inputAsOf: EngineInput = { ...input, transactions: txns };
  const ctx: Ctx = {
    db,
    asOf,
    version,
    input,
    txns,
    inputAsOf,
    keys: stableKeys(input.accounts, input.instruments, input.transactions, asOf, fundEvents),
    accounts: new Map(input.accounts.map((a) => [a.id, a])),
    instruments: new Map(input.instruments.map((i) => [i.id, i])),
    checkpoints: checkpoints.filter((c) => c.date <= asOf),
    valuedAsOf: netWorthAt(inputAsOf, asOf).valued,
  };
  const sections: Record<SectionId, SnapshotSection> = {
    accounts: accountsSection(ctx),
    ledger: ledgerSection(ctx),
    handRows: handRowsSection(ctx),
    balances: balancesSection(ctx),
    holdings: holdingsSection(ctx),
    realised: realisedSection(ctx),
    income: incomeSection(ctx),
    netWorth: netWorthSection(ctx),
    netWorthByClass: netWorthByClassSection(ctx),
    reconcile: await reconcileSection(ctx),
    transfers: await transfersSection(ctx),
    settle: await settleSection(ctx),
    instruments: instrumentsSection(ctx),
    manualValues: manualValuesSection(ctx),
    fundEvents: await fundEventsSection(ctx),
    settings: await settingsSection(ctx),
  };
  return { kind: SNAPSHOT_KIND, version, asOf, createdAt: nowIso(), sections };
}

function accountsSection(c: Ctx): SnapshotSection {
  return uniqueLines(
    [...c.accounts.values()].map((a) => [c.keys.account(a.id), { type: a.type, currency: a.currency, country: a.country, status: a.status, closedAt: a.closedAt ?? null }]),
  );
}

/** Per account, calendar year, type and currency: how many rows, how many entered by hand, and their amount, fees and taxes. */
function ledgerSection(c: Ctx): SnapshotSection {
  const s = new Sums();
  for (const t of c.txns) {
    s.add([c.keys.account(t.accountId), year(t.tradeDate), t.type, t.currency].join(SEP), { rows: 1, hand: isHandRow(t) ? 1 : 0, amount: t.amount, fees: t.fees, taxes: t.taxes });
  }
  return s.section();
}

/** A row the user typed in: not from a statement, not written by the app (a locker's companion is the app's too). */
export function isHandRow(t: Transaction): boolean {
  return t.importBatchId === null && !writtenByApp(t) && (t.raw as Record<string, unknown> | null)?.cashless === undefined;
}

/** Every row entered by hand, so one not yet entered again is named. */
function handRowsSection(c: Ctx): SnapshotSection {
  const s = new Sums();
  for (const t of c.txns) {
    if (!isHandRow(t)) continue;
    const what = t.instrumentId ? c.keys.instrument(t.instrumentId) : "cash";
    s.add([c.keys.account(t.accountId), t.tradeDate, t.type, what, t.currency].join(SEP), { rows: 1, amount: t.amount, fees: t.fees, taxes: t.taxes, ...(t.quantity ? { quantity: t.quantity } : {}) });
  }
  return s.section();
}

/**
 * The ledger beside every balance a statement printed on or before asOf, compared as Reconcile compares it: the cash in that
 * currency (read as owed on a card), less money in the fund rails for a broker; the
 * whole account's value for an account that is not cash-based.
 */
function balancesSection(c: Ctx): SnapshotSection {
  const ctx = buildValuationContext(c.input);
  ctx.memo = new ValuationMemo();
  const symbolOf = (id: string) => c.instruments.get(id)?.symbol;
  const narration = new Map(c.input.transactions.map((t) => [t.id, t.narration]));
  const isFund = (id: string) => c.instruments.get(id)?.kind === "mf";
  const inFundOffer = (id: string) => ["mf", "etf"].includes(c.instruments.get(id)?.kind ?? "");
  const sorted = sortTransactions(c.txns);
  const cps = c.checkpoints.filter((cp) => cp.kind === "balance").sort((a, b) => compareKeys(a.date, b.date));
  const book = new PositionBook();
  const brokerRows = new Map<string, Transaction[]>();
  let i = 0;
  const entries: [string, SnapshotRecord][] = [];
  for (const cp of cps) {
    while (i < sorted.length && sorted[i]!.tradeDate <= cp.date) book.apply(sorted[i++]!);
    const account = c.accounts.get(cp.accountId);
    if (!account) continue;
    let ledger: Dec | null;
    if (CASH_LEDGER_ACCOUNT_TYPES.has(account.type)) {
      ledger = ledgerBalance(book, account, cp.currency, symbolOf);
      if (account.type === "broker") {
        // every row of the account, as Reconcile passes them: a redemption paid out after the date is still in the rails on it
        const k = `${account.id}|${cp.currency}`;
        let rows = brokerRows.get(k);
        if (!rows) {
          rows = c.input.transactions.filter((t) => t.accountId === account.id && t.currency === cp.currency);
          brokerRows.set(k, rows);
        }
        ledger = ledger.minus(fundRailFloat(rows, cp.date, (id) => narration.get(id), isFund, inFundOffer));
      }
    } else {
      ledger = accountValue(book, account.id, cp.date, cp.currency, ctx);
    }
    const printed = cp.value ?? ZERO;
    entries.push([
      [c.keys.account(cp.accountId), cp.date, cp.currency, cp.source].join(SEP),
      { printed: dec(printed), ledger: decOrNull(ledger), difference: ledger === null ? null : dec(ledger.minus(printed)) },
    ]);
  }
  return uniqueLines(entries);
}

/** The account's valued positions on `date` in `currency` (INR by value in INR, else native values in it); null when one could not be valued in it. */
function accountValue(book: PositionBook, accountId: string, date: IsoDate, currency: string, ctx: ValuationContext): Dec | null {
  const valued = valuePositions(
    book.positions().filter((p) => p.accountId === accountId),
    date,
    ctx,
  ).filter((v) => v.position.accountId === accountId);
  let total = ZERO;
  for (const v of valued) {
    if (currency === INR) {
      if (v.valueInr === null) return null;
      total = total.plus(v.valueInr);
    } else if (v.position.quantity.isZero()) continue;
    // a position valued in another currency has no figure in this one: the whole is not known, never the rest passed off as it
    else if (v.currency !== currency || v.valueNative === null) return null;
    else total = total.plus(v.valueNative);
  }
  return total;
}

function positionKey(c: Ctx, v: ValuedPosition): string {
  const a = c.keys.account(v.position.accountId);
  if (v.accountLevel) return [a, "account value"].join(SEP);
  if (v.position.instrumentId === null) return [a, `cash ${v.position.currency}`].join(SEP);
  return [a, c.keys.instrument(v.position.instrumentId)].join(SEP);
}

/** What each account holds at asOf: units (or the cash balance, or an account's whole value), cost in INR and value in INR. */
function holdingsSection(c: Ctx): SnapshotSection {
  const s = new Sums();
  for (const v of c.valuedAsOf) {
    const cash = v.position.instrumentId === null && !v.accountLevel;
    s.add(positionKey(c, v), { quantity: v.position.quantity, ...(cash ? {} : { costInr: v.position.costInr }), valueInr: v.valueInr });
  }
  return s.section();
}

/**
 * Realised gain per Indian FY, account and instrument (analytics' FIFO replay). What FDs and RDs paid is in the income section;
 * what NPS units that left had gained is here in a field of its own, as Returns shows it, and is no realised gain.
 */
function realisedSection(c: Ctx): SnapshotSection {
  const s = new Sums();
  const realised = realisedPnl(buildAnalytics(c.inputAsOf));
  const { sales, nps } = c.version === 1 ? { sales: allDisposals(realised), nps: [] } : realised;
  const keyOf = (x: (typeof sales)[number]): string => [fyKey(x.fy), c.keys.account(x.accountId), c.keys.instrument(x.instrumentId)].join(SEP);
  for (const sale of sales) {
    s.add(keyOf(sale), {
      sales: 1,
      proceedsInr: sale.proceedsInr,
      costInr: sale.costInr,
      gainInr: sale.gainInr,
      shortTermInr: sale.shortTermInr,
      longTermInr: sale.longTermInr,
    });
  }
  for (const x of nps) s.add(keyOf(x), { sales: 1, proceedsInr: x.proceedsInr, costInr: x.costInr, npsInr: x.gainInr });
  return s.section();
}

/**
 * Dividends, interest and coupons per Indian FY and account, by the instrument they are attributed to; with them, as interest,
 * what an FD or RD paid back over what was put in (before tax taken off, as an interest row's amount is).
 */
function incomeSection(c: Ctx): SnapshotSection {
  const s = new Sums();
  for (const t of c.txns) {
    if (t.type !== "DIVIDEND" && t.type !== "INTEREST" && t.type !== "COUPON") continue;
    const what = t.instrumentId ? c.keys.instrument(t.instrumentId) : "unattributed";
    s.add([fy(t.tradeDate), c.keys.account(t.accountId), t.type, what, t.currency].join(SEP), { rows: 1, amount: t.amount, taxes: t.taxes });
  }
  if (c.version === 1) return s.section();
  const taxes = new Map(c.txns.map((t) => [t.id, t.taxes]));
  for (const d of realisedPnl(buildAnalytics(c.inputAsOf)).deposits) {
    const tax = taxes.get(d.txnId) ?? ZERO;
    const amount = d.gainNative.plus(tax);
    if (amount.isZero() && tax.isZero()) continue; // paid back what was put in: its interest came in rows of its own
    s.add([fyKey(d.fy), c.keys.account(d.accountId), "INTEREST", c.keys.instrument(d.instrumentId), d.currency].join(SEP), { rows: 1, amount, taxes: tax });
  }
  return s.section();
}

/** INR values summed in key order, so the total is the same however the ledger happened to be ordered; unvalued positions counted apart. */
function stableSum(c: Ctx, valued: readonly ValuedPosition[]): { valueInr: string; unpriced: number } {
  const parts = valued
    .filter((v) => v.valueInr !== null)
    .map((v) => ({ k: positionKey(c, v), v: v.valueInr! }))
    .sort((a, b) => compareKeys(a.k, b.k) || a.v.cmp(b.v));
  let total = ZERO;
  for (const p of parts) total = total.plus(p.v);
  return { valueInr: dec(total), unpriced: valued.filter((v) => v.unpriced).length };
}

/** Net worth in INR at every month end from the earliest row to asOf (the last point is asOf itself). Projected value (unvested ESOPs) is not in it. */
function netWorthSection(c: Ctx): SnapshotSection {
  const first = earliestDate(c.txns);
  if (first === null) return {};
  const ctx = buildValuationContext(c.inputAsOf);
  ctx.memo = new ValuationMemo();
  const sorted = sortTransactions(c.txns);
  const book = new PositionBook(ctx.fx);
  let i = 0;
  const out: SnapshotSection = {};
  for (const date of eachMonthEnd(first, c.asOf)) {
    while (i < sorted.length && sorted[i]!.tradeDate <= date) book.apply(sorted[i++]!);
    const { valueInr, unpriced } = stableSum(
      c,
      valuePositions(book.positions(), date, ctx).filter((v) => v.assetClass !== "projected"),
    );
    out[date] = { totalInr: valueInr, unpriced };
  }
  return out;
}

/** Net worth at asOf by asset class (projected value is listed as its own class; it is not in the total). */
function netWorthByClassSection(c: Ctx): SnapshotSection {
  const byClass = new Map<string, ValuedPosition[]>();
  for (const v of c.valuedAsOf) {
    const list = byClass.get(v.assetClass);
    if (list) list.push(v);
    else byClass.set(v.assetClass, [v]);
  }
  const out: SnapshotSection = {};
  for (const cls of [...byClass.keys()].sort(compareKeys)) out[cls] = stableSum(c, byClass.get(cls)!);
  return out;
}

/** Reconcile as of asOf: each account's status and every line it compares (the latest balance, the latest holdings). */
async function reconcileSection(c: Ctx): Promise<SnapshotSection> {
  const entries: [string, SnapshotRecord][] = [];
  for (const r of await reconcileAccounts(c.db, c.asOf)) {
    const a = c.keys.account(r.account.id);
    entries.push([a, { status: r.status, checkpointDate: r.checkpointDate, source: r.checkpointSource }]);
    for (const l of r.lines) {
      const subject = l.basis === "holding" ? (l.instrumentId ? c.keys.instrument(l.instrumentId) : "holding") : l.basis;
      entries.push([[a, subject].join(SEP), { date: l.date, measure: l.measure, currency: l.currency, statement: dec(l.statement), ledger: decOrNull(l.engine), difference: decOrNull(l.diff), status: l.status }]);
    }
  }
  return uniqueLines(entries);
}

/** Transfer links whose two legs are on or before asOf: per year (of the leaving leg), pair of accounts and currency. */
async function transfersSection(c: Ctx): Promise<SnapshotSection> {
  const s = new Sums();
  for (const v of await listTransferLinks(c.db)) {
    if (v.out.tradeDate > c.asOf || v.in.tradeDate > c.asOf) continue;
    s.add([year(v.out.tradeDate), `${c.keys.account(v.out.accountId)} → ${c.keys.account(v.in.accountId)}`, v.out.currency].join(SEP), {
      links: 1,
      confirmed: v.link.confirmed ? 1 : 0,
      amount: v.out.amount,
    });
  }
  return s.section();
}

/**
 * To settle as of asOf, split as settleList splits it (open, plan, accepted) without recording anything: an item's id with
 * its internal ids rewritten, its amount and what the amount measures.
 */
async function settleSection(c: Ctx): Promise<SnapshotSection> {
  const [items, accepted] = await Promise.all([openItems(c.db, c.asOf, { cut: true }), loadAccepted(c.db)]);
  return uniqueLines(
    standings(items, accepted).map(({ item, state: standing }) => {
      const state = standing.s === "accepted" ? "accepted" : item.kind === "plan" ? "plan" : "open";
      return [
        c.keys.rewrite(item.id),
        { kind: item.kind, state, amount: decOrNull(item.atStake?.amount), currency: item.atStake?.currency ?? null, measure: item.atStake?.measure ?? null },
      ];
    }),
  );
}

/** The settings of every instrument the data uses that change what it is worth: kind, class, price source, manual valuation, gold purity, fixed-income terms. */
function instrumentsSection(c: Ctx): SnapshotSection {
  const used = new Set<string>();
  for (const t of c.txns) if (t.instrumentId) used.add(t.instrumentId);
  for (const cp of c.checkpoints) if (cp.instrumentId) used.add(cp.instrumentId);
  for (const v of c.input.valuations) if (v.instrumentId && v.date <= c.asOf) used.add(v.instrumentId);
  const entries: [string, SnapshotRecord][] = [];
  for (const id of used) {
    const i = c.instruments.get(id);
    if (!i) continue;
    const rec: SnapshotRecord = { kind: i.kind, assetClass: i.assetClass, priceSource: i.priceSource ?? null, manualValued: i.manualValued, gold: i.identifiers["gold"] ?? null };
    for (const k of ["kind", ...TERM_KEYS]) {
      const v = i.identifiers[k];
      if (v !== undefined) rec[`terms.${k}`] = v;
    }
    entries.push([c.keys.instrument(id), rec]);
  }
  return uniqueLines(entries);
}

/** Prices entered by hand and valuations (by hand or from a statement), on or before asOf. */
function manualValuesSection(c: Ctx): SnapshotSection {
  const entries: [string, SnapshotRecord][] = [];
  for (const p of c.input.prices) {
    if (p.source !== MANUAL_SOURCE || p.date > c.asOf) continue;
    entries.push([["price", c.keys.instrument(p.instrumentId), p.date].join(SEP), { price: dec(p.price), currency: p.currency }]);
  }
  for (const v of c.input.valuations) {
    if (v.date > c.asOf) continue;
    const what = v.instrumentId ? c.keys.instrument(v.instrumentId) : "whole account";
    entries.push([["valuation", c.keys.account(v.accountId), what, v.date].join(SEP), { value: dec(v.value), currency: v.currency }]);
  }
  return uniqueLines(entries);
}

/** Fund events dated on or before asOf, their figures flattened with every internal id rewritten. */
async function fundEventsSection(c: Ctx): Promise<SnapshotSection> {
  const entries: [string, SnapshotRecord][] = [];
  for (const e of await repo.listFundEvents(c.db)) {
    if (e.date > c.asOf) continue;
    const rec: SnapshotRecord = {};
    flatten(c, "params", e.params, rec);
    entries.push([[c.keys.account(e.accountId), c.keys.instrument(e.instrumentId), e.date, e.kind].join(SEP), rec]);
  }
  return uniqueLines(entries);
}

function flatten(c: Ctx, path: string, v: unknown, out: SnapshotRecord): void {
  if (v === null || v === undefined) out[path] = null;
  else if (Array.isArray(v)) out[path] = v.map((x) => (typeof x === "string" ? c.keys.rewrite(x) : JSON.stringify(x))).sort(compareKeys).join(", ");
  else if (typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>)) flatten(c, `${path}.${k}`, x, out);
  else if (typeof v === "string") out[path] = c.keys.rewrite(v);
  else if (typeof v === "number" || typeof v === "boolean") out[path] = v;
  else out[path] = String(v);
}

/** The preferences that change values, allocation targets and goals: all wiped by Start over and set again by hand. */
async function settingsSection(c: Ctx): Promise<SnapshotSection> {
  const [app, targets, goals, links] = await Promise.all([repo.getAppSettings(c.db), repo.listTargets(c.db), repo.listGoals(c.db), repo.listGoalLinks(c.db)]);
  const entries: [string, SnapshotRecord][] = [
    ["preferences", { baseCurrency: app.baseCurrency, staleDays: app.staleDays, esopVestedInNetWorth: app.esopVestedInNetWorth, benchmarks: [...app.benchmarks].sort(compareKeys).join(", ") }],
  ];
  for (const t of targets) entries.push([["target", t.dimension, t.key].join(SEP), { percent: dec(t.targetPct) }]);
  for (const g of goals) {
    const linked = links
      .filter((l) => l.goalId === g.id)
      .map((l) => `${l.accountId ? c.keys.account(l.accountId) : ""}${l.instrumentId ? ` ${c.keys.instrument(l.instrumentId)}` : ""} ${dec(l.allocationPct)}%`.trim())
      .sort(compareKeys)
      .join("; ");
    entries.push([["goal", g.name.trim()].join(SEP), { targetAmount: dec(g.targetAmount), targetDate: g.targetDate, expectedReturnPct: dec(g.expectedReturnPct), links: linked }]);
  }
  return uniqueLines(entries);
}

/** Every value in a snapshot, for checks that no internal id slipped in. */
export function* snapshotStrings(s: ResultsSnapshot): Generator<string> {
  for (const sec of Object.values(s.sections)) {
    for (const [k, line] of Object.entries(sec ?? {})) {
      yield k;
      for (const [f, v] of Object.entries(line)) {
        yield f;
        if (typeof v === "string") yield v;
      }
    }
  }
}

