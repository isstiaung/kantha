// The open items: everything that keeps a figure from being exact, each with the document that settles it. Built
// from the data on every call; nothing here writes. Four kinds:
//   mismatch  a balance or holding that disagrees with a statement (the latest checkpoint's failing lines)
//   doubt     a holding valued on something unconfirmed (an ended feed, no price, assumed terms or purity, broker
//             holdings no depository statement confirmed, a stale manual value)
//   gap       a period or account with no statement (holes between statements, an old last statement, transfers whose
//             other side is missing, income a broker reported that no bank shows, money sent to an institution with
//             no account)
//   plan      a source still to import, in the suggested order, then the rest

import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Account, type Checkpoint, type Instrument, type Transaction } from "@/core/db/schema";
import { FxIndex } from "@/core/engine/market";
import { netWorthAt } from "@/core/engine/networth";
import type { ValuedPosition } from "@/core/engine/valuation";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, today, type IsoDate } from "@/core/model/dates";
import { LIABILITY_ACCOUNT_TYPES, type AccountType } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { dataHealth, reconcileAccounts, type ReconciliationLine } from "@/core/reconcile";
import { balanceReader, fundRailFloat, type BalanceReader } from "@/core/reconcile/balance";
import { loadEngineInput } from "@/core/reconcile/load";
import { batchesAsOf, doubtfulTransferLinks, loadStatementCoverage, suggestMirrors, suggestTransfers, unplacedTransfers } from "@/core/transfers";
import { isInflowLeg, isOutflowLeg } from "@/core/transfers/match";
import { overdueReportedIncome } from "@/core/income";
import { termsOf } from "@/core/fixedincome/terms";
import { ignoredDeposits, scanDepositsDetailed } from "@/core/fixedincome/scan";
import { depositsToAdd } from "@/core/fixedincome/adoptForm";
import { suggestBondTerms } from "@/core/fixedincome/bondEvidence";
import { payoutSuggestionItems } from "@/core/fixedincome/payoutSuggestions";
import { remittanceItems } from "@/core/transfers/remittances";
import { goldPurityAssumed } from "@/core/market/sources/gold";
import { CASHLESS_ACCOUNT_TYPES } from "@/core/holdings/cashless";
import { MANUAL_SOURCE } from "@/core/market/types";
import { PLAN_GROUP_LABELS, PLAN_SOURCES, guideById, holdingsGuideFor, sourceForAccount, statementGuideFor } from "./catalogue";
import { firstActivityAfter, nextPeriodEnd, nextStatement, type ActivityEvidence } from "./due";
import type { AtStake, OpenItem, PlanSource, Settler, StakeMeasure, StatementCadence } from "./types";
import { DERIVED_BATCH_SOURCES } from "@/core/importers/derived";
import { fileEnd, printedSpan } from "@/core/importers/fileCovers";
import { sourceListsCashMovements } from "@/core/importers/bespoke/registry";
import { NAMED_ACCOUNT_SOURCES, NOT_STATEMENT_SOURCES, TEMPLATE_SOURCE_ID } from "@/core/importers/interop/shared";
import { ownRecordAccounts } from "@/core/transfers";
import { READER_GUIDES } from "@/core/importers/readerGuides";
import { EDGE_DAYS, writtenByApp } from "@/core/transfers/coverage";
import { HAND_STATEMENT_SOURCE, hasStatementStarts } from "@/core/importers/opening";

/** Days between two statements that still count as joined (a weekend, a statement cut on a holiday). */
export const HOLE_DAYS = 3;
/** An active account whose document has no cadence and whose last statement or printed balance is older than this may be behind (`nextStatementOut`). */
export const BEHIND_DAYS = 45;
/** Holdings confirmed by a statement of a document with no cadence, older than this, may be unconfirmed again (`nextStatementOut`). */
export const HOLDINGS_CONFIRMED_DAYS = 45;
/** A holding valued by a value typed in (a valuation, a manual price) older than this is listed as stale. */
export const HAND_VALUE_STALE_DAYS = 90;

/**
 * The day an account covered up to `covered` is behind: the day the statement after it is out by the catalogue's cadence for
 * the guide (the day the Sources page calls it Due). A PPF passbook to 31 March is not behind in June: the next one is out
 * after the next 31 March. A document issued only on activity (`activityOnly`) reads what happened since in `evidence`: none
 * is out (null) for a card not used since its last statement. A document with no cadence: more than `minDays` later.
 */
export function nextStatementOut(guideId: string, covered: IsoDate, minDays: number, evidence?: ActivityEvidence): IsoDate | null {
  const cadence = guideById(guideId).cadence;
  if (!cadence) return addDays(covered, minDays + 1);
  const activity = cadence.activityOnly && evidence ? firstActivityAfter(cadence.activityOnly.counts, covered, evidence) : undefined;
  return nextStatement(cadence, covered, activity)?.nextDue ?? null;
}

/**
 * Whether the catalogue says no statement exists for the document (`noReader`: a deposit receipt or advice, a hand list, a
 * screenshot, whose figures are typed in). An account whose own document is one of these has no statement to import, so "no
 * statement imported" is never an item for it: its deposits' terms are checked as doubts, and their payouts against the
 * bank's credits.
 */
const noStatementExists = (guideId: string): boolean => guideById(guideId).noReader === true;

const INR = "INR";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "28 Oct 2026". */
export function fmtDay(iso: IsoDate): string {
  const [y, m, d] = iso.split("-");
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
}

/** "₹1,830.40" for INR, "SGD 292.45" otherwise; Indian digit grouping. */
export function fmtMoney(amount: Dec, currency: string): string {
  const n = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(amount.toFixed(2)));
  return currency === INR ? `₹${n}` : `${currency} ${n}`;
}

const label = (a: Pick<Account, "institution" | "name">) => `${a.institution} · ${a.name}`;

/** Exchanges whose securities settle into an Indian depository (NSDL / CDSL). */
const INDIAN_EXCHANGES: ReadonlySet<string> = new Set(["NSE", "BSE"]);

/**
 * Whether an Indian depository (NSDL / CDSL) can hold the instrument, so its consolidated statement lists it: an Indian
 * ISIN (INE… shares and bonds, INF… funds, IN0… government securities) decides; without an ISIN, a listing on NSE or BSE; with
 * neither, a price in rupees. A US-listed share (a US ISIN, a US exchange, priced in dollars) is in no Indian depository. An
 * instrument not found counts as held there, as before.
 */
export function depositoryCanHold(inst: Pick<Instrument, "isin" | "exchange" | "currency"> | undefined): boolean {
  if (!inst) return true;
  const isin = inst.isin?.trim().toUpperCase();
  if (isin) return isin.startsWith("IN");
  const exchange = inst.exchange?.trim().toUpperCase();
  if (exchange) return INDIAN_EXCHANGES.has(exchange);
  return inst.currency.toUpperCase() === INR;
}

interface Context {
  asOf: IsoDate;
  /** App-written rows a hole between statements already lists as what bridged it: not listed again as a difference inside a statement. */
  bridged: Set<string>;
  /** Built only from what there was on asOf (OpenItemsOptions.cut). */
  cut: boolean;
  accounts: Account[];
  accountById: Map<string, Account>;
  instruments: Map<string, Instrument>;
  /** The rows read (cut to asOf when `cut`). */
  txns: Transaction[];
  /** Every row, whatever its date: what a statement's batch holds tells whether it was there on asOf. */
  allTxns: Transaction[];
  /** The printed balances and holdings read (cut to asOf when `cut`). */
  checkpoints: Checkpoint[];
  fx: FxIndex;
  valued: ValuedPosition[];
}

function stake(ctx: Context, amount: Dec, currency: string, measure: StakeMeasure): AtStake {
  const a = amount.abs();
  const rate = currency === INR ? D(1) : ctx.fx.rate(currency, INR, ctx.asOf);
  return { amount: a, currency, inr: rate === null ? null : a.times(rate), measure };
}

function stakeInr(amount: Dec, measure: StakeMeasure): AtStake {
  return { amount: amount.abs(), currency: INR, inr: amount.abs(), measure };
}
export interface OpenItemsOptions {
  /**
   * Only what there was on asOf: rows, printed balances and holdings dated after it, statements that start after it,
   * transfer links to rows after it and bank credits after it that a broker's reported income was matched to are left out, and
   * no statement covers a day after it. The rebuild check builds To settle this way, so a statement imported later does not
   * settle an item of the past; the app's own list reads everything, as Reconcile does.
   */
  cut?: boolean;
}

