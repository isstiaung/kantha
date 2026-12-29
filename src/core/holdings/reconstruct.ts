// Holdings reconstructed from the broker's own reports and the price feed.
//
// A tradebook lists trades; it never lists a bonus issue, a split, a demerger allotment, an ETF's
// unit dividend, a bond bought on the broker's bonds platform, or shares transferred in from another
// demat. Those units are real, and the evidence for them is already in hand: the broker's Tax P&L
// lists every lot it sold with its entry date and cost ("Tradewise Exits") and states the quantity
// every dividend or interest line was paid on; the price feed reports every split and bonus of a
// listed share. From that this module books, in one batch per account (source
// `holdings_reconstruction`, replaced on every run), the acquisitions the ledger never saw:
//   0. splits the price feed reported: a holding on the day before a split (ex-date) is multiplied;
//      the units the ledger never gained become a SPLIT row on that date (a 1:1 bonus arrives as
//      "2:1"; a reverse split as "1:10", a negative quantity; a fractional entitlement of a share is
//      paid in cash, so whole-unit instruments round down), net of any bonus or split row the ledger
//      already lists from three days before to three weeks after it;
//   1. reported lots: for each instrument and entry date, quantity beyond what the ledger acquired
//      within a few days of it (a SIP is dated by its allotment in the report and by its order in
//      the tradebook; units are claimed nearest first, each only once; a lot sold after a split is
//      reported in post-split units, so the ledger's units are multiplied by the splits between the
//      two dates before the comparison) → a BONUS row when the report's cost is zero, claimed first
//      against the SPLIT or BONUS row of a split within three weeks (a bonus is credited days after
//      its ex-date); otherwise a BUY paid from the account's cash (the money left the broker's
//      ledger, and its year-end balance proves it), except a demerger allotment — an instrument
//      never bought here whose every entry date is a purchase date of another holding — which
//      arrives in kind at the apportioned cost;
//   2. reported income: a holding, at the start of the ex- or record date, smaller than the
//      quantity a payment was made on → the shortfall the day before: a bond or SGB as a BUY at the
//      face value or issue price the interest per unit implies (coupon from the symbol, payments'
//      spacing), a fund as a BUY at its NAV, a listed share or ETF as a BUY at the market price of
//      the year-end at which the money left, else as a BONUS at no cost (a bonus or split neither
//      the tradebook nor the feed listed, or units transferred in). A BUY paid from cash is dated at
//      the first year-end balance checkpoint of the broker's at which the ledger's cash runs ahead
//      of the broker's by at least that cost MORE than it did at the previous checkpoint (the money
//      left in that year; an older, unrelated gap does not pull it back), never before the year an
//      SGB's symbol says it was issued, else the day before the first payment (a bond or fund).
// Lots and income lines are walked in date order with each split applied before the first event on
// or after its date, so units booked before a split are multiplied by it and a payment after it is
// measured against post-split units. Every row says so in its narration and `raw.reconstructed`;
// Reconcile shows them as assumptions. A row the user edited keeps the edit across re-runs (same
// evidence, same hash); one they deleted comes back, which the Reconcile line says.

import { brokersSharingDemat, sharingDemat } from "./demat";
import type { Db } from "@/core/db/drizzle";
import type { Instrument, ReportedIncomeRow, Transaction } from "@/core/db/schema";
import { acquiredOn, buildPositionBook } from "@/core/engine/positions";
import { fundRailFloat, ledgerBalance } from "@/core/reconcile/balance";
import { commitImport, deleteImport } from "@/core/importers/commit";
import { hashRows, legacyHashRows } from "@/core/importers/hash";
import { RECONSTRUCTION_SOURCE } from "@/core/importers/derived";
import { markRebuilding, markRebuilt, unfinishedImports } from "@/core/importers/unfinished";
import type { CanonicalRow } from "@/core/importers/types";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, today, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { exactPercent, unitsText, wordList } from "@/core/model/labels";
import { parseSplitRatio, unitsAfterSplit } from "@/core/model/splits";
import { t } from "@/strings";
import { day, money, moneyFixed, quantity } from "@/strings/format";

export { parseSplitRatio, unitsAfterSplit, wholeUnitsOnly } from "@/core/model/splits";

export { RECONSTRUCTION_SOURCE };
/** `corporate_actions.source` of a split the broker's own lots prove and no feed listed. */
export const INFERRED_SPLIT_SOURCE = "broker_lots";
const QTY_TOLERANCE = D("0.000001");
/** Face values bonds are issued at; a derived figure within 15% of one of these is that one. */
const NICE_FACES = [100, 1000, 5000, 10000, 100000, 1000000].map((n) => D(n));

export interface ReconstructionResult {
  batchId: string | null;
  created: number;
  fromLots: number;
  fromIncome: number;
  fromSplits: number;
  /** One line per reconstructed row, in the user's terms. */
  lines: string[];
}

const ACQUIRING: ReadonlySet<Transaction["type"]> = new Set(["BUY", "BONUS", "SPLIT", "CORP_ACTION", "OPENING_BALANCE", "DEPOSIT", "REWARD"]);
/** Rows in which a split's or bonus's new units already stand. */
const CORPORATE_ROWS: ReadonlySet<Transaction["type"]> = new Set(["SPLIT", "BONUS", "CORP_ACTION"]);
/** A report's entry date and the tradebook's trade date for the same units can differ by a settlement or an allotment. */
export const LOT_MATCH_DAYS = 3;
/** Bonus shares are credited after the ex-date the feed reports: within two working days today, up to two weeks before 2024. */
export const BONUS_CREDIT_DAYS = 21;

const dayNumber = (iso: IsoDate): number => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

interface SplitRatio {
  day: number;
  ratio: Dec;
}

/**
 * The ledger's acquisitions of one instrument with the units not yet claimed by a reported lot. A row that carries its lot's
 * purchase date (raw.acquiredDate: a demerger's units, a side pocket's, a merged scheme's) is matched by that
 * date, as the broker's report dates the lot; the splits after the day it arrived multiply it.
 */
class Acquisitions {
  private readonly rows: { day: number; arrived: number; left: Dec; corporate: boolean }[];
  constructor(ledger: readonly Transaction[], instrumentId: string, private readonly splits: readonly SplitRatio[]) {
    this.rows = ledger
      .filter((t) => t.instrumentId === instrumentId && ACQUIRING.has(t.type) && t.quantity !== null && t.quantity.gt(0))
      .map((t) => ({ day: dayNumber(acquiredOn(t)), arrived: dayNumber(t.tradeDate), left: t.quantity!, corporate: CORPORATE_ROWS.has(t.type) }));
  }
  /** A row this run booked that a later lot may claim (a split's new units, a bonus a dividend proved). */
  add(date: IsoDate, quantity: Dec, corporate: boolean): void {
    if (quantity.gt(0)) this.rows.push({ day: dayNumber(date), arrived: dayNumber(date), left: quantity, corporate });
  }
  /** What one unit acquired on `day` had become by `exitDay`: the product of the splits between the two. */
  factor(day: number, exitDay: number): Dec {
    let f = D(1);
    for (const s of this.splits) if (s.day > day && s.day <= exitDay) f = f.times(s.ratio);
    return f;
  }
  /**
   * Claim up to `quantity` units (counted as of `exitDate`) acquired within `window` days of the date,
   * nearest first; returns what could not be claimed. "corporate" claims only split and bonus rows (a
   * zero-cost lot looking for the split that produced it); "paid" only the others.
   */
  claim(date: IsoDate, quantity: Dec, exitDate: IsoDate, window = LOT_MATCH_DAYS, which: "corporate" | "paid" = "paid"): Dec {
    const d = dayNumber(date);
    const x = dayNumber(exitDate);
    let need = quantity;
    // a lot with a cost was paid for: it never stands on split or bonus units, which cost nothing (a missing purchase stays visible)
    for (const a of [...this.rows].filter((a) => Math.abs(a.day - d) <= window && a.left.gt(0) && (which === "corporate" ? a.corporate : !a.corporate)).sort((p, q) => Math.abs(p.day - d) - Math.abs(q.day - d))) {
      if (need.lte(QTY_TOLERANCE)) break;
      const f = this.factor(a.arrived, x);
      const available = a.left.times(f);
      const take = available.lt(need) ? available : need;
      a.left = a.left.minus(take.div(f));
      need = need.minus(take);
    }
    return need;
  }
}