/** Every open item, unranked. */
export async function openItems(db: Db, asOf: IsoDate = today(), opts: OpenItemsOptions = {}): Promise<OpenItem[]> {
  const [accounts, instrumentList, allTxns, fxRates, input, allCheckpoints, allBatches] = await Promise.all([repo.listAccounts(db), repo.listInstruments(db), repo.allTransactions(db), repo.allFxRates(db), loadEngineInput(db), repo.allCheckpoints(db), repo.listImportBatches(db)]);
  const cut = opts.cut === true;
  const checkpoints = cut ? allCheckpoints.filter((c) => c.date <= asOf) : allCheckpoints;
  const ctx: Context = {
    asOf,
    cut,
    accounts,
    accountById: new Map(accounts.map((a) => [a.id, a])),
    instruments: new Map(instrumentList.map((i) => [i.id, i])),
    txns: cut ? allTxns.filter((t) => t.tradeDate <= asOf) : allTxns,
    allTxns,
    checkpoints,
    fx: new FxIndex(fxRates),
    valued: netWorthAt(input, asOf).valued,
    bridged: new Set(),
  };
  const batches = cut ? batchesAsOf(allBatches, allTxns, allCheckpoints, asOf) : allBatches;
  const holdingCheckpoints = new Set(checkpoints.filter((c) => c.kind === "holding").map((c) => c.accountId));
  const handBalances = new Set(checkpoints.filter((c) => c.kind === "balance" && c.source === HAND_STATEMENT_SOURCE).map((c) => c.accountId));
  const known = (s: PlanSource) => sourceState(ctx, batches, holdingCheckpoints, s, handBalances);
  const untracked = untrackedMoney(ctx, known);
  const measured = await mismatches(db, ctx);
  // a statement that disagrees about an instrument supersedes a doubt about it (an ended feed, the holding unconfirmed)
  const disputed = new Set(measured.map((m) => m.instrumentId).filter((id): id is string => !!id));
  // holes first: they record the rows that bridged them, which the doubts then do not list a second time
  const holes = await gaps(db, ctx, untracked, known);
  return [
    ...measured,
    ...(await doubts(db, ctx)).filter((d) => !d.instrumentId || !disputed.has(d.instrumentId)),
    ...holes,
    // bank credits that look like a holding's interest from a sender naming neither issuer nor platform: the user's word
    ...(await payoutSuggestionItems(db, asOf, cut)),
    // money sent abroad that no account here can be said to have received
    ...(await remittanceItems(db, asOf, cut)),
    ...planItems(known, untracked),
  ];
}

// -- Mismatches ---------------------------------------------------------------------------------------------------------

async function mismatches(db: Db, ctx: Context): Promise<OpenItem[]> {
  const out: OpenItem[] = [];
  const checkpoints = ctx.checkpoints;
  let coverage: Map<string, { from: IsoDate; to: IsoDate }[]> | null = null;
  const coverageNow = async () => (coverage ??= ctx.cut ? await loadStatementCoverage(db, ctx.allTxns, ctx.asOf) : await loadStatementCoverage(db, ctx.txns));
  for (const r of await reconcileAccounts(db, ctx.asOf)) {
    const a = r.account;
    for (const line of r.lines) {
      if (line.status === "ok" || line.diff === null) continue;
      const subject = line.basis === "holding" ? (line.instrumentName ?? "a holding") : line.basis === "cash" ? "cash" : "value";
      const more = line.diff.gt(0) ? "more than" : "less than";
      const unit = line.measure === "quantity" ? `${line.diff.abs().toFixed()} units` : fmtMoney(line.diff.abs(), line.currency);
      const settlers: Settler[] = [];
      // a fund the statement holds none of while the ledger still does: its payouts are recorded on its Events list
      let fundGone: string | null = null;
      if (line.basis === "holding") {
        const inst = line.instrumentId ? ctx.instruments.get(line.instrumentId) : undefined;
        const gone = line.statement.isZero() && (line.engine?.gt(0) ?? false);
        if (gone && inst?.kind === "mf") {
          // the statement holds none: what the units became is in the fund house's records and the broker's fund trades
          settlers.push({ guideId: "cams-cas", to: line.date, why: "it lists every payout and redemption of the fund's folio, and when the units went" });
          if (a.type === "broker") settlers.push({ guideId: "zerodha-tradebook-mf", to: line.date, why: "a redemption through the broker is a sale in its fund tradebook" });
          fundGone = inst.id;
        } else if (gone && a.type === "broker") {
          settlers.push({ guideId: "zerodha-tradebook-equity", to: line.date, why: "a sale the ledger lacks is in the tradebook" });
          settlers.push({ guideId: "depository-cas", to: line.date, why: "an earlier month's statement shows when the units left" });
        } else {
          settlers.push({ guideId: holdingsGuideFor(a), to: line.date, why: "it lists what the depository or fund house held for you on that date" });
        }
      } else {
        const from = await lastAgreed(ctx, a, checkpoints, line);
        // its own statements already cover those days: what is missing is the other side of money moved between it and an
        // account whose statements end before this balance (a broker's fund purchases paid from a bank)
        const spans = (await coverageNow()).get(a.id) ?? [];
        // statements back to back count as one stretch here, joined or not: what each holds is in the ledger
        const ownCovered = mergeAdjacent(spans).some((s) => s.from <= (from ?? line.date) && s.to >= line.date);
        if (!ownCovered) settlers.push({ guideId: statementGuideFor(a), ...(from ? { from } : {}), to: line.date, why: from ? `it itemises every movement between the balance that agreed on ${fmtDay(from)} and this one` : "it itemises every movement up to this balance" });
        // a broker's funds statement covering the days says nothing of a trade its tradebook lacks, which moves cash too
        else if (statementGuideFor(a) === "zerodha-funds-statement") settlers.push({ guideId: "zerodha-tradebook-equity", ...(from ? { from } : {}), to: line.date, why: "a trade the ledger lacks moves the account's cash as well" });
        for (const o of await staleCounterparts(db, ctx, a, from ?? addDays(line.date, -90), line.date, await coverageNow())) {
          settlers.push({ guideId: statementGuideFor(o.account), from: o.since, to: line.date, why: `money between ${label(o.account)} and this account after ${fmtDay(o.end)}, where ${label(o.account)}'s statements end, is missing from both` });
        }
        if (settlers.length === 0) settlers.push({ guideId: statementGuideFor(a), ...(from ? { from } : {}), to: line.date, why: "it itemises every movement up to this balance" });
      }
      // units off are worth what a unit was last priced at (the statement's own value per unit has no price history)
      let unitsAtStake: AtStake | null = null;
      if (line.measure === "quantity" && line.instrumentId) {
        const price = (await repo.pricesFor(db, line.instrumentId)).filter((p) => p.date <= line.date).sort((x, y) => x.date.localeCompare(y.date)).at(-1);
        if (price) unitsAtStake = stake(ctx, line.diff.abs().times(price.price), price.currency, "off");
      }
      out.push({
        id: `mismatch:${a.id}:${line.basis}:${line.instrumentId ?? "cash"}`,
        // units off rest on the units, not on what a unit is priced at today; money off rests on its amount
        ...(line.measure === "quantity" ? { basis: `units|${line.diff.toFixed()}` } : {}),
        kind: "mismatch",
        title: `${label(a)}: ${subject === "cash" ? "cash" : subject} is ${unit} ${more} the statement shows on ${fmtDay(line.date)}`,
        detail:
          line.measure === "quantity"
            ? fundGone
              ? `The statement shows ${line.statement.toFixed()} units; the ledger holds ${line.engine?.toFixed() ?? "none"}.${line.note ? ` ${line.note}.` : ""} A fund wound up or side-pocketed pays its units out in tranches. Record the fund's payouts on its Events list: each one extinguishes units, and the last takes what remains. That settles it.`
              : `The statement shows ${line.statement.toFixed()} units; the ledger holds ${line.engine?.toFixed() ?? "none"}.${line.note ? ` ${line.note}.` : ""} Units the ledger has no row for (a trade, a corporate action, units paid as a dividend, a fund's payout extinguishing them) are what such a difference usually is.`
            : `The statement shows ${fmtMoney(line.statement, line.currency)}; the ledger gives ${line.engine === null ? "nothing comparable" : fmtMoney(line.engine, line.currency)}.${line.note ? ` ${line.note}` : ""} A row the statement has and the ledger lacks (a charge, an interest credit, a payment) is what such a difference usually is.`,
        atStake: line.measure === "quantity" ? unitsAtStake : stake(ctx, line.diff, line.currency, "off"),
        settlers,
        accountId: a.id,
        ...(line.instrumentId ? { instrumentId: line.instrumentId } : {}),
        ...(fundGone ? { route: "/instruments" as const, routeSearch: `?events=${fundGone}`, routeLabel: "Events" } : { route: "/import" as const }),
      });
    }
  }
  return out;
}

/** Spans that touch or overlap (the next starts at most a day after the last ends) as one. */
function mergeAdjacent(spans: readonly { from: IsoDate; to: IsoDate }[]): { from: IsoDate; to: IsoDate }[] {
  const out: { from: IsoDate; to: IsoDate }[] = [];
  for (const s of [...spans].sort((x, y) => x.from.localeCompare(y.from))) {
    const last = out.at(-1);
    if (last && s.from <= addDays(last.to, 1)) last.to = s.to > last.to ? s.to : last.to;
    else out.push({ ...s });
  }
  return out;
}

/**
 * The first whole period of a document's cadence in [from, to] that no file's days touch: a calendar month, quarter or
 * financial year starting on or after `from` and ending on or before `to`; for a statement anchored to its own end (a card's
 * billing month), a month-long stretch. Null when every whole period in it has a file, or none fits.
 */
export function periodWithoutFile(c: StatementCadence, from: IsoDate, to: IsoDate, files: readonly { from: IsoDate; to: IsoDate }[]): { from: IsoDate; to: IsoDate } | null {
  const free = (p: { from: IsoDate; to: IsoDate }) => !files.some((f) => f.from <= p.to && f.to >= p.from);
  if (c.anchor === "statement") {
    // a billing month with no file: a month-long stretch no file touches
    let start = from;
    for (;;) {
      const p = { from: start, to: nextPeriodEnd(c, addDays(start, -1)) };
      if (p.to > to) return null;
      if (free(p)) return p;
      start = addDays(files.filter((f) => f.from <= p.to && f.to >= p.from).map((f) => f.to).sort().at(-1)!, 1);
    }
  }
  // the first period start on or after `from`: the day after the first period end on or after the day before it
  let start = addDays(nextPeriodEnd(c, addDays(from, -2)), 1);
  for (;;) {
    const end = nextPeriodEnd(c, start);
    if (end > to) return null;
    if (free({ from: start, to: end })) return { from: start, to: end };
    start = addDays(end, 1);
  }
}

/**
 * The accounts money moved between and `a` in [from, to] (linked transfers and created other sides) whose statements end before
 * `to`: rows between them after that day are missing from both.
 */
async function staleCounterparts(db: Db, ctx: Context, a: Account, from: IsoDate, to: IsoDate, coverage: Map<string, { from: IsoDate; to: IsoDate }[]>): Promise<{ account: Account; end: IsoDate; since: IsoDate }[]> {
  const byId = new Map(ctx.txns.map((t) => [t.id, t]));
  const others = new Set<string>();
  const inWindow = (t: Transaction | undefined) => t !== undefined && t.accountId === a.id && t.tradeDate >= from && t.tradeDate <= to;
  // the other account of each created other side here, and of each linked transfer with a leg here
  for (const t of ctx.txns) {
    if (!inWindow(t)) continue;
    const m = (t.raw as Record<string, unknown> | null)?.mirrorOf;
    const leg = typeof m === "string" ? byId.get(m) : undefined;
    if (leg && leg.accountId !== a.id) others.add(leg.accountId);
  }
  for (const l of await db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks)) {
    const [o, i] = [byId.get(l.outTxnId), byId.get(l.inTxnId)];
    if (inWindow(o) && i && i.accountId !== a.id) others.add(i.accountId);
    if (inWindow(i) && o && o.accountId !== a.id) others.add(o.accountId);
  }
  const out: { account: Account; end: IsoDate; since: IsoDate }[] = [];
  for (const id of others) {
    const o = ctx.accountById.get(id);
    // closed before these days: its statements end where it ended
    if (!o || (o.closedAt && o.closedAt < from)) continue;
    const end = (coverage.get(id) ?? []).map((s) => s.to).sort().at(-1);
    if (end && end < to && !(o.closedAt && end >= o.closedAt)) out.push({ account: o, end, since: addDays(end, 1) });
  }
  return out.sort((x, y) => x.end.localeCompare(y.end));
}

/** The latest earlier printed balance of the account the ledger reaches to the paisa: where the unexplained money starts. */
async function lastAgreed(ctx: Context, a: Account, checkpoints: readonly { accountId: string; kind: string; date: IsoDate; value: Dec | null }[], line: ReconciliationLine): Promise<IsoDate | null> {
  const earlier = checkpoints.filter((c) => c.accountId === a.id && c.kind === "balance" && c.value !== null && c.date < line.date).sort((x, y) => y.date.localeCompare(x.date));
  if (earlier.length === 0) return null;
  // only a cash ledger can be walked back like this; anything else is bounded by the previous printed balance
  const cashBasis: AccountType[] = ["bank", "broker"];
  if (line.basis !== "cash" || !cashBasis.includes(a.type) || LIABILITY_ACCOUNT_TYPES.has(a.type)) return earlier[0]!.date;
  const own = ctx.txns.filter((t) => t.accountId === a.id);
  for (const c of earlier) if (ledgerCashAt(ctx, a, own, c.date).minus(c.value!).abs().lt("0.01")) return c.date;
  return null;
}

/** Each account's rows (`own`, as the callers below filter them once per account) walked once, however many days are asked about. */
const ownReaders = new WeakMap<readonly Transaction[], BalanceReader>();

/** The account's cash on a date as a statement prints it: a broker's without the money in the fund rails. */
function ledgerCashAt(ctx: Context, a: Account, own: readonly Transaction[], date: IsoDate): Dec {
  let reader = ownReaders.get(own);
  if (!reader) ownReaders.set(own, (reader = balanceReader(own, a)));
  const cash = reader.at(a.currency, date);
  if (a.type !== "broker") return cash;
  const byId = new Map(own.map((t) => [t.id, t]));
  return cash.minus(fundRailFloat(own, date, (id) => byId.get(id)?.narration, (id) => ctx.instruments.get(id)?.kind === "mf", (id) => ["mf", "etf"].includes(ctx.instruments.get(id)?.kind ?? "")));
}

// -- Doubts -------------------------------------------------------------------------------------------------------------