/** An SGB's symbol carries its maturity year ("SGBDEC30I" → 2030); tranches run eight years, so it was issued in 2022 at the earliest. */
export function sgbIssueYearFromSymbol(symbol: string | null | undefined): number | null {
  const m = (symbol ?? "").toUpperCase().match(/^SGB[A-Z]{3}(\d{2})/);
  return m ? 2000 + Number(m[1]) - 8 : null;
}

/** How long after the money is blocked for an SGB or G-sec order its units are allotted, at most. */
const ORDER_ALLOTMENT_DAYS = 45;

interface StoredOrder {
  date: IsoDate;
  code: string;
  kind: "gsec" | "sgb" | "tbill";
  amount: Dec;
  used: boolean;
}

/**
 * The G-sec and SGB orders the account's funds statements showed (kept with their imports), oldest first: each order's lines
 * netted by code (a difference returned in the next year's file lowers the cost), dated by its purchase line.
 */
export function brokerOrders(batches: readonly { accountId: string | null; params: Record<string, unknown> }[], accountId: string): StoredOrder[] {
  const lines = new Map<string, { date: IsoDate; code: string; kind: "gsec" | "sgb"; amount: Dec }>();
  for (const b of batches) {
    if (b.accountId !== accountId || !Array.isArray(b.params.orders)) continue;
    for (const o of b.params.orders as Record<string, unknown>[]) {
      if (typeof o.date !== "string" || typeof o.code !== "string" || typeof o.amount !== "string" || o.credit === true || (o.kind !== "gsec" && o.kind !== "sgb")) continue;
      // the same line in two imports of the same file is one line
      lines.set(`${o.code}|${o.date}|${o.amount}`, { date: o.date, code: o.code, kind: o.kind, amount: D(o.amount) });
    }
  }
  const byCode = new Map<string, StoredOrder>();
  for (const l of [...lines.values()].sort((a, b) => a.date.localeCompare(b.date))) {
    const o = byCode.get(l.code);
    if (!o) byCode.set(l.code, { ...l, used: false });
    else {
      o.amount = o.amount.plus(l.amount);
      if (l.amount.gt(0)) o.date = l.date;
    }
  }
  return [...byCode.values()].filter((o) => o.amount.gt(0)).sort((a, b) => a.date.localeCompare(b.date));
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/**
 * Whether an order is for this security. A G-sec order's code starts with the coupon and the year it matures ("725GS29N22" is
 * 725GS2029). An SGB order's code names only the issue ("SGB222303"); the exchange symbol names the month it matures, eight years
 * after it was issued ("SGBDEC30I", issued December 2022): the order's month, or the month after (an issue settled early the next).
 */
export function orderIsFor(o: Pick<StoredOrder, "code" | "kind" | "date">, inst: Pick<Instrument, "symbol" | "kind">): boolean {
  const symbol = (inst.symbol ?? "").toUpperCase();
  if (o.kind === "gsec") {
    const m = o.code.toUpperCase().match(/^(\d{3,4})GS(\d{2})/);
    return m !== null && symbol === `${m[1]}GS20${m[2]}`;
  }
  const s = symbol.match(/^SGB([A-Z]{3})(\d{2})/);
  if (!s) return false;
  const [y, mo] = o.date.split("-").map(Number) as [number, number];
  for (const k of [0, 1]) {
    const month = ((mo - 1 + k) % 12) + 1;
    const year = y + (mo - 1 + k >= 12 ? 1 : 0);
    if (MONTHS[month - 1] === s[1] && (year + 8) % 100 === Number(s[2])) return true;
  }
  return false;
}

/** The annual coupon a bond's symbol carries: "1200SFL28" → 12.00, "725GS2029" → 7.25; an SGB pays 2.5. */
export function couponFromSymbol(symbol: string | null | undefined): Dec | null {
  const s = (symbol ?? "").toUpperCase();
  if (/^SGB/.test(s)) return D("2.5");
  const m = s.match(/^(\d{3,4})(?=[A-Z])/);
  if (!m) return null;
  const digits = m[1]!;
  return digits.length === 4 ? D(digits.slice(0, 2) + "." + digits.slice(2)) : D(digits.slice(0, 1) + "." + digits.slice(1));
}

function paymentsPerYear(dates: readonly IsoDate[], fallback: number): number {
  const sorted = [...new Set(dates)].sort();
  if (sorted.length < 2) return fallback;
  const gaps = sorted.slice(1).map((d, i) => (Date.parse(`${d}T00:00:00Z`) - Date.parse(`${sorted[i]!}T00:00:00Z`)) / 86_400_000).sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)]!;
  if (median <= 45) return 12;
  if (median <= 120) return 4;
  if (median <= 240) return 2;
  return 1;
}

/**
 * What one unit cost, read from the evidence: for a bond or SGB the face value (issue price) that
 * the interest per unit implies at the symbol's coupon and the payments' spacing; for anything
 * listed, its price on the date; else zero (and the row says so). `basis` is kept with the row (its narration and `raw`), so it
 * stays as written; `shown` says the same in the catalog's words, for the line the import's report shows.
 */
export async function unitCostFromEvidence(inst: Instrument, incomeForInstrument: readonly ReportedIncomeRow[], date: IsoDate, priceOn: (instrumentId: string, date: IsoDate) => Dec | null | Promise<Dec | null>): Promise<{ cost: Dec; basis: string; shown: string }> {
  const isin = (inst.isin ?? "").toUpperCase();
  const bondLike = inst.kind === "bond" || inst.kind === "sgb" || isin.startsWith("IN00") || /^INE.{4}0[78]/.test(isin);
  const coupon = couponFromSymbol(inst.symbol);
  const interest = incomeForInstrument.filter((r) => r.kind === "INTEREST" && r.perUnit !== null && r.perUnit.gt(0));
  if (bondLike && coupon && interest.length > 0) {
    const ppy = paymentsPerYear(interest.map((r) => r.date), isin.startsWith("IN00") ? 2 : 12);
    const perUnit = interest.reduce((a, r) => a.plus(r.perUnit!), ZERO).div(interest.length);
    const raw = perUnit.times(ppy).div(coupon.div(100));
    if (inst.kind === "sgb" || /^SGB/i.test(inst.symbol ?? "")) return { cost: raw.toDecimalPlaces(0), basis: `issue price implied by ${perUnit.toFixed(3)} interest per unit at 2.5%`, shown: t("core.reconstruct.basis.issuePrice", { perUnit: moneyFixed(perUnit, inst.currency, 3) }) };
    const nice = NICE_FACES.find((n) => raw.minus(n).abs().div(n).lte("0.15"));
    return {
      cost: nice ?? raw.toDecimalPlaces(2),
      basis: `face value implied by ${perUnit.toFixed(2)} interest per unit at ${coupon.toFixed(2)}% (${ppy} payments a year)`,
      shown: t("core.reconstruct.basis.faceValue", { perUnit: money(perUnit, inst.currency), coupon: exactPercent(coupon), payments: ppy }),
    };
  }
  const price = await priceOn(inst.id, date);
  if (price) return { cost: price, basis: `market price on ${date}`, shown: t("core.reconstruct.basis.marketPrice", { date }) };
  return { cost: ZERO, basis: "no cost evidence; booked at zero, edit if known", shown: t("core.reconstruct.basis.none") };
}

/** Accounts whose ledger holds an instrument the feed reported a split for (or, `alsoInstruments`, one whose split it withdrew): the ones a split can change. */
export async function accountsAffectedBySplits(db: Db, alsoInstruments: readonly string[] = []): Promise<string[]> {
  const split = new Set([...(await repo.allCorporateActions(db)).map((c) => c.instrumentId), ...alsoInstruments]);
  if (split.size === 0) return [];
  const accounts = new Set<string>();
  for (const t of await repo.allTransactions(db)) if (t.instrumentId && split.has(t.instrumentId)) accounts.add(t.accountId);
  return [...accounts];
}

/**
 * After the ledger of an account changed by hand (a row created, edited or deleted on the Transactions page): its
 * reconstruction stands on that ledger, so it is rebuilt when it exists or a stored split can touch the account. A change to
 * a reconstructed row itself is not followed (rebuilding would bring a deleted one straight back; an edit is kept anyway).
 */
const UNITS_IN = new Set<string>(["BUY", "DEPOSIT", "BONUS", "REWARD", "GRANT", "VEST", "EXERCISE", "OPENING_BALANCE"]);
const UNITS_OUT = new Set<string>(["SELL", "WITHDRAWAL", "MATURITY", "EXPIRE"]);