async function doubts(db: Db, ctx: Context): Promise<OpenItem[]> {
  const out: OpenItem[] = [];
  const health = await dataHealth(db, ctx.asOf);
  const held = new Map<string, ValuedPosition[]>();
  for (const v of ctx.valued) {
    const id = v.position.instrumentId;
    if (!id || v.position.quantity.lte(0)) continue;
    held.set(id, [...(held.get(id) ?? []), v]);
  }
  // what a doubt rests on: the instrument and the units held, so an acceptance survives a price move but not a new purchase
  const unitsOf = (positions: readonly ValuedPosition[]) => positions.reduce((q, p) => q.plus(p.position.quantity), ZERO).toFixed();
  const valueOf = (positions: readonly ValuedPosition[]): AtStake | null => {
    let inr = ZERO;
    let any = false;
    const holdings: Record<string, Dec> = {};
    for (const v of positions) {
      if (v.valueInr === null) continue;
      inr = inr.plus(v.valueInr);
      any = true;
      const key = `${v.position.accountId}|${v.position.instrumentId}`;
      holdings[key] = (holdings[key] ?? ZERO).plus(v.valueInr);
    }
    return any ? { ...stakeInr(inr, "unverified"), holdings } : null;
  };
  const seen = new Set<string>();

  // a price feed that ended: the fund house's or the depository's statement shows what became of the units
  for (const issue of health) {
    if (issue.kind !== "stale_price" || issue.subtype !== "feed_ended" || !issue.instrumentId) continue;
    const inst = ctx.instruments.get(issue.instrumentId);
    const positions = held.get(issue.instrumentId);
    if (!inst || !positions) continue;
    const last = positions.map((p) => p.priceDate).filter((d): d is IsoDate => d !== null).sort().at(-1);
    seen.add(inst.id);
    // units held through a broker are in demat (Zerodha Coin's funds too): the depository's statement shows them first
    const inDemat = positions.some((p) => ctx.accountById.get(p.position.accountId)?.type === "broker");
    const span = { ...(last ? { from: last } : {}), to: ctx.asOf };
    const settlers: Settler[] =
      inst.kind === "mf"
        ? [
            ...(inDemat ? [{ guideId: "depository-cas", ...span, why: "it shows the units in demat: still held, extinguished, or moved to another scheme" }] : []),
            { guideId: "cams-cas", ...span, why: "it shows the fund's wind-up or merger: units paid out, or moved to another scheme" },
          ]
        : [{ guideId: "depository-cas", ...span, why: "it shows what the shares became: delisted, merged or renamed" }];
    out.push({
      id: `doubt:ended:${inst.id}`,
      basis: `${inst.id}|${unitsOf(positions)}`,
      kind: "doubt",
      title: `${inst.name}: valued at its last price${last ? ` of ${fmtDay(last)}` : ""}, but its price feed has ended`,
      detail: issue.detail ?? issue.title,
      atStake: valueOf(positions),
      settlers,
      instrumentId: inst.id,
      route: "/import",
    });
  }

  for (const [id, positions] of held) {
    const inst = ctx.instruments.get(id);
    if (!inst || seen.has(id)) continue;
    const accountIds = [...new Set(positions.map((p) => p.position.accountId))];
    // no price: carried at what it cost
    if (positions.some((p) => p.atCost || p.unpriced)) {
      const own = ctx.txns.filter((t) => t.instrumentId === id);
      const suggestion = suggestBondTerms(inst, own);
      const isDeposit = inst.kind === "fd";
      const guideId = inst.kind === "bond" || inst.kind === "sdi" ? "bond-terms" : isDeposit ? fdAdviceFor(ctx, accountIds) : "manual-valuation";
      out.push({
        id: `doubt:noprice:${id}`,
        basis: `${id}|${unitsOf(positions)}`,
        kind: "doubt",
        title: `${inst.name}: no price, so it is carried at what it cost`,
        detail: suggestion
          ? `Nothing prices it yet. The app can value it from terms it read from the evidence (${suggestion.basis}); apply them below, or enter its own terms.`
          : `Nothing prices it: no market feed knows it and it has no terms to accrue from. Its terms, or a dated value, settle it.`,
        atStake: valueOf(positions),
        settlers: [{ guideId, why: guideId === "manual-valuation" ? "a dated value is what it is worth that day" : "its terms let the app value it every day" }],
        ...(suggestion ? { suggestion: { label: "Value it from these terms", basis: suggestion.basis, action: { type: "bond_terms" as const, instrumentId: id, terms: suggestion.terms } } } : {}),
        instrumentId: id,
        route: "/instruments",
      });
      continue;
    }
    // deposit or bond terms the app had to assume
    const terms = termsOf(inst);
    if (terms?.assumed && terms.assumed.length > 0) {
      const which = terms.assumed.map((k) => k.replace(/([A-Z])/g, " $1").toLowerCase()).join(", ");
      out.push({
        id: `doubt:terms:${id}`,
        basis: `${id}|${[...terms.assumed].sort().join(",")}|${unitsOf(positions)}`,
        kind: "doubt",
        title: `${inst.name}: valued on assumed terms (${which})`,
        detail: `The statements did not print its ${which}, so the app assumed ${terms.assumed.length === 1 ? "it" : "them"}; the value rests on that. The deposit advice or the bond's terms state them.`,
        atStake: valueOf(positions),
        settlers: [{ guideId: inst.kind === "bond" || inst.kind === "sdi" ? "bond-terms" : fdAdviceFor(ctx, accountIds), why: "it prints the terms the value is computed from" }],
        instrumentId: id,
        route: "/fixed-income",
      });
    }
    // gold valued as 24 carat because no purity is set
    if (goldPurityAssumed(inst)) {
      out.push({
        id: `doubt:purity:${id}`,
        basis: `${id}|${unitsOf(positions)}`,
        kind: "doubt",
        title: `${inst.name}: valued as 24 carat gold, its purity is assumed`,
        detail: "Coins and bars are usually 24 carat. Jewellery is usually 22 carat (916) or 18 carat (750), worth about 8% or 25% less a gram. Set its purity on the Instruments page.",
        atStake: valueOf(positions),
        settlers: [{ guideId: "gold-invoice", why: "the invoice or the hallmark states the purity" }],
        instrumentId: id,
        route: "/instruments",
      });
    }
  }

  // broker holdings no depository statement has confirmed lately: one item per account. Only what an Indian depository can
  // hold counts: US shares held through a platform are in no CAS, and no statement the app reads lists them
  const checkpoints = ctx.checkpoints;
  for (const a of ctx.accounts.filter((x) => x.type === "broker")) {
    const positions = ctx.valued.filter((v) => v.position.accountId === a.id && v.position.instrumentId && v.position.quantity.gt(0) && depositoryCanHold(ctx.instruments.get(v.position.instrumentId)));
    if (positions.length === 0) continue;
    // confirmed until the depository's next statement after it is out (the catalogue's cadence)
    const holdingsGuide = "depository-cas";
    const evidence: ActivityEvidence = { rows: ctx.txns.filter((t) => t.accountId === a.id), balances: [] };
    const confirmedTill = (day: IsoDate) => nextStatementOut(holdingsGuide, day, HOLDINGS_CONFIRMED_DAYS, evidence);
    // none out yet (no trade since, and the half-year's statement not due): still confirmed
    const confirmed = new Set(checkpoints.filter((c) => c.accountId === a.id && c.kind === "holding" && c.instrumentId && ctx.asOf < (confirmedTill(c.date) ?? "9999-12-31")).map((c) => c.instrumentId!));
    const open = positions.filter((v) => !confirmed.has(v.position.instrumentId!));
    if (open.length === 0) continue;
    // confirmed before, but not lately: say since when, not "never"
    const lastConfirmed = checkpoints.filter((c) => c.accountId === a.id && c.kind === "holding" && c.instrumentId && open.some((v) => v.position.instrumentId === c.instrumentId)).map((c) => c.date).sort().at(-1) ?? null;
    const reconstructed = ctx.txns.filter((t) => t.accountId === a.id && (t.raw as Record<string, unknown> | null)?.reconstructed !== undefined).length;
    out.push({
      id: `doubt:holdings:${a.id}`,
      basis: open.map((v) => `${v.position.instrumentId}:${v.position.quantity.toFixed()}`).sort().join(";"),
      kind: "doubt",
      title: lastConfirmed
        ? `${label(a)}: ${open.length} holding${open.length === 1 ? "" : "s"} not confirmed by a depository statement since ${fmtDay(lastConfirmed)}`
        : `${label(a)}: ${open.length} holding${open.length === 1 ? "" : "s"} no depository statement has confirmed`,
      detail: `${reconstructed > 0 ? `${reconstructed} rows of this account were reconstructed from the broker's reports, so its holdings rest on that reading. ` : ""}The depository's consolidated statement lists the units actually held; importing it checks every holding against the ledger.`,
      atStake: valueOf(open),
      settlers: [{ guideId: "depository-cas", to: ctx.asOf, why: "it lists every unit held in the demat account at the month's end" }],
      accountId: a.id,
      route: "/import",
    });
  }

  // a value typed in (a valuation, a manual price) more than HAND_VALUE_STALE_DAYS old that the holding is counted at: what
  // it is worth now may be far from it. A property's estimate stands for a year and is said on Reconcile; a
  // holding whose feed ended or that has no price is listed above already
  const staleBefore = addDays(ctx.asOf, -HAND_VALUE_STALE_DAYS);
  const handValued = new Map<string, { positions: ValuedPosition[]; date: IsoDate; byPrice: boolean }>();
  const typedPrice = new Map<string, boolean>();
  const typedOn = async (instrumentId: string, day: IsoDate): Promise<boolean> => {
    const key = `${instrumentId}|${day}`;
    if (!typedPrice.has(key)) typedPrice.set(key, (await repo.pricesFor(db, instrumentId)).some((p) => p.date === day && p.source === MANUAL_SOURCE));
    return typedPrice.get(key)!;
  };
  for (const v of ctx.valued) {
    if (v.atCost || v.priceDate === null || v.priceDate >= staleBefore) continue;
    const id = v.position.instrumentId;
    let key: string;
    let byPrice = false;
    if (v.accountLevel) key = `account:${v.position.accountId}`;
    else {
      if (!id || v.position.quantity.lte(0) || seen.has(id) || ctx.instruments.get(id)?.kind === "real_estate") continue;
      // a value with no unit price is a valuation, always typed in; a unit price counts when it was typed in on Market data
      byPrice = v.priceNative !== null;
      if (byPrice && !(await typedOn(id, v.priceDate))) continue;
      key = id;
    }
    const prev = handValued.get(key);
    if (prev) {
      prev.positions.push(v);
      if (v.priceDate < prev.date) prev.date = v.priceDate;
    } else handValued.set(key, { positions: [v], date: v.priceDate, byPrice });
  }
  for (const [key, h] of [...handValued].sort(([x], [y]) => x.localeCompare(y))) {
    const accountId = key.startsWith("account:") ? key.slice("account:".length) : null;
    const name = accountId ? label(ctx.accountById.get(accountId) ?? { institution: "?", name: accountId }) : (ctx.instruments.get(key)?.name ?? key);
    const units = accountId ? "" : `|${unitsOf(h.positions)}`;
    out.push({
      id: `doubt:stale-value:${key}`,
      basis: `${key}|${h.date}${units}`,
      kind: "doubt",
      title: `${name}: counted at a value typed in on ${fmtDay(h.date)}, ${daysBetween(h.date, ctx.asOf)} days ago`,
      detail: `Its value in net worth is the last one entered by hand. One more than ${HAND_VALUE_STALE_DAYS} days old may be far from what it is worth now. Add a dated value${h.byPrice ? " (a price on Market data)" : ""}, or accept this with a reason.`,
      atStake: valueOf(h.positions),
      settlers: [{ guideId: "manual-valuation", to: ctx.asOf, why: "a dated value is what it is worth that day" }],
      ...(accountId ? { accountId, route: "/accounts" as const } : { instrumentId: key, route: h.byPrice ? ("/market" as const) : ("/instruments" as const) }),
    });
  }

  // a value entered by hand that has gone stale
  for (const issue of health) {
    if (issue.kind !== "no_valuation" || !issue.instrumentId) continue;
    const inst = ctx.instruments.get(issue.instrumentId);
    if (!inst) continue;
    out.push({
      id: `doubt:valuation:${inst.id}`,
      basis: inst.id,
      kind: "doubt",
      title: `${inst.name}: valued by hand, with no recent value`,
      detail: issue.detail ?? "Add a dated value so it counts in net worth.",
      atStake: null,
      settlers: [{ guideId: "manual-valuation", to: ctx.asOf, why: "a dated value is what it is worth that day" }],
      instrumentId: inst.id,
      route: "/instruments",
    });
  }

  // rows of your own record (the CSV template) not booked until filled in, and rows of Ghostfolio's
  // file not booked or booked without a value: the latest version of each file, by the file's own day and then its
  // fingerprint, so the order the versions were imported in does not matter
  const latest = new Map<string, { day: string; sha: string; batch: { accountId: string; source: string; filename: string; toFill: string[] } }>();
  for (const b of await repo.listImportBatches(db)) {
    if (!NAMED_ACCOUNT_SOURCES.has(b.source) || !b.accountId) continue;
    const day = typeof b.params.fileDay === "string" ? b.params.fileDay : b.importedAt.slice(0, 10);
    const key = `${b.source}|${b.accountId}|${b.filename}`;
    const was = latest.get(key);
    if (was && (was.day > day || (was.day === day && was.sha >= b.sha256))) continue;
    const toFill = Array.isArray(b.params.toFill) ? (b.params.toFill as unknown[]).filter((x): x is string => typeof x === "string") : [];
    latest.set(key, { day, sha: b.sha256, batch: { accountId: b.accountId, source: b.source, filename: b.filename, toFill } });
  }
  for (const { batch } of latest.values()) {
    const a = ctx.accountById.get(batch.accountId);
    if (!a || batch.toFill.length === 0) continue;
    const n = batch.toFill.length;
    if (batch.source !== TEMPLATE_SOURCE_ID) {
      const guideId = READER_GUIDES[batch.source];
      out.push({
        id: `doubt:file-rows:${a.id}:${batch.filename}`,
        basis: batch.toFill.join("\n"),
        kind: "doubt",
        title: `${batch.filename}: ${n} row${n === 1 ? "" : "s"} for ${label(a)} to look at`,
        detail: `These rows of a file another app wrote are not on the ledger, or are on it without a value: ${batch.toFill.join("; ")}. Enter what they mean by hand, or correct them in the app the file came from, export it again and import it (Import Documents/statements).`,
        atStake: null,
        settlers: guideId ? [{ guideId, why: "the rows are in the file exported from that app" }] : [],
        accountId: a.id,
        route: "/import",
      });
      continue;
    }
    out.push({
      id: `doubt:template-fill:${a.id}:${batch.filename}`,
      basis: batch.toFill.join("\n"),
      kind: "doubt",
      title: `${batch.filename}: ${n} row${n === 1 ? "" : "s"} for ${label(a)} to fill in`,
      detail: `These rows of your own record are not on the ledger until they say what they need: ${batch.toFill.join("; ")}. Fill them in the file, save it, and import it again (Import Documents/statements): the new version replaces the one before.`,
      atStake: null,
      settlers: [{ guideId: "manual-template", why: "the rows to fill are in your own file" }],
      accountId: a.id,
      route: "/import",
    });
  }

  // a statement whose own rows do not add up to a balance it prints: the app booked the difference so the account follows the
  // bank (after every import). Listed while it is not zero, so a row its reader could not read is not hidden
  for (const t of ctx.txns) {
    const raw = (t.raw as Record<string, unknown> | null) ?? {};
    if (t.type !== "OPENING_BALANCE" || t.instrumentId !== null || raw.adjustment !== "statement_gap" || t.importBatchId === null || t.amount.isZero() || ctx.bridged.has(t.id)) continue;
    const a = ctx.accountById.get(t.accountId);
    if (!a) continue;
    out.push({
      id: `doubt:adjusted:${a.id}:${t.tradeDate}`,
      basis: t.amount.toFixed(),
      kind: "doubt",
      title: `${label(a)}: the statement's rows do not add up to the balance it prints on ${fmtDay(t.tradeDate)}`,
      detail: `The app booked ${fmtMoney(t.amount, t.currency)} as a balance adjustment on that day so the account follows the bank's figure. A row the reader could not read, or one the bank printed and reversed, is what such a difference usually is. Once the missing row is on the ledger the adjustment goes by itself; or accept it with a reason.`,
      atStake: stake(ctx, t.amount.abs(), t.currency, "off"),
      settlers: [{ guideId: statementGuideFor(a), to: t.tradeDate, why: "it itemises every movement up to this balance" }],
      accountId: a.id,
      route: "/import",
    });
  }
  return out;
}

/** The deposit-advice guide for the bank holding a deposit: by the institution of the account it is in. */
function fdAdviceFor(ctx: Context, accountIds: readonly string[]): string {
  const inst = (ctx.accountById.get(accountIds[0] ?? "")?.institution ?? "").toLowerCase();
  if (/hdfc/.test(inst)) return "fd-advice-hdfc";
  if (/axis/.test(inst)) return "fd-advice-axis";
  if (/canara/.test(inst)) return "fd-advice-canara";
  if (/(?<!state |reserve |union |central )bank of india|\bboi\b/.test(inst)) return "fd-advice-boi";
  return "fd-advice";
}

// -- Left for review ----------------------------------------------------------------------------------------------------

/** What an acceptance of a list rests on: how many and how much, so one more (or one fewer) reopens it. */
const listBasis = (amounts: readonly Dec[]): string => `${amounts.length}|${amounts.reduce((s, a) => s.plus(a), ZERO).toFixed()}`;

/**
 * Transfers and deposits the app did not settle by itself (after an import it links pairs scoring 0.9 or more, creates the
 * other sides, and adds the deposits its values fill): each is the user's to look at, so each is listed.
 */
async function leftForReview(db: Db, ctx: Context): Promise<OpenItem[]> {
  const out: OpenItem[] = [];
  const pairs = await suggestTransfers(db, ctx.cut ? { asOf: ctx.asOf } : {});
  if (pairs.length > 0) {
    const dates = pairs.map((p) => p.from.tradeDate).sort();
    out.push({
      id: "gap:transfer-pairs",
      basis: listBasis(pairs.map((p) => p.from.amount)),
      kind: "gap",
      title: `${pairs.length} possible transfer${pairs.length === 1 ? "" : "s"} between your accounts to confirm or reject`,
      detail: `From ${fmtDay(dates[0]!)} to ${fmtDay(dates.at(-1)!)}. Each scores below the bar the app links at by itself (0.9), or shares a row with another candidate. Until confirmed, both rows count as money spent and earned rather than moved. Confirm each on Transfers, or reject one that is not yours.`,
      atStake: null,
      settlers: [],
      route: "/transfers",
    });
  }
  const doubtful = (await doubtfulTransferLinks(db)).filter((d) => !ctx.cut || (d.out.tradeDate <= ctx.asOf && d.in.tradeDate <= ctx.asOf));
  if (doubtful.length > 0) {
    out.push({
      id: "doubt:transfer-links",
      basis: listBasis(doubtful.map((d) => d.out.amount)),
      kind: "doubt",
      title: `${doubtful.length} linked transfer${doubtful.length === 1 ? "" : "s"} may not be between your accounts, or no longer balance`,
      detail: `${doubtful.map((d) => `${d.fromAccount.institution} → ${d.toAccount.institution} ${fmtDay(d.out.tradeDate)} ${fmtMoney(d.out.amount, d.out.currency)}: ${d.reasons.join("; ")}`).join(". ")}. Until unlinked they count as money moved, not spent or earned. On Transfers, unlink each that is not yours and keep one that is.`,
      atStake: null,
      settlers: [],
      route: "/transfers",
    });
  }
  const ignored = await ignoredDeposits(db);
  const byAccount = new Map<string, ReturnType<typeof depositsToAdd>>();
  for (const c of depositsToAdd(scanDepositsDetailed(ctx.txns, [...ctx.instruments.values()]).candidates, ignored)) byAccount.set(c.accountId, [...(byAccount.get(c.accountId) ?? []), c]);
  for (const [accountId, list] of byAccount) {
    const a = ctx.accountById.get(accountId);
    if (!a) continue;
    // an open deposit not added is money that left the account and is held nowhere in the app
    const open = list.filter((c) => c.closedDate === null);
    const held = open.reduce((s, c) => s.plus(c.principal), ZERO);
    out.push({
      id: `gap:deposits:${accountId}`,
      basis: listBasis(list.map((c) => c.principal)),
      kind: "gap",
      title: `${label(a)}: ${list.length} deposit${list.length === 1 ? "" : "s"} found in its statements, not added yet`,
      detail: `${list.map((c) => `…${c.reference.slice(-6)} from ${fmtDay(c.startDate)}, ${fmtMoney(c.principal, a.currency)}${c.closedDate ? `, closed ${fmtDay(c.closedDate)}` : ""}`).join("; ")}. The app adds a found deposit by itself only when its values fill the Add dialog. Add each from Fixed income → Deposits found, with the rate and maturity from its advice, or ignore one that is not a deposit.`,
      atStake: held.gt(0) ? stake(ctx, held, a.currency, "unrecorded") : null,
      settlers: [{ guideId: fdAdviceFor(ctx, [accountId]), why: "it prints the deposit's rate and maturity" }],
      accountId,
      route: "/fixed-income",
    });
  }
  return out;
}

// -- Gaps ---------------------------------------------------------------------------------------------------------------

interface Untracked {
  source: PlanSource;
  out: Dec;
  back: Dec;
  count: number;
  first: IsoDate;
  last: IsoDate;
}