/** A bond's part-redemption: its own MATURITY row, or a platform's sharing the demat, counted here as a withdrawal. */
function partialRedemption(t: Transaction): boolean {
  const raw = t.raw as Record<string, unknown> | null;
  return (t.type === "MATURITY" || raw?.sharedType === "MATURITY") && raw?.redemption === "partial";
}

/** After the ledger of an account that shares a demat changed: the brokers' reconstructions that count it are rebuilt. */
export async function reconstructSharingBrokers(db: Db, accountId: string, asOf: IsoDate = today()): Promise<ReconstructionResult[]> {
  const accounts = await repo.listAccounts(db);
  const account = accounts.find((a) => a.id === accountId);
  if (!account) return [];
  const out: ReconstructionResult[] = [];
  for (const broker of brokersSharingDemat(accounts, account)) out.push(await reconstructHoldings(db, broker.id, asOf));
  return out;
}

export async function reconstructAfterLedgerChange(db: Db, accountId: string, asOf: IsoDate = today()): Promise<ReconstructionResult | null> {
  await reconstructSharingBrokers(db, accountId, asOf);
  const hasBatch = (await repo.listImportBatches(db)).some((b) => b.source === RECONSTRUCTION_SOURCE && b.accountId === accountId);
  if (!hasBatch && !(await accountsAffectedBySplits(db)).includes(accountId)) return null;
  return reconstructHoldings(db, accountId, asOf);
}

/**
 * Accounts whose reconstruction can read prices (a listed share's cost on a date, a demerger's arrival): those with a
 * reconstruction, or with the broker's sold lots or income lines it is built from. Rebuilt after a refresh stores prices, so the
 * ledger does not depend on whether the prices landed before or after an import's own rebuild.
 */
export async function accountsReconstructedFromPrices(db: Db): Promise<string[]> {
  const out = new Set<string>();
  for (const b of await repo.listImportBatches(db)) if (b.source === RECONSTRUCTION_SOURCE && b.accountId) out.add(b.accountId);
  for (const l of await repo.listReportedLots(db)) out.add(l.accountId);
  for (const r of await repo.listReportedIncome(db)) out.add(r.accountId);
  return [...out].sort();
}

/** After a market refresh stored new splits (or withdrew some: their instrument ids in `withdrawnFrom`): rebuild every account they can touch. */
export async function reconstructAfterSplits(db: Db, asOf: IsoDate = today(), withdrawnFrom: readonly string[] = []): Promise<ReconstructionResult[]> {
  const out: ReconstructionResult[] = [];
  for (const accountId of await accountsAffectedBySplits(db, withdrawnFrom)) out.push(await reconstructHoldings(db, accountId, asOf));
  return out;
}

const rebuilding = new WeakMap<Db, Map<string, Promise<unknown>>>();

/**
 * Rebuild the account's reconstruction batch from its reported lots, income and the feed's splits. Idempotent: the previous batch goes
 * first. Two rebuilds of one account run one after the other, however they were started: interleaved, they would write the batch
 * twice.
 */
export async function reconstructHoldings(db: Db, accountId: string, asOf: IsoDate = today()): Promise<ReconstructionResult> {
  const queues = rebuilding.get(db) ?? new Map<string, Promise<unknown>>();
  rebuilding.set(db, queues);
  const run = (queues.get(accountId) ?? Promise.resolve()).catch(() => undefined).then(() => rebuild(db, accountId, asOf));
  queues.set(accountId, run);
  try {
    return await run;
  } finally {
    if (queues.get(accountId) === run) queues.delete(accountId);
  }
}