/** Money between the user's banks or cards and an institution there is no account for, by the words its narrations carry. */
function untrackedMoney(ctx: Context, known: (s: PlanSource) => SourceState, listedElsewhere: ReadonlySet<string> = new Set()): Map<string, Untracked> {
  const result = new Map<string, Untracked>();
  const covered = new Set<string>();
  // an institution whose statement is in has its own rows; one whose account holds only created rows does not
  for (const s of PLAN_SOURCES) if (known(s) === "done") covered.add(s.id);
  const sources = PLAN_SOURCES.filter((s) => !covered.has(s.id) && s.narrationWords.length > 0);
  if (sources.length === 0) return result;
  for (const t of ctx.txns) {
    const a = ctx.accountById.get(t.accountId);
    if (!a || (a.type !== "bank" && a.type !== "credit_card") || t.instrumentId !== null || t.flowClass === "internal" || !t.narration || listedElsewhere.has(t.id)) continue;
    const outflow = isOutflowLeg(t);
    if (!outflow && !isInflowLeg(t)) continue;
    const source = sources.find((s) => s.narrationWords.some((w) => w.test(t.narration!)));
    if (!source) continue;
    // amounts are added in INR only: a foreign-currency card line is left out rather than mixed in
    if (t.currency !== INR) continue;
    const u = result.get(source.id) ?? { source, out: ZERO, back: ZERO, count: 0, first: t.tradeDate, last: t.tradeDate };
    if (outflow) u.out = u.out.plus(t.amount);
    else u.back = u.back.plus(t.amount);
    u.count++;
    if (t.tradeDate < u.first) u.first = t.tradeDate;
    if (t.tradeDate > u.last) u.last = t.tradeDate;
    result.set(source.id, u);
  }
  return result;
}

async function gaps(db: Db, ctx: Context, untracked: Map<string, Untracked>, known: (s: PlanSource) => SourceState): Promise<OpenItem[]> {
  const out: OpenItem[] = [];
  // the last day each account's imported statements say they cover: a printed period's end, else the last row it held
  const allBatches = await repo.listImportBatches(db);
  // your own record and other tools' exports are no statement: nothing they hold says how far statements reach
  const notStatementBatches = new Set(allBatches.filter((b) => NOT_STATEMENT_SOURCES.has(b.source)).map((b) => b.id));
  // accounts kept by your own record: its rows are the record, there is no statement to ask for
  const recordOnly = ownRecordAccounts(ctx.txns, allBatches);
  const fromStatement = (importBatchId: string | null): boolean => importBatchId === null || !notStatementBatches.has(importBatchId);
  const statementEnd = new Map<string, IsoDate>();
  for (const b of ctx.cut ? batchesAsOf(allBatches, ctx.allTxns, ctx.checkpoints, ctx.asOf) : allBatches) {
    if (!b.accountId || DERIVED_BATCH_SOURCES.has(b.source) || notStatementBatches.has(b.id)) continue;
    let to = fileEnd(b);
    if (!to) continue;
    if (to > ctx.asOf) to = ctx.asOf;
    if (!statementEnd.has(b.accountId) || to > statementEnd.get(b.accountId)!) statementEnd.set(b.accountId, to);
  }
  const coverage = ctx.cut ? await loadStatementCoverage(db, ctx.allTxns, ctx.asOf) : await loadStatementCoverage(db, ctx.txns);
  // the days each account's cash-listing files hold: a printed period (capped at the file's day), else first to last row, with
  // none of the margin coverage gives a file that prints no period (EDGE_DAYS)
  const fileSpans = new Map<string, { from: IsoDate; to: IsoDate }[]>();
  // the coverage edges a file prints, per account: a printed period's start and end, or the closing balance of a file that
  // prints no period (its period's end, exactly; its start too when it holds no rows). Any other coverage edge is a guess, the
  // EDGE_DAYS margin past a row-only file's first or last row
  const exactStarts = new Map<string, Set<IsoDate>>();
  const exactEnds = new Map<string, Set<IsoDate>>();
  {
    const cashBatches = new Map((ctx.cut ? batchesAsOf(allBatches, ctx.allTxns, ctx.checkpoints, ctx.asOf) : allBatches).filter((b) => b.accountId && sourceListsCashMovements(b.source)).map((b) => [b.id, b]));
    const rows = new Map<string, IsoDate[]>();
    for (const t of ctx.txns) {
      if (!t.importBatchId || !cashBatches.has(t.importBatchId) || !broughtIn(t)) continue;
      const list = rows.get(t.importBatchId);
      if (list) list.push(t.tradeDate);
      else rows.set(t.importBatchId, [t.tradeDate]);
    }
    const closingOf = new Map<string, IsoDate>();
    for (const c of ctx.checkpoints) {
      if (c.kind !== "balance" || !c.importBatchId || !cashBatches.has(c.importBatchId)) continue;
      const prev = closingOf.get(c.importBatchId);
      if (!prev || c.date > prev) closingOf.set(c.importBatchId, c.date);
    }
    const mark = (m: Map<string, Set<IsoDate>>, accountId: string, day: IsoDate) => m.set(accountId, (m.get(accountId) ?? new Set<IsoDate>()).add(day));
    for (const [id, b] of cashBatches) {
      const dates = (rows.get(id) ?? []).sort();
      const printed = printedSpan(b, dates.at(-1) ?? null);
      const closing = closingOf.get(id);
      if (printed) {
        mark(exactStarts, b.accountId!, printed.from);
        mark(exactEnds, b.accountId!, printed.to);
      } else if (closing) {
        mark(exactEnds, b.accountId!, closing);
        if (dates.length === 0) mark(exactStarts, b.accountId!, closing);
      }
      const span = printed ?? (dates.length > 0 ? { from: dates[0]!, to: dates.at(-1)! } : null);
      if (span) fileSpans.set(b.accountId!, [...(fileSpans.get(b.accountId!) ?? []), span]);
    }
  }
  const checkpoints = ctx.checkpoints;
  const appWritten = (t: Transaction) => {
    const raw = (t.raw as Record<string, unknown> | null) ?? {};
    return raw.impliedBalance !== undefined || raw.adjustment !== undefined;
  };

  for (const a of ctx.accounts) {
    if (CASHLESS_ACCOUNT_TYPES.has(a.type) || a.type === "esop_plan") continue;
    const own = ctx.txns.filter((t) => t.accountId === a.id);
    // an account with no rows but statements (a quiet one) can still fall behind; one with neither is the plan's to list
    if (own.length === 0 && !statementEnd.has(a.id) && !checkpoints.some((c) => c.accountId === a.id)) continue;
    const spans = [...(coverage.get(a.id) ?? [])].sort((x, y) => x.from.localeCompare(y.from));
    const startsRecorded = await hasStatementStarts(db, a.id);
    const statementCadence = guideById(statementGuideFor(a)).cadence;
    // holes between statements
    // the furthest day covered so far: a long statement that overlaps shorter ones leaves no hole inside it
    let reach = spans[0]?.to ?? null;
    for (let k = 1; k < spans.length; k++) {
      const next = spans[k]!;
      const coveredTo = reach!;
      if (next.to > coveredTo) reach = next.to;
      if (daysBetween(coveredTo, next.from) <= HOLE_DAYS) continue;
      const from = addDays(coveredTo, 1);
      const to = addDays(next.from, -1);
      // the printed balances either side: the previous statement's last one, and the next statement's first one
      const printed = checkpoints.filter((c) => c.accountId === a.id && c.kind === "balance" && c.value !== null);
      const before = printed.filter((c) => c.date <= addDays(coveredTo, HOLE_DAYS)).sort((x, y) => y.date.localeCompare(x.date))[0] ?? null;
      const after = printed.filter((c) => c.date >= next.from).sort((x, y) => x.date.localeCompare(y.date))[0] ?? null;
      // what the app had to book to bridge it: the next statement's opening plug or a gap adjustment
      const windowEnd = after?.date ?? next.to;
      // a statement's start plug is what bridges a hole and a difference inside a statement is its own item; in an
      // account whose imports recorded no starts (made by an older version) an adjustment did the bridging, and is listed here alone
      const bridging = own.filter((t) => appWritten(t) && t.tradeDate > coveredTo && t.tradeDate <= windowEnd && (!startsRecorded || (t.raw as Record<string, unknown> | null)?.adjustment === undefined));
      for (const t of bridging) ctx.bridged.add(t.id);
      const unexplained = bridging.reduce((s, t) => s.plus(t.amount.abs()), ZERO);
      // nothing bridged, and the ledger reaches the printed balance on both sides: nothing is missing (the two statements join)
      const reaches = (c: typeof before) => c !== null && ledgerCashAt(ctx, a, own, c.date).minus(c.value!).abs().lt("0.01");
      if (unexplained.isZero()) {
        // whether each side's edge is one a file prints (a period's start or end, a closing balance) or the margin coverage
        // guesses past a row-only file's rows
        const printedBefore = exactEnds.get(a.id)?.has(coveredTo) ?? false;
        const printedAfter = exactStarts.get(a.id)?.has(next.from) ?? false;
        // printed balances on both sides: they are the evidence, as before
        if (before !== null && after !== null) {
          if (reaches(before) && reaches(after)) continue;
        } else if (
          !(printedBefore && printedAfter) &&
          statementCadence !== undefined &&
          periodWithoutFile(statementCadence, printedBefore ? from : addDays(from, -EDGE_DAYS), printedAfter ? to : addDays(to, EDGE_DAYS), fileSpans.get(a.id) ?? []) === null
        ) {
          // files that print no balance on one side or both, of a document that comes out every month, quarter or year: days
          // between one file's last row and the next one's first are a quiet stretch unless a whole period of the document
          // lies in them that no file holds a day of, measured from a row-only side's row and a printed side's printed edge.
          // Between two printed edges the days are known to be in no file: a hole, as before
          continue;
        }
      }
      out.push({
        id: `gap:hole:${a.id}:${from}`,
        // the days it spans and what was booked to bridge them
        basis: `${from}|${to}|${unexplained.toFixed()}`,
        kind: "gap",
        title: `${label(a)}: no statement from ${fmtDay(from)} to ${fmtDay(to)}`,
        detail: unexplained.gt(0)
          ? `The balance changes across it, so money moved in these days; the app booked ${fmtMoney(unexplained, a.currency)} as an opening adjustment to bridge it until the statement for these days is imported.`
          : "Whatever moved in these days is not in the ledger.",
        atStake: unexplained.gt(0) ? stake(ctx, unexplained, a.currency, "unrecorded") : null,
        settlers: [{ guideId: statementGuideFor(a), from, to, why: "it lists every movement in those days" }],
        accountId: a.id,
        route: "/import",
      });
    }
    // an active account whose last statement is old, or that has none
    const lastPrinted = checkpoints.filter((c) => c.accountId === a.id && c.kind === "balance" && fromStatement(c.importBatchId)).map((c) => c.date).sort().at(-1) ?? null;
    // the last day a file holds (its printed end, else its last row), not the coverage span's end: that carries a row-only
    // file EDGE_DAYS past its last row, which can step over a period end and put "behind" off by a whole period
    const lastFileDay = (fileSpans.get(a.id) ?? []).map((s) => (s.to > ctx.asOf ? ctx.asOf : s.to)).sort().at(-1) ?? null;
    // a platform's holdings report or a depository statement checks a holding account too, though it prints no cash balance
    const lastHolding = checkpoints.filter((c) => c.accountId === a.id && c.kind === "holding" && fromStatement(c.importBatchId)).map((c) => c.date).sort().at(-1) ?? null;
    const lastStatementRow = own.filter((t) => t.importBatchId !== null && fromStatement(t.importBatchId) && broughtIn(t)).map((t) => t.tradeDate).sort().at(-1) ?? null;
    const end = [lastPrinted, lastFileDay, lastHolding, lastStatementRow, statementEnd.get(a.id) ?? null].filter((d): d is IsoDate => d !== null).sort().at(-1) ?? null;
    if (a.status !== "active") continue;
    if (end === null) {
      // nothing to check, or a document the app has no reader for (the catalogue says its contents are entered by hand)
      if (own.length === 0 || noStatementExists(statementGuideFor(a)) || recordOnly.has(a.id)) continue;
      out.push({
        id: `gap:none:${a.id}`,
        // the rows nothing checks: one more, or one fewer, reopens it
        basis: String(own.length),
        kind: "gap",
        title: `${label(a)}: no statement imported, so nothing checks its ${own.length} rows`,
        detail: "Its rows were entered or created without a statement behind them; a statement with balances lets the app check them.",
        atStake: null,
        settlers: [{ guideId: statementGuideFor(a), to: ctx.asOf, why: "its balances check every row" }],
        accountId: a.id,
        route: "/import",
      });
    } else if (ctx.asOf >= (nextStatementOut(statementGuideFor(a), end, BEHIND_DAYS, { rows: own, balances: checkpoints.filter((c) => c.accountId === a.id && c.kind === "balance") }) ?? "9999-12-31")) {
      const from = addDays(end, 1);
      out.push({
        id: `gap:behind:${a.id}`,
        // the last day covered: a statement that moves it on reopens an acceptance, the days passing do not
        basis: end,
        kind: "gap",
        title: `${label(a)}: statements end on ${fmtDay(end)}, ${daysBetween(end, ctx.asOf)} days ago`,
        detail: "Anything since then is missing from the ledger and from net worth.",
        atStake: null,
        settlers: [{ guideId: statementGuideFor(a), from, to: ctx.asOf, why: "it brings the account up to date" }],
        accountId: a.id,
        route: "/import",
      });
    }
  }

  // transfers between the user's accounts whose other side no statement shows yet
  const pending = await suggestMirrors(db, ctx.cut ? { asOf: ctx.asOf } : {});
  const byTo = new Map<string, typeof pending>();
  for (const m of pending) byTo.set(m.toAccount.id, [...(byTo.get(m.toAccount.id) ?? []), m]);
  for (const [toId, list] of byTo) {
    const to = ctx.accountById.get(toId);
    if (!to) continue;
    const dates = list.map((m) => m.leg.tradeDate).sort();
    const total = list.filter((m) => m.leg.currency === to.currency).reduce((s, m) => s.plus(m.leg.amount), ZERO);
    out.push({
      id: `gap:counterparts:${toId}`,
      basis: listBasis(list.map((m) => m.leg.amount)),
      kind: "gap",
      title: `${label(to)}: ${list.length} transfer${list.length === 1 ? "" : "s"} from your other accounts ${list.length === 1 ? "has" : "have"} no other side yet`,
      detail: `From ${fmtDay(dates[0]!)} to ${fmtDay(dates.at(-1)!)}. Until the other side exists they count as money leaving, and this account is short by them. Transfers → Create all adds them for now; this account's statement replaces them.`,
      atStake: total.gt(0) ? stake(ctx, total, to.currency, "unrecorded") : null,
      settlers: [{ guideId: statementGuideFor(to), from: dates[0]!, to: dates.at(-1)!, why: "it shows each of these transfers arriving or leaving" }],
      accountId: toId,
      route: "/transfers",
    });
  }

  // transfers naming several of the user's accounts at one platform, none showing the money: the user says which
  const unplaced = await unplacedTransfers(db, ctx.cut ? { asOf: ctx.asOf } : {});
  const byCandidates = new Map<string, typeof unplaced>();
  for (const u of unplaced) {
    // money sent abroad is asked per currency (remittanceItems)
    if (u.remittance) continue;
    const key = u.candidates.map((c) => c.id).sort().join("|");
    byCandidates.set(key, [...(byCandidates.get(key) ?? []), u]);
  }
  for (const [key, list] of byCandidates) {
    const names = list[0]!.candidates.map((c) => label(c));
    const dates = list.map((u) => u.leg.tradeDate).sort();
    const total = list.filter((u) => u.leg.currency === INR).reduce((s, u) => s.plus(u.leg.amount), ZERO);
    const out_ = list.filter((u) => isOutflowLeg(u.leg)).length;
    out.push({
      id: `gap:unplaced:${key}`,
      basis: listBasis(list.map((u) => u.leg.amount)),
      kind: "gap",
      title: `${fmtMoney(total, INR)} in ${list.length} transfer${list.length === 1 ? "" : "s"} naming ${names.join(" and ")}, without saying which`,
      detail: `From ${fmtDay(dates[0]!)} to ${fmtDay(dates.at(-1)!)}${out_ < list.length ? "" : ", all paid out"}. The narration names more than one of your accounts there and no row in either shows the money, so until you say which account each went to, it reads as ${out_ === list.length ? "spent" : "income or spending"}. On Transfers, create each one's other side in its account; the account's own statement replaces it later.`,
      atStake: total.gt(0) ? stakeInr(total, "unrecorded") : null,
      settlers: list[0]!.candidates.map((c) => ({ guideId: statementGuideFor(c), from: dates[0]!, to: dates.at(-1)!, why: "its statement shows which of these it received" })),
      route: "/transfers",
    });
  }

  // what the app leaves for the user after linking and adding by itself after each import: pairs below the bar it links at,
  // links that may not be between the user's accounts, deposits its values cannot fill (nothing is left behind unlisted)
  out.push(...(await leftForReview(db, ctx)));

  // income a broker reported that no bank statement shows
  const overdue = await overdueReportedIncome(db, ctx.asOf, ctx.cut ? { credits: new Set(ctx.txns.map((t) => t.id)) } : {});
  const byAccount = new Map<string, typeof overdue>();
  for (const r of overdue) byAccount.set(r.accountId, [...(byAccount.get(r.accountId) ?? []), r]);
  for (const [accountId, rows] of byAccount) {
    const a = ctx.accountById.get(accountId);
    if (!a) continue;
    const dates = rows.map((r) => r.date).sort();
    const total = rows.filter((r) => r.currency === INR).reduce((s, r) => s.plus(r.amount), ZERO);
    out.push({
      id: `gap:income:${accountId}`,
      basis: listBasis(rows.map((r) => r.amount)),
      kind: "gap",
      title: `${label(a)}: ${rows.length} dividend or interest payment${rows.length === 1 ? "" : "s"} it reported that no bank statement shows`,
      detail: `From ${fmtDay(dates[0]!)} to ${fmtDay(dates.at(-1)!)}. No bank credit in the ledger matches them. The statement of the bank account they were paid into may not be imported for those days, they may have been paid into an account the app does not have, or the credit may differ from what was reported in its amount or date.`,
      atStake: total.gt(0) ? stakeInr(total, "unrecorded") : null,
      settlers: [{ guideId: "account-statement", from: dates[0]!, to: dates.at(-1)!, why: `the statement of the bank account ${a.institution} pays into, for those days` }],
      accountId,
      route: "/import",
    });
  }

  // a fund's payout recorded as paid into an account the app does not have, or into a bank credit that is gone
  for (const t of ctx.txns) {
    const raw = (t.raw as Record<string, unknown> | null) ?? {};
    if (raw.fundEventRole !== "paid" || typeof raw.fundEvent !== "string" || !(raw.untracked || raw.creditMissing) || t.tradeDate > ctx.asOf) continue;
    const holding = typeof raw.holding === "string" ? ctx.instruments.get(raw.holding) : undefined;
    const name = holding?.name ?? "A fund";
    out.push({
      id: `gap:payout:${raw.fundEvent}`,
      basis: `${raw.untracked ? "untracked" : "credit missing"}|${t.tradeDate}|${t.amount.toFixed()}`,
      kind: "gap",
      title: raw.untracked ? `${name}: ${fmtMoney(t.amount, t.currency)} paid into an account not in the app` : `${name}: ${fmtMoney(t.amount, t.currency)} paid into a bank credit that is gone`,
      detail: raw.untracked
        ? `The fund paid it on ${fmtDay(t.tradeDate)}. The ledger has it leaving to an account the app does not have, so net worth is right but the money is not traced. Import that account's statement, then tick the credit in the payout on the fund's Events list.`
        : `The fund paid it on ${fmtDay(t.tradeDate)}. The bank credit the payout was linked to is no longer in the ledger, perhaps because its statement was deleted. Import the statement again, or tick the credit afresh in the payout on the fund's Events list.`,
      atStake: stake(ctx, t.amount, t.currency, "unrecorded"),
      settlers: [{ guideId: "account-statement", from: t.tradeDate, to: addDays(t.tradeDate, 15), why: "the statement of the account the fund paid into shows the credit" }],
      ...(holding ? { instrumentId: holding.id } : {}),
      route: "/instruments",
      ...(holding ? { routeSearch: `?events=${holding.id}`, routeLabel: "Events" } : {}),
    });
  }

  // money sent to an institution there is no account for. A payment already listed above (its other side to create, or which
  // of the institution's accounts it went to) is not counted again here
  const listed = new Set([...pending.map((m) => m.leg.id), ...unplaced.map((u) => u.leg.id)]);
  const notListed = listed.size > 0 ? untrackedMoney(ctx, known, listed) : untracked;
  for (const u of notListed.values()) {
    if (u.out.lte(0)) continue;
    // an account for it exists whose rows do not show the money (a payment it could show is listed above): not "no account here"
    const hasAccount = known(u.source) !== "none";
    if (u.source.accountType === "credit_card") {
      out.push({
        id: `gap:untracked:${u.source.id}`,
        basis: `${hasAccount ? "account" : "none"}|${u.count}|${u.out.toFixed()}`,
        kind: "gap",
        title: `${u.source.institution}: ${u.count} payment${u.count === 1 ? "" : "s"} to it (${fmtMoney(u.out, INR)}), but ${hasAccount ? "the card's account here does not show them" : "the card has no account here"}`,
        detail: `From ${fmtDay(u.first)} to ${fmtDay(u.last)}. Until the card's statements are imported, these payments stand in for what was spent on it, and whatever is owed on it now is missing from net worth. If the payments are not to your own card, accept this with that reason.`,
        atStake: null,
        settlers: u.source.guides.map((g) => ({ guideId: g, from: u.first, to: ctx.asOf })),
        sourceId: u.source.id,
        route: "/import",
      });
      continue;
    }
    out.push({
      id: `gap:untracked:${u.source.id}`,
      basis: `${hasAccount ? "account" : "none"}|${u.count}|${u.out.toFixed()}|${u.back.toFixed()}`,
      kind: "gap",
      title: `${fmtMoney(u.out, INR)} sent to ${u.source.institution}, ${hasAccount ? "whose account here does not show it" : "which has no account here"}`,
      detail: `${u.count} payment${u.count === 1 ? "" : "s"} from ${fmtDay(u.first)} to ${fmtDay(u.last)} name it${u.back.gt(0) ? `, and ${fmtMoney(u.back, INR)} came back` : ""}. Until its account is imported, that money reads as spent. If these payments are not to it (a person or shop with a similar name), accept this with that reason.`,
      atStake: stakeInr(u.out, "unrecorded"),
      settlers: u.source.guides.map((g) => ({ guideId: g, from: u.first, to: ctx.asOf })),
      sourceId: u.source.id,
      route: "/import",
    });
  }
  return out;
}