async function rebuild(db: Db, accountId: string, asOf: IsoDate): Promise<ReconstructionResult> {
  const account = await repo.getAccount(db, accountId);
  if (!account) throw new Error(t("core.errors.notFound.account"));
  // what the user did to the previous run's rows is kept: same evidence gives the same hash, and an edited amount, type, quantity or note wins
  const previous = new Map<string, Pick<Transaction, "type" | "amount" | "quantity" | "price" | "notes">>();
  const earlier = (await repo.listImportBatches(db)).filter((b) => b.source === RECONSTRUCTION_SOURCE && b.accountId === accountId);
  for (const b of earlier) for (const t of (await repo.listTransactions(db, { importBatchId: b.id }, { limit: 100_000, offset: 0 })).rows) if (t.sourceRowHash) previous.set(t.sourceRowHash, t);
  // a run cut off after the earlier rows went kept them here
  const cut = (await unfinishedImports(db)).rebuilding.find((r) => r.accountId === accountId);
  for (const k of cut?.previous ?? []) previous.set(k.hash, { type: k.type, amount: D(k.amount), quantity: k.quantity === null ? null : D(k.quantity), price: k.price === null ? null : D(k.price), notes: k.notes });
  // marked until the new rows are in: cut off in between, the next open works them out again (importers/finishImports.ts)
  const marked = earlier.length > 0 || cut !== undefined;
  if (marked) await markRebuilding(db, accountId, [...previous].map(([hash, r]) => ({ hash, type: r.type, amount: r.amount.toFixed(), quantity: r.quantity?.toFixed() ?? null, price: r.price?.toFixed() ?? null, notes: r.notes })));
  for (const b of earlier) await deleteImport(db, b.id);

  const [lots, incomeAll, instruments, storedActions] = await Promise.all([repo.listReportedLots(db, { accountId }), repo.listReportedIncome(db, { accountId }), repo.listInstruments(db), repo.allCorporateActions(db)]);
  const instById = new Map(instruments.map((i) => [i.id, i]));
  const priceCache = new Map<string, Promise<{ date: IsoDate; price: Dec }[]>>();
  const priceOn = async (instrumentId: string, date: IsoDate): Promise<Dec | null> => {
    let p = priceCache.get(instrumentId);
    if (!p) priceCache.set(instrumentId, (p = repo.pricesFor(db, instrumentId).then((rows) => rows.map((r) => ({ date: r.date, price: r.price })))));
    let best: { date: IsoDate; price: Dec } | null = null;
    for (const x of await p) if (x.date <= date && (!best || x.date > best.date)) best = x;
    return best?.price ?? null;
  };
  // what accounts sharing this demat hold (a platform's bonds delivered here) counts as held here, in kind, for every rule
  const shared: Transaction[] = [];
  const reconstructionBatches = new Set((await repo.listImportBatches(db)).filter((b) => b.source === RECONSTRUCTION_SOURCE).map((b) => b.id));
  for (const other of sharingDemat(await repo.listAccounts(db), account)) {
    for (const t of (await repo.listTransactions(db, { accountId: other.id }, { limit: 1_000_000, offset: 0 })).rows) {
      if (!t.instrumentId || !t.quantity || t.quantity.isZero()) continue;
      // another broker's own reconstruction is its inference, not a holding: counting it would make the result depend on which rebuilt first
      if (t.importBatchId !== null && reconstructionBatches.has(t.importBatchId)) continue;
      const type = UNITS_IN.has(t.type) ? "DEPOSIT" : UNITS_OUT.has(t.type) ? "WITHDRAWAL" : null;
      if (type) shared.push({ ...t, id: `shared-${t.id}`, accountId, type, quantity: t.quantity.abs(), raw: { sharedDemat: other.id, sharedType: t.type, ...(partialRedemption(t) ? { redemption: "partial" } : {}) } });
    }
  }
  const ledger = [...(await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0 })).rows, ...shared];
  // the broker's own year-end cash balances (the Tax P&L's ledger checkpoints) say in which year money left for an unlisted purchase
  const balanceCheckpoints = (await repo.allCheckpoints(db)).filter((c) => c.accountId === accountId && c.kind === "balance" && c.value !== null).sort((a, b) => a.date.localeCompare(b.date));
  // securities bought outside the exchange whose money the broker's funds statement shows leaving: the day and the cost
  const orders = brokerOrders(await repo.listImportBatches(db), accountId);
  const symbolOf = (id: string) => instById.get(id)?.symbol;
  // the bank legs the account's mirrors stand for: the fund rails' money is not in the trading ledger
  const railLegNarration = new Map<string, string | null>();
  for (const t of ledger) {
    const m = (t.raw as Record<string, unknown> | null)?.mirrorOf;
    if (typeof m === "string" && !railLegNarration.has(m)) railLegNarration.set(m, (await repo.getTransaction(db, m))?.narration ?? null);
  }
  // a demerger's child is never bought here and every one of its lots is dated by a purchase of the parent
  const buyDatesOfOthers = new Map<string, Set<IsoDate>>();
  for (const t of ledger) if (t.type === "BUY" && t.instrumentId) buyDatesOfOthers.set(t.instrumentId, (buyDatesOfOthers.get(t.instrumentId) ?? new Set()).add(t.tradeDate));
  const everBought = (instrumentId: string) => buyDatesOfOthers.has(instrumentId);
  const someOtherBoughtOn = (instrumentId: string, date: IsoDate) => [...buyDatesOfOthers].some(([id, dates]) => id !== instrumentId && dates.has(date));
  const rows: CanonicalRow[] = [];
  const lines: string[] = [];
  const idFor = new Map<string, string>();
  const push = (inst: Instrument, row: Omit<CanonicalRow, "rowIndex" | "fees" | "taxes" | "currency" | "instrumentRef">): number => {
    const ref = { symbol: inst.symbol ?? inst.name, ...(inst.isin ? { isin: inst.isin } : {}) };
    idFor.set(`${ref.isin ?? ""}|${ref.symbol}`, inst.id);
    rows.push({ ...row, instrumentRef: ref, fees: ZERO, taxes: ZERO, currency: account.currency, rowIndex: rows.length });
    return rows.length - 1;
  };
  const soFar = (): Transaction[] => [...ledger, ...rows.map((r, i) => ({ id: `recon-${i}`, accountId, instrumentId: idFor.get(`${r.instrumentRef?.isin ?? ""}|${r.instrumentRef?.symbol ?? ""}`) ?? null, type: r.type, tradeDate: r.tradeDate, tradeAt: null, quantity: r.quantity ?? null, price: r.price ?? null, amount: r.amount, fees: ZERO, taxes: ZERO, currency: r.currency, fxRateToInr: null, narration: r.narration ?? null, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: r.raw, createdAt: "" }) as Transaction)];
  const heldOn = (instrumentId: string, date: IsoDate): Dec => buildPositionBook(soFar(), date).positions().find((p) => p.accountId === accountId && p.instrumentId === instrumentId)?.quantity ?? ZERO;
  let fromLots = 0;
  let fromIncome = 0;
  let fromSplits = 0;

  // -- splits a broker's sold lots prove and no feed reported --------------------------------------------------
  // a lot of Q units entered on a day the ledger bought q < Q units for the same money is those units after a k:1 split
  // (k = Q / q, the unit cost falls by the same k) somewhere between the entry and the exit
  const inferredNew: { instrumentId: string; date: IsoDate; ratio: string }[] = [];
  {
    const byEntry = new Map<string, { instrumentId: string; entryDate: IsoDate; quantity: Dec; buyValue: Dec; firstExit: IsoDate }>();
    for (const l of lots) {
      if (!l.instrumentId || l.buyValue.isZero()) continue;
      const key = `${l.instrumentId}|${l.entryDate}`;
      const g = byEntry.get(key) ?? { instrumentId: l.instrumentId, entryDate: l.entryDate, quantity: ZERO, buyValue: ZERO, firstExit: l.exitDate };
      g.quantity = g.quantity.plus(l.quantity);
      g.buyValue = g.buyValue.plus(l.buyValue);
      if (l.exitDate < g.firstExit) g.firstExit = l.exitDate;
      byEntry.set(key, g);
    }
    for (const g of byEntry.values()) {
      const d = dayNumber(g.entryDate);
      const bought = ledger.filter((t) => t.instrumentId === g.instrumentId && (t.type === "BUY" || t.type === "OPENING_BALANCE") && t.quantity?.gt(0) && Math.abs(dayNumber(t.tradeDate) - d) <= LOT_MATCH_DAYS);
      const q = bought.reduce((s, t) => s.plus(t.quantity!), ZERO);
      const cost = bought.reduce((s, t) => s.plus(t.amount), ZERO);
      if (q.lte(0)) continue;
      // the day's buys at one price (two buys far apart in price would make any ratio a coincidence)
      const unitPrices = bought.map((t) => t.amount.div(t.quantity!));
      const lo = unitPrices.reduce((m, x) => (x.lt(m) ? x : m), unitPrices[0]!);
      const hi = unitPrices.reduce((m, x) => (x.gt(m) ? x : m), unitPrices[0]!);
      if (hi.div(lo).gt("1.1")) continue;
      // the unit cost fell by a clean ratio, and the lot holds no more than the bought units became (part may still be held)
      const k = cost.div(q).div(g.buyValue.div(g.quantity));
      if (k.lt("1.2") || g.quantity.gt(q.times(k).times("1.02"))) continue;
      let ratio: string | null = null;
      for (const m of [1, 2, 3, 4]) {
        const n = k.times(m).toDecimalPlaces(0);
        if (n.gt(m) && n.div(m).minus(k).abs().lte(k.times("0.02"))) {
          ratio = `${n.toFixed()}:${m}`;
          break;
        }
      }
      if (!ratio) continue;
      const known = storedActions.some((c) => c.instrumentId === g.instrumentId && c.date > g.entryDate && c.date <= g.firstExit);
      if (known) continue;
      // when: if the feed's price at the entry is already in post-split units (it adjusted for a split it does not list), the
      // units count as split from the next day, so units and prices agree; else the first day the price falls by the ratio
      const rk = parseSplitRatio(ratio)!;
      let date = addDays(g.entryDate, 1);
      const pEntry = await priceOn(g.instrumentId, g.entryDate);
      const unitAfter = g.buyValue.div(g.quantity);
      const unitBefore = cost.div(q);
      if (pEntry && pEntry.minus(unitBefore).abs().lt(pEntry.minus(unitAfter).abs())) {
        let p = priceCache.get(g.instrumentId);
        if (!p) priceCache.set(g.instrumentId, (p = repo.pricesFor(db, g.instrumentId).then((rows) => rows.map((r) => ({ date: r.date, price: r.price })))));
        const series = (await p).filter((x) => x.date > g.entryDate && x.date <= g.firstExit).sort((a, b) => a.date.localeCompare(b.date));
        let prev = pEntry;
        date = g.firstExit;
        for (const x of series) {
          if (prev.div(x.price).gte(rk.times("0.8"))) {
            date = x.date;
            break;
          }
          prev = x.price;
        }
      }
      inferredNew.push({ instrumentId: g.instrumentId, date, ratio });
    }
    for (const s of inferredNew) await repo.upsertCorporateActions(db, s.instrumentId, INFERRED_SPLIT_SOURCE, [{ date: s.date, ratio: s.ratio }]);
  }
  // a split the feed now lists with the same ratio within a year is the one inferred from the lots: the feed's date wins
  let retired = 0;
  for (const c of await repo.allCorporateActions(db)) {
    if (c.source !== INFERRED_SPLIT_SOURCE) continue;
    const listed = (await repo.corporateActionsFor(db, c.instrumentId)).some((f) => f.source !== INFERRED_SPLIT_SOURCE && f.ratio === c.ratio && Math.abs(dayNumber(f.date) - dayNumber(c.date)) <= 366);
    if (listed) {
      await repo.deleteCorporateAction(db, c.id);
      retired++;
    }
  }
  const corporateActions = inferredNew.length > 0 || retired > 0 ? await repo.allCorporateActions(db) : storedActions;

  // -- 0. the feed's splits, in date order; each is applied once the walk reaches its date ----------------------------
  interface Split {
    inst: Instrument;
    date: IsoDate;
    day: number;
    ratio: Dec;
    shown: string;
    source: string;
    /** This run's SPLIT row for it, once booked. */
    rowIndex: number | null;
  }
  const splits: Split[] = [];
  for (const ca of corporateActions) {
    const inst = instById.get(ca.instrumentId);
    const ratio = parseSplitRatio(ca.ratio);
    if (!inst || !ratio || ca.date > asOf) continue;
    splits.push({ inst, date: ca.date, day: dayNumber(ca.date), ratio, shown: ca.ratio, source: ca.source, rowIndex: null });
  }
  splits.sort((a, b) => a.day - b.day);
  // a bonus the report lists as its own zero-cost lot leaves the original lots in their own units (a 1:1 bonus on 50
  // units: the old lots keep their 50, the bonus is a second lot of 50); only a split with no such lot has the report multiply the lots it spans
  const bonusLotOf = (s: Split) => lots.filter((l) => l.instrumentId === s.inst.id && l.buyValue.isZero() && Math.abs(dayNumber(l.entryDate) - s.day) <= BONUS_CREDIT_DAYS).sort((a, b) => a.entryDate.localeCompare(b.entryDate))[0];
  const bonusStyle = (s: Split): boolean => bonusLotOf(s) !== undefined;
  const splitsOf = (instrumentId: string): SplitRatio[] => splits.filter((s) => s.inst.id === instrumentId && !bonusStyle(s)).map((s) => ({ day: s.day, ratio: s.ratio }));
  const acquisitions = new Map<string, Acquisitions>();
  const acquisitionsOf = (inst: Instrument): Acquisitions => {
    let a = acquisitions.get(inst.id);
    if (!a) acquisitions.set(inst.id, (a = new Acquisitions(soFar(), inst.id, splitsOf(inst.id))));
    return a;
  };
  /** Book the SPLIT row for one split from what the ledger held the day before it; on a later pass, correct it. */
  const applySplit = (s: Split): void => {
    // what the ledger already lists for it: a bonus or split row (a CAS import, a row entered by hand) from three days before to
    // three weeks after (a CAS dates it by the record date, a bonus is credited after its ex-date); this run's own rows stand on
    // other evidence and never reduce it. One dated before the feed's date is not part of what the split multiplies.
    let booked = ZERO;
    let bookedBefore = ZERO;
    for (const t of ledger) {
      if (t.instrumentId !== s.inst.id || !CORPORATE_ROWS.has(t.type) || !t.quantity) continue;
      const dd = dayNumber(t.tradeDate) - s.day;
      if (dd < -LOT_MATCH_DAYS || dd > BONUS_CREDIT_DAYS) continue;
      booked = booked.plus(t.quantity);
      if (dd < 0) bookedBefore = bookedBefore.plus(t.quantity);
    }
    // this split's own row, on a re-read, is not part of what it multiplies (a bonus is dated by its allotment, before the ex-date)
    const eve = addDays(s.date, -1);
    const own = s.rowIndex !== null && rows[s.rowIndex]!.tradeDate <= eve ? rows[s.rowIndex]!.quantity ?? ZERO : ZERO;
    const before = heldOn(s.inst.id, eve).minus(bookedBefore).minus(own);
    const exact = before.times(s.ratio);
    const after = unitsAfterSplit(before, s.ratio, s.inst);
    const expected = before.lte(QTY_TOLERANCE) ? ZERO : after.minus(before);
    const delta = expected.minus(booked);
    const name = s.inst.symbol ?? s.inst.name;
    const fraction = exact.eq(after) ? "" : `; the fractional ${exact.minus(after).toFixed()} unit is paid in cash, not held`;
    const became = `${before.toFixed()} units held became ${after.toFixed()}${fraction}`;
    // the same, for the line the import's report shows (the narration above is kept with the row, as written)
    const becameShown = exact.eq(after)
      ? t("core.reconstruct.became", { before: unitsText(before), after: quantity(after) })
      : t("core.reconstruct.becameWithFraction", { before: unitsText(before), after: quantity(after), fraction: quantity(exact.minus(after)) });
    // a bonus (the report lists the new units as their own zero-cost lot) is a new lot dated by its allotment, as the Tax P&L
    // dates it; a split (a sub-division) is the same shares cut finer and keeps each lot's cost and date (the engine rescales)
    const bonusLot = bonusLotOf(s);
    const type = bonusLot ? "BONUS" : "SPLIT";
    const rowDate = bonusLot ? bonusLot.entryDate : s.date;
    const seenBy = s.source === INFERRED_SPLIT_SOURCE ? "the broker's sold lots: more units for the same money than the tradebook bought; no price feed lists it" : "price feed";
    const what = bonusLot ? `bonus ${s.shown} (ex-date ${s.date}; the price feed reports it as a split, Zerodha's Tax P&L lists the new units as a lot of their own at no cost, allotted ${bonusLot.entryDate})` : `split ${s.shown} on ${s.date} (${seenBy}; booked as a sub-division: each lot keeps its cost and purchase date. If it was a bonus issue, change the type to Bonus: bonus shares cost nothing and are acquired on allotment)`;
    const narration = `Reconstructed: ${name} ${what}: ${became}`;
    if (s.rowIndex === null) {
      if (delta.abs().lte(QTY_TOLERANCE)) return;
      const already = booked.isZero() ? "" : `; ${booked.toFixed()} of the new units were already booked`;
      s.rowIndex = push(s.inst, { tradeDate: rowDate, type, amount: ZERO, quantity: delta, narration: `${narration}${already}`, raw: { reconstructed: "split", ratio: s.shown, evidenceDate: s.date, action: bonusLot ? "bonus" : "split" } });
      acquisitions.get(s.inst.id)?.add(rowDate, delta, true);
      const values = { name, ratio: s.shown, date: s.date };
      const fromLots = s.source === INFERRED_SPLIT_SOURCE;
      const head = bonusLot
        ? fromLots
          ? t("core.reconstruct.bonusFromSoldLots", { ...values })
          : t("core.reconstruct.bonusFromPriceSource", { ...values })
        : fromLots
          ? t("core.reconstruct.splitFromSoldLots", { ...values })
          : t("core.reconstruct.splitFromPriceSource", { ...values });
      lines.push([head, becameShown, ...(booked.isZero() ? [] : [t("core.reconstruct.alreadyBooked", { units: quantity(booked) })])].join(" "));
      fromSplits++;
    } else if (!rows[s.rowIndex]!.quantity!.eq(delta)) {
      // units dated before the split arrived after it was first applied (a purchase placed at a year-end): the row follows
      rows[s.rowIndex]!.quantity = delta;
      rows[s.rowIndex]!.narration = narration;
      lines.push(`${t("core.reconstruct.splitReadAgain", { name, ratio: s.shown, date: s.date })} ${becameShown}`);
    }
  };
  let nextSplit = 0;
  const applySplitsUpTo = (date: IsoDate): void => {
    const d = dayNumber(date);
    while (nextSplit < splits.length && splits[nextSplit]!.day <= d) applySplit(splits[nextSplit++]!);
  };

  // -- 1 and 2 walked together in date order -------------------------------------------------------------------------
  interface LotGroup {
    inst: Instrument;
    entryDate: IsoDate;
    /** Units one entry-date unit had become by the exit: the lot is reported in post-split units. */
    factor: Dec;
    quantity: Dec;
    buyValue: Dec;
    exits: Set<IsoDate>;
    section: string;
  }
  const groups = new Map<string, LotGroup>();
  for (const l of lots) {
    if (!l.instrumentId) continue;
    const inst = instById.get(l.instrumentId);
    if (!inst) continue;
    const factor = acquisitionsOf(inst).factor(dayNumber(l.entryDate), dayNumber(l.exitDate));
    const key = `${l.instrumentId}|${l.entryDate}|${factor.toFixed()}`;
    const g = groups.get(key) ?? { inst, entryDate: l.entryDate, factor, quantity: ZERO, buyValue: ZERO, exits: new Set<IsoDate>(), section: l.section };
    g.quantity = g.quantity.plus(l.quantity);
    g.buyValue = g.buyValue.plus(l.buyValue);
    g.exits.add(l.exitDate);
    groups.set(key, g);
  }
  type Event = { date: IsoDate; order: number } & ({ kind: "lot"; g: LotGroup } | { kind: "income"; inst: Instrument; r: ReportedIncomeRow; items: ReportedIncomeRow[] });
  const events: Event[] = [];
  for (const g of groups.values()) {
    let date = g.entryDate;
    // a zero-cost lot dated within three weeks before a split of its instrument is that split's bonus, dated by its credit: handled once the split is applied
    if (g.buyValue.isZero()) {
      const entryDay = dayNumber(g.entryDate);
      const s = splits.find((x) => x.inst.id === g.inst.id && x.day > entryDay && x.day <= entryDay + BONUS_CREDIT_DAYS);
      if (s) {
        date = s.date;
        // its units are the split's own: counted from the split, not multiplied by it
        g.factor = acquisitionsOf(g.inst).factor(s.day, dayNumber([...g.exits].sort()[0]!));
      }
    }
    events.push({ date, order: 0, kind: "lot", g });
  }
  const incomeByInst = new Map<string, ReportedIncomeRow[]>();
  for (const r of incomeAll) if (r.instrumentId && r.quantity && r.quantity.gt(0) && r.date <= asOf) incomeByInst.set(r.instrumentId, [...(incomeByInst.get(r.instrumentId) ?? []), r]);
  for (const [instrumentId, items] of incomeByInst) {
    const inst = instById.get(instrumentId);
    if (!inst) continue;
    // the holder at the start of the ex- or record date is paid: a sale during that day does not undo it
    for (const r of items) events.push({ date: addDays(r.date, -1), order: 1, kind: "income", inst, r, items });
  }
  events.sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order || (a.kind === "income" && b.kind === "income" ? a.r.date.localeCompare(b.r.date) : 0));

  type Purchase = { inst: Instrument; line: ReportedIncomeRow; eve: IsoDate; shortfall: Dec; cost: Dec; basis: string; shown: string; amount: Dec; listed: boolean };
  /** A reported payment's kind as a report line's sentence names it. */
  const incomeWord = (r: ReportedIncomeRow): string => (r.kind === "INTEREST" ? t("core.reconstruct.income.interest") : t("core.reconstruct.income.dividend"));
  // demerged companies met on the way: when their units arrived, and from which parent purchase
  const demergers: { child: Instrument; entryDate: IsoDate; arrival: IsoDate; cost: Dec }[] = [];
  const firstExitOf = (inst: Instrument): IsoDate => lots.filter((l) => l.instrumentId === inst.id).reduce((m, l) => (l.exitDate < m ? l.exitDate : m), "9999-12-31");
  const arrivalOf = async (inst: Instrument, firstExit: IsoDate): Promise<IsoDate> => {
    let p = priceCache.get(inst.id);
    if (!p) priceCache.set(inst.id, (p = repo.pricesFor(db, inst.id).then((rows) => rows.map((r) => ({ date: r.date, price: r.price })))));
    const first = (await p).reduce<IsoDate | null>((m, x) => (m === null || x.date < m ? x.date : m), null);
    return first !== null && first < firstExit ? first : firstExit;
  };
  const purchases: Purchase[] = [];
  /** Units an instrument will receive from purchases collected so far (placed later, so a later line must count them), dated by their eve. */
  const pending = new Map<string, { day: number; quantity: Dec }[]>();
  /** What those units are by `day`: every split of the instrument between the two dates multiplies them (whole units for a share). */
  const pendingHeld = (inst: Instrument, day: number): Dec => {
    let total = ZERO;
    for (const p of pending.get(inst.id) ?? []) {
      let q = p.quantity;
      for (const s of splits) if (s.inst.id === inst.id && s.day > p.day && s.day <= day) q = unitsAfterSplit(q, s.ratio, inst);
      total = total.plus(q);
    }
    return total;
  };

  for (const ev of events) {
    applySplitsUpTo(ev.date);
    if (ev.kind === "lot") {
      const g = ev.g;
      const acq = acquisitionsOf(g.inst);
      const firstExit = [...g.exits].sort()[0]!;
      // a zero-cost lot is first the bonus a split produced, credited to the demat days after the ex-date the feed reports
      let shortfall = g.buyValue.isZero() ? acq.claim(g.entryDate, g.quantity, firstExit, BONUS_CREDIT_DAYS, "corporate") : g.quantity;
      if (shortfall.gt(QTY_TOLERANCE)) shortfall = acq.claim(g.entryDate, shortfall, firstExit);
      if (shortfall.lte(QTY_TOLERANCE)) continue;
      const exits = [...g.exits].sort().join(", ");
      // the same days as the report's line writes them (`exits` is kept with the row, as written)
      const exitDays = wordList([...g.exits].sort().map(day));
      const name = g.inst.symbol ?? g.inst.name;
      // booked in the units of its entry date: the splits after it multiply the row like any other acquisition
      const units = g.factor.eq(1) ? shortfall : shortfall.div(g.factor);
      const adjusted = g.factor.eq(1) ? "" : ` (${shortfall.toFixed()} in the post-split units the report uses)`;
      // the same as a sentence of its own, for the line the import's report shows
      const adjustedShown = g.factor.eq(1) ? "" : ` ${t("core.reconstruct.inUnitsAfterSplit", { units: quantity(shortfall) })}`;
      if (g.buyValue.isZero()) {
        push(g.inst, { tradeDate: g.entryDate, type: "BONUS", amount: ZERO, quantity: units, narration: `Reconstructed: ${units.toFixed()} ${name} received at no cost on ${g.entryDate}${adjusted} (sold ${exits}; Zerodha Tax P&L, ${g.section})`, raw: { reconstructed: "tradewise_exit", section: g.section, exits } });
        lines.push(`${t("core.reconstruct.receivedFree", { name, units: unitsText(units), date: g.entryDate, sold: exitDays })}${adjustedShown}`);
      } else {
        const cost = g.buyValue.times(shortfall).div(g.quantity).toDecimalPlaces(2);
        const price = cost.div(units).toDecimalPlaces(4);
        const demerger = !everBought(g.inst.id) && [...groups.values()].filter((x) => x.inst.id === g.inst.id).every((x) => someOtherBoughtOn(g.inst.id, x.entryDate));
        if (demerger) {
          // the units arrive when the new company does (its first traded day), each keeping the parent's purchase date for
          // the holding period; the parent's lots give up the same share of their cost (booked after the walk)
          const arrival = await arrivalOf(g.inst, firstExitOf(g.inst));
          demergers.push({ child: g.inst, entryDate: g.entryDate, arrival, cost });
          push(g.inst, { tradeDate: arrival, type: "DEPOSIT", amount: cost, quantity: units, price, narration: `Reconstructed: ${units.toFixed()} ${name} allotted in a demerger, arriving ${arrival}, held from the parent's purchase on ${g.entryDate}${adjusted}, at apportioned cost ${cost.toFixed(2)} per Zerodha Tax P&L exits (sold ${exits}; ${g.section})`, raw: { reconstructed: "tradewise_exit", section: g.section, exits, inKind: "demerger", acquiredDate: g.entryDate } });
          lines.push(`${t("core.reconstruct.demergerAllotted", { name, units: unitsText(units), arrival, date: g.entryDate, cost: money(cost, account.currency), sold: exitDays })}${adjustedShown}`);
        } else {
          // a security bought outside the exchange whose order the funds statement shows: the lot is part of that order. Its
          // money left on the order's day and comes out of the order, whose rest is for the units still held (the income pass)
          // its own order: placed on or before the allotment the lot is entered on, within weeks of it (a re-auction of the same
          // coupon and year, years later, is another order)
          const allottedAfter = (o: StoredOrder) => (Date.parse(`${g.entryDate}T00:00:00Z`) - Date.parse(`${o.date}T00:00:00Z`)) / 86_400_000;
          const order = orders.find((o) => !o.used && orderIsFor(o, g.inst) && o.amount.gte(cost.minus(D(1))) && allottedAfter(o) >= 0 && allottedAfter(o) <= ORDER_ALLOTMENT_DAYS);
          if (order) {
            order.amount = order.amount.minus(cost);
            if (order.amount.lte(D(1))) order.used = true;
            push(g.inst, { tradeDate: order.date, type: "BUY", amount: cost, quantity: units, price, narration: `Reconstructed: ${units.toFixed()} ${name} bought on ${order.date} for ${cost.toFixed(2)} (order ${order.code} in Zerodha's funds statement; allotted ${g.entryDate}${adjusted}; sold ${exits}; ${g.section})`, raw: { reconstructed: "tradewise_exit", section: g.section, exits, order: order.code, acquiredDate: g.entryDate } });
            lines.push(t("core.reconstruct.boughtByOrder", { name, units: unitsText(units), date: order.date, cost: money(cost, account.currency), order: order.code, sold: exitDays }));
          } else {
            push(g.inst, { tradeDate: g.entryDate, type: "BUY", amount: cost, quantity: units, price, narration: `Reconstructed: ${units.toFixed()} ${name} bought ${g.entryDate}${adjusted} for ${cost.toFixed(2)} per Zerodha Tax P&L exits (the tradebook has no such buy; sold ${exits}; ${g.section})`, raw: { reconstructed: "tradewise_exit", section: g.section, exits } });
            lines.push(`${t("core.reconstruct.boughtNoTrade", { name, units: unitsText(units), date: g.entryDate, cost: money(cost, account.currency), sold: exitDays })}${adjustedShown}`);
          }
        }
      }
      fromLots++;
      continue;
    }

    const { inst, r, items } = ev;
    const eve = ev.date;
    // a bond part-redeemed still has its units; only their face is smaller: they count as held for the payment's quantity
    // (a platform sharing the demat counts too: its part-redemption arrives here as a shared withdrawal)
    const partlyRedeemed = ledger.filter((t) => t.instrumentId === inst.id && t.tradeDate < r.date && partialRedemption(t)).reduce((s, t) => s.plus(t.quantity ?? ZERO), ZERO);
    const held = heldOn(inst.id, eve).plus(pendingHeld(inst, dayNumber(eve))).plus(partlyRedeemed);
    const shortfall = r.quantity!.minus(held);
    if (shortfall.lte(QTY_TOLERANCE)) continue;
    const bondLike = inst.kind === "bond" || inst.kind === "sgb" || (inst.isin ?? "").toUpperCase().startsWith("IN00") || /^INE.{4}0[78]/.test((inst.isin ?? "").toUpperCase());
    // a share or ETF is priced day by day: if a year-end balance shows the money leaving, it was bought at that day's price
    const listed = !bondLike && inst.kind !== "mf";
    const { cost, basis, shown } = await unitCostFromEvidence(inst, items, eve, priceOn);
    purchases.push({ inst, line: r, eve, shortfall, cost, basis, shown, amount: cost.times(shortfall).toDecimalPlaces(2), listed });
    pending.set(inst.id, [...(pending.get(inst.id) ?? []), { day: dayNumber(eve), quantity: shortfall }]);
  }
  applySplitsUpTo(asOf);

  // a demerger moves part of the parent's cost to the new company. The parent is the holding bought on every day the
  // new company's lots are dated by; the share is what the broker's own report of the parent's later-sold lots shows: their
  // cost per unit after the demerger against what the ledger paid (95,000 of 1,00,000 paid, so 5% moved)
  for (const child of new Set(demergers.map((d) => d.child))) {
    const mine = demergers.filter((d) => d.child === child);
    const arrival = mine.reduce((m, d) => (d.arrival < m ? d.arrival : m), mine[0]!.arrival);
    const dates = [...new Set(mine.map((d) => d.entryDate))];
    const parents = [...buyDatesOfOthers].filter(([id, ds]) => id !== child.id && dates.every((d) => ds.has(d))).map(([id]) => instById.get(id)!).filter(Boolean);
    let found: { parent: Instrument; fraction: Dec } | null = null;
    for (const parent of parents) {
      const shares: Dec[] = [];
      for (const d of dates) {
        const paid = ledger.filter((t) => t.instrumentId === parent.id && t.type === "BUY" && t.tradeDate === d && t.quantity?.gt(0));
        const paidUnits = paid.reduce((s, t) => s.plus(t.quantity!), ZERO);
        const paidCost = paid.reduce((s, t) => s.plus(t.amount).plus(t.fees).plus(t.taxes), ZERO);
        const later = lots.filter((l) => l.instrumentId === parent.id && l.entryDate === d && l.exitDate >= arrival && l.quantity.gt(0));
        const laterUnits = later.reduce((s, l) => s.plus(l.quantity), ZERO);
        const laterCost = later.reduce((s, l) => s.plus(l.buyValue), ZERO);
        if (paidUnits.isZero() || laterUnits.isZero()) continue;
        shares.push(D(1).minus(laterCost.div(laterUnits).div(paidCost.div(paidUnits))));
      }
      if (shares.length === 0) continue;
      const mean = shares.reduce((s, x) => s.plus(x), ZERO).div(shares.length);
      if (mean.lte(0) || mean.gte(1) || shares.some((x) => x.minus(mean).abs().gt(mean.times("0.05").plus("0.0005")))) continue;
      found = { parent, fraction: mean.toDecimalPlaces(6) };
      break;
    }
    const name = child.symbol ?? child.name;
    if (!found) {
      lines.push(t("core.reconstruct.demergerCostNotTraced", { name }));
      continue;
    }
    const pname = found.parent.symbol ?? found.parent.name;
    // the new company allots to every parent unit held: units of parent lots its sold lots do not cover are still held, and
    // carry the share of cost their parent lot gives up (never into thin air). Units per parent unit from the sold lots.
    const parentLots = buildPositionBook(soFar(), addDays(arrival, -1)).get(`${accountId}|${found.parent.id}`)?.lots ?? [];
    const soldByDate = new Map<IsoDate, Dec>();
    for (const l of lots) if (l.instrumentId === child.id) soldByDate.set(l.entryDate, (soldByDate.get(l.entryDate) ?? ZERO).plus(l.quantity));
    const parentUnitsOnSoldDates = parentLots.filter((l) => soldByDate.has(l.date)).reduce((s, l) => s.plus(l.quantity), ZERO);
    const childSold = [...soldByDate.values()].reduce((s, x) => s.plus(x), ZERO);
    const perParent = parentUnitsOnSoldDates.gt(0) ? childSold.div(parentUnitsOnSoldDates) : null;
    if (perParent && perParent.gt(0)) {
      const byDate = new Map<IsoDate, { units: Dec; cost: Dec }>();
      for (const l of parentLots) {
        const e = byDate.get(l.date) ?? { units: ZERO, cost: ZERO };
        byDate.set(l.date, { units: e.units.plus(l.quantity), cost: e.cost.plus(l.costNative) });
      }
      for (const [d, e] of byDate) {
        const expected = e.units.times(perParent);
        const rest = expected.minus(soldByDate.get(d) ?? ZERO);
        if (rest.lte(QTY_TOLERANCE)) continue;
        const cost = e.cost.times(found.fraction).times(rest.div(expected)).toDecimalPlaces(2);
        push(child, { tradeDate: arrival, type: "DEPOSIT", amount: cost, quantity: rest, price: cost.div(rest).toDecimalPlaces(4), narration: `Reconstructed: ${rest.toFixed()} ${name} allotted in the demerger for ${pname} held from ${d}, still held (no sold lot lists them), at apportioned cost ${cost.toFixed(2)}`, raw: { reconstructed: "demerger_held", inKind: "demerger", acquiredDate: d } });
        lines.push(t("core.reconstruct.demergerStillHeld", { name, units: unitsText(rest), parent: pname, date: d, cost: money(cost, account.currency) }));
      }
    }
    push(found.parent, { tradeDate: arrival, type: "CORP_ACTION", amount: ZERO, quantity: ZERO, narration: `Reconstructed: ${pname} demerged ${name}; ${found.fraction.times(100).toDecimalPlaces(2).toFixed()}% of the cost of every open lot moved to it (Zerodha Tax P&L: ${pname}'s lots sold after the demerger carry the rest)`, raw: { reconstructed: "demerger_cost", costFraction: found.fraction.toFixed(6), child: name } });
    lines.push(t("core.reconstruct.demergerCostMoved", { parent: pname, percent: exactPercent(found.fraction.times(100)), name, date: arrival }));
  }

  // then the purchases, largest first, each dated at the earliest year-end by which the ledger's cash runs ahead of the broker's by
  // at least its cost (the money left in that year); one no year-end gap can fund was paid elsewhere and arrives in kind
  for (const p of purchases.sort((x, y) => y.amount.comparedTo(x.amount))) {
    const name = p.inst.symbol ?? p.inst.name;
    const r = p.line;
    const eveDay = dayNumber(p.eve);
    // a zero-cost lot this run already booked for the same days (a bonus lot sold) is the same units
    let shortfall = p.shortfall;
    for (const row of rows) if (row.type === "BONUS" && row.quantity && idFor.get(`${row.instrumentRef?.isin ?? ""}|${row.instrumentRef?.symbol ?? ""}`) === p.inst.id && Math.abs(dayNumber(row.tradeDate) - eveDay) <= LOT_MATCH_DAYS) shortfall = shortfall.minus(row.quantity);
    if (shortfall.lte(QTY_TOLERANCE)) continue;
    // the broker's funds statement shows the order this purchase was: its day and what it cost
    // every order for it (two auctions of one G-sec), its units shared out by what each cost
    const mine = orders.filter((o) => !o.used && orderIsFor(o, p.inst));
    if (mine.length > 0) {
      const total = mine.reduce((s, o) => s.plus(o.amount), ZERO);
      let left = shortfall;
      for (const [i, order] of mine.entries()) {
        order.used = true;
        const units = i === mine.length - 1 ? left : shortfall.times(order.amount).div(total).toDecimalPlaces(8);
        left = left.minus(units);
        const price = order.amount.div(units).toDecimalPlaces(6);
        const basis = `Zerodha's funds statement: order ${order.code}, ${order.amount.toFixed(2)} paid`;
        push(p.inst, { tradeDate: order.date, type: "BUY", amount: order.amount, quantity: units, price, narration: `Reconstructed: ${units.toFixed()} ${name} bought on ${order.date} for ${order.amount.toFixed(2)} (${r.kind.toLowerCase()} on ${r.date} paid on ${r.quantity!.toFixed()} units; ${basis})`, raw: { reconstructed: "income_quantity", basis, evidenceDate: r.date, dated: "the order in the broker's funds statement", order: order.code } });
        lines.push(t("core.reconstruct.boughtAsIncomeShows", { name, units: unitsText(units), date: order.date, cost: money(order.amount, account.currency), income: incomeWord(r), paidOn: unitsText(r.quantity!), basis: t("core.reconstruct.basis.order", { order: order.code, amount: money(order.amount, account.currency) }) }));
      }
      fromIncome++;
      continue;
    }
    let when: IsoDate | null = null;
    let cost = p.cost;
    let basis = p.basis;
    let shown = p.shown;
    let amount = cost.times(shortfall).toDecimalPlaces(2);
    // the money left in the year whose balance the ledger runs ahead of by this much MORE than the year before: a gap that
    // was already there (a payout the bank never showed) belongs to its own cause, not to this purchase
    const issueYear = sgbIssueYearFromSymbol(p.inst.symbol);
    const floor = issueYear ? `${issueYear}-01-01` : null;
    let previousGap = ZERO;
    for (const c of balanceCheckpoints) {
      if (c.date >= p.eve) break;
      const gap = ledgerBalance(buildPositionBook(soFar(), c.date), account, account.currency, symbolOf).minus(fundRailFloat(soFar(), c.date, (id) => railLegNarration.get(id), (id) => instById.get(id)?.kind === "mf", (id) => ["mf", "etf"].includes(instById.get(id)?.kind ?? ""))).minus(c.value!);
      const grewBy = gap.minus(previousGap);
      previousGap = gap;
      if (floor && c.date < floor) continue;
      let costHere = cost;
      let basisHere = basis;
      let shownHere = shown;
      if (p.listed) {
        // a listed share costs what it traded at when the money left, not what it trades at on the payment date
        const px = await priceOn(p.inst.id, c.date);
        if (!px) continue;
        costHere = px;
        basisHere = `market price on ${c.date}`;
        shownHere = t("core.reconstruct.basis.marketPrice", { date: c.date });
      }
      const amountHere = costHere.times(shortfall).toDecimalPlaces(2);
      if (grewBy.gte(amountHere.minus(D(1)))) {
        when = c.date;
        cost = costHere;
        basis = basisHere;
        shown = shownHere;
        amount = amountHere;
        break;
      }
    }
    if (when !== null || (balanceCheckpoints.length === 0 && !p.listed)) {
      const date = when ?? p.eve;
      const dated = when ? `the year in which Zerodha's ledger balance fell short of the ledger by this much (to ${when})` : "the day before the first payment";
      push(p.inst, { tradeDate: date, type: "BUY", amount, quantity: shortfall, price: cost, narration: `Reconstructed: ${shortfall.toFixed()} ${name} bought by ${date} for ${amount.toFixed(2)} (${r.kind.toLowerCase()} on ${r.date} paid on ${r.quantity!.toFixed()} units; ${basis}; dated ${dated})`, raw: { reconstructed: "income_quantity", basis, evidenceDate: r.date, dated } });
      const values = { name, units: unitsText(shortfall), date, income: incomeWord(r), paidOn: unitsText(r.quantity!), cost: money(cost, account.currency), basis: shown };
      lines.push(when ? t("core.reconstruct.boughtByYearEnd", { ...values }) : t("core.reconstruct.boughtBeforeFirstPayment", { ...values }));
    } else if (p.listed) {
      // a share or ETF held beyond what was bought, with no year-end balance showing it paid for: a bonus or split neither the
      // tradebook nor the feed lists, or units transferred in; no cost
      push(p.inst, { tradeDate: p.eve, type: "BONUS", amount: ZERO, quantity: shortfall, narration: `Reconstructed: ${shortfall.toFixed()} ${name} received at no cost by ${p.eve} (${r.kind.toLowerCase()} on ${r.date} paid on ${r.quantity!.toFixed()} units: a bonus or split the tradebook does not list, or units transferred in; no year-end balance of this account shows them paid for)`, raw: { reconstructed: "income_quantity", basis: "bonus or split assumed", evidenceDate: r.date } });
      lines.push(t("core.reconstruct.receivedFreeAsIncomeShows", { name, units: unitsText(shortfall), date: p.eve, income: incomeWord(r), paidOn: unitsText(r.quantity!) }));
    } else {
      push(p.inst, { tradeDate: p.eve, type: "DEPOSIT", amount, quantity: shortfall, price: cost, narration: `Reconstructed: ${shortfall.toFixed()} ${name} arrived in kind by ${p.eve} at ${amount.toFixed(2)} (${r.kind.toLowerCase()} on ${r.date} paid on ${r.quantity!.toFixed()} units; ${basis}; no year-end balance of this account shows the money leaving it: bought elsewhere and held here)`, raw: { reconstructed: "income_quantity", basis, evidenceDate: r.date, inKind: "unfunded" } });
      lines.push(t("core.reconstruct.arrivedPaidElsewhere", { name, units: unitsText(shortfall), date: p.eve, cost: money(cost, account.currency), basis: shown }));
    }
    fromIncome++;
  }
  // an order no purchase took (no interest yet shows its units, or its code fits no security held): its money still left the
  // account that day. A withdrawal nobody linked, so Reconcile lists it until its units are known
  for (const o of orders) {
    if (o.used) continue;
    rows.push({ tradeDate: o.date, type: "WITHDRAWAL", amount: o.amount, fees: ZERO, taxes: ZERO, currency: account.currency, narration: `Order ${o.code} in Zerodha's funds statement: ${o.amount.toFixed(2)} paid for a security whose units no statement shows yet`, rowIndex: rows.length, raw: { reconstructed: "order_unplaced", order: o.code } });
    lines.push(t("core.reconstruct.orderUnplaced", { order: o.code, amount: money(o.amount, account.currency), date: o.date }));
  }
    // a purchase placed at a year-end before a split adds units the split had not seen: every split is re-read from the final ledger
  for (const s of splits) applySplit(s);

  if (rows.length === 0) {
    if (marked) await markRebuilt(db, accountId);
    return { batchId: null, created: 0, fromLots, fromIncome, fromSplits, lines };
  }
  const hashes = await hashRows(RECONSTRUCTION_SOURCE, accountId, rows);
  const legacy = await legacyHashRows(RECONSTRUCTION_SOURCE, accountId, rows);
  // an earlier run's row the user changed keeps the change: amount, type, quantity, price and note
  const notes = new Map<string, string>();
  rows.forEach((row, i) => {
    // a row stored before the hash identity changed is found by its old hash, so the user's edit to it is kept
    const old = previous.get(hashes[i]!) ?? legacy[i]!.map((h) => previous.get(h)).find((t) => t !== undefined);
    if (!old) return;
    const changed = !old.amount.eq(row.amount) || old.type !== row.type || (old.quantity && row.quantity && !old.quantity.eq(row.quantity)) || !!old.notes;
    if (!changed) return;
    row.amount = old.amount;
    row.type = old.type;
    if (old.quantity) row.quantity = old.quantity;
    if (old.price) row.price = old.price;
    if (old.notes) notes.set(hashes[i]!, old.notes);
  });
  const r = await commitImport(db, {
    source: RECONSTRUCTION_SOURCE,
    accountId,
    currency: account.currency,
    filename: "Reconstructed from the broker's reports",
    sha256: `${RECONSTRUCTION_SOURCE}:${accountId}:${Date.now()}`,
    storedPath: null,
    params: { reconstruction: true, fromLots, fromIncome, fromSplits },
    fresh: rows.map((row, i) => ({ row, hash: hashes[i]! })),
    checkpoint: null,
    instrumentIdFor: (ref) => idFor.get(`${ref.isin ?? ""}|${ref.symbol ?? ""}`) ?? null,
  });
  if (notes.size > 0) for (const t of (await repo.listTransactions(db, { importBatchId: r.batchId }, { limit: 100_000, offset: 0 })).rows) if (t.sourceRowHash && notes.has(t.sourceRowHash)) await repo.updateTransaction(db, t.id, { notes: notes.get(t.sourceRowHash)! });
  if (marked) await markRebuilt(db, accountId);
  return { batchId: r.batchId, created: r.inserted, fromLots, fromIncome, fromSplits, lines };
}