// -- The import plan ----------------------------------------------------------------------------------------------------

/** A row the user brought in (from a statement, or entered by hand), not one the app wrote: a created counterpart, a plug, a
 * reconstruction, a locker companion. */
const broughtIn = (t: Transaction): boolean => !writtenByApp(t) && (t.raw as Record<string, unknown> | null)?.cashless === undefined;


export type SourceState = "done" | "account_only" | "cash_only" | "none";

/** Sources whose account holds investments: a cash row alone (an opening balance typed in) does not bring them in. */
const HOLDING_ACCOUNT_TYPES: ReadonlySet<AccountType> = new Set(["broker", "bond_platform", "fd_platform", "mf_folio_set", "nps", "esop_plan", "physical"]);

type BatchLike = { source: string; filename: string; accountId?: string | null };

/**
 * An import names a source when its parser id or file name does, unless it went into an account of another source that the
 * name fits as well: an HDFC card statement in the card's account names HDFC, and is the card's, not HDFC Bank's. To settle
 * and the Sources page both read a source's imports by this.
 */
export function batchNamesSource(b: BatchLike, s: PlanSource, sourceOf: (accountId: string) => PlanSource | null): boolean {
  if (DERIVED_BATCH_SOURCES.has(b.source)) return false;
  if (!s.institutionMatch.test(b.source) && !s.institutionMatch.test(b.filename)) return false;
  const own = b.accountId ? sourceOf(b.accountId) : null;
  return own === null || own.id === s.id || !(own.institutionMatch.test(b.source) || own.institutionMatch.test(b.filename));
}

/**
 * Where a source stands. Done: an account of it holds a row the user brought in, or an import of it (its parser id or file
 * name names it) exists. Account only: an account exists, but holds only rows the app wrote (the other side of bank transfers
 * created on the Transfers page), so what the money bought is still not in the ledger. None: no account.
 */
export function sourceState(ctx: Pick<Context, "accounts" | "txns">, batches: readonly BatchLike[], holdingCheckpoints: ReadonlySet<string>, s: PlanSource, handBalances: ReadonlySet<string> = new Set()): SourceState {
  const accountById = new Map(ctx.accounts.map((a) => [a.id, a]));
  const sourceOf = (accountId: string): PlanSource | null => {
    const a = accountById.get(accountId);
    return a ? sourceForAccount(a) : null;
  };
  if (batches.some((b) => batchNamesSource(b, s, sourceOf))) return "done";
  const accounts = ctx.accounts.filter((a) => sourceForAccount(a)?.id === s.id);
  const holds = HOLDING_ACCOUNT_TYPES.has(s.accountType);
  let cash = false;
  for (const a of accounts) {
    const rows = ctx.txns.filter((t) => t.accountId === a.id && broughtIn(t));
    // an account that holds investments is in once one of them is (a row with an instrument, or a printed holding)
    // a cash account is in once a row of its own is, or a statement balance entered by hand (a card started from its latest one)
    if (!holds ? rows.length > 0 || handBalances.has(a.id) : rows.some((t) => t.instrumentId !== null) || holdingCheckpoints.has(a.id)) return "done";
    if (rows.length > 0) cash = true;
  }
  return cash ? "cash_only" : accounts.length > 0 ? "account_only" : "none";
}

function planItems(known: (s: PlanSource) => SourceState, untracked: Map<string, Untracked>): OpenItem[] {
  const ordered = PLAN_SOURCES.map((s, k) => ({ s, k }))
    .filter(({ s }) => !s.hidden)
    .sort((x, y) => (x.s.importOrder ?? Number.MAX_SAFE_INTEGER) - (y.s.importOrder ?? Number.MAX_SAFE_INTEGER) || x.k - y.k)
    .map(({ s }) => s);
  const out: OpenItem[] = [];
  for (const s of ordered) {
    const state = known(s);
    if (state === "done") continue;
    const u = untracked.get(s.id);
    out.push({
      id: `plan:${s.id}`,
      // where the source stands, and the payments seen going to it
      basis: `${state}|${u ? `${u.count}|${u.out.toFixed()}` : "0"}`,
      kind: "plan",
      title: `Import ${s.title}`,
      detail: `${PLAN_GROUP_LABELS[s.group]}.${state === "account_only" ? " Its account is set up but holds only rows the app created (the other side of transfers), so what the money bought is not in the ledger until its statement is imported." : state === "cash_only" ? " Its account has cash recorded but no holdings yet, so what the money bought is not in the ledger until its statement is imported." : ""}${s.importOrder === null ? " Not in the suggested order; listed after it." : ""}${u && u.out.gt(0) ? ` ${fmtMoney(u.out, INR)} has been seen going to it (${u.count} payment${u.count === 1 ? "" : "s"}, ${fmtDay(u.first)} to ${fmtDay(u.last)}).` : ""} If you have no account here, accept this with that reason.`,
      atStake: u && u.out.gt(0) ? stakeInr(u.out, "unrecorded") : null,
      settlers: s.guides.map((g) => ({ guideId: g })),
      planOrder: out.length + 1,
      sourceId: s.id,
      route: "/import",
    });
  }
  return out;
}
