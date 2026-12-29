// Transfer matching against the database: suggestions, confirm/unlink, rejections, auto-confirm.
// Pure TS over the drizzle `Db`; no Tauri/DOM.

import { tookMoneyOn } from "@/core/model/closeState";
import { and, eq, inArray, or } from "drizzle-orm";
import { remittanceNarration, remittanceOf, remittanceTargets, type Remittance } from "./remittanceText";
import { t } from "@/strings";
import { money } from "@/strings/format";
import type { Db } from "@/core/db/drizzle";
import { once } from "@/core/db/once";
import { transactions, transferLinks, type Account, type ImportBatch, type Transaction, type TransferLink } from "@/core/db/schema";
import { NOT_STATEMENT_SOURCES } from "@/core/importers/interop/shared";
import { FxIndex } from "@/core/engine/market";
import { addDays, nowIso, type IsoDate } from "@/core/model/dates";
import { ZERO, type Dec } from "@/core/model/decimal";
import { cashEffect, isBalancePlug } from "@/core/credits";
import { LIABILITY_ACCOUNT_TYPES } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { batchesAsOf, coverageAsOf, isCovered, statementCoverage, writtenByApp, type CoveredSpan } from "./coverage";
import { balanceReader, FUND_RAIL_RE, type BalanceReader } from "@/core/reconcile/balance";
import { HAND_STATEMENT_SOURCE, resizeAdjustments, trackedFrom } from "@/core/importers/opening";
import { AUTO_CONFIRM_SCORE, CLEAR_WIN_MARGIN, DEFAULT_FX_TOLERANCE_PCT, DEFAULT_MAX_DAYS, assessLink, bindByReference, isInflowLeg, printedRateFor, isOutflowLeg, penaliseAmbiguity, pickDisjoint, scorePair, type TransferSuggestion, narrationNamesAccount, BILL_CASHBACK_MAX_PCT, isCardBillPaid, paysCardBills, paysCardByNumber } from "./match";
import { HANDOVER_LINK_NOTE, PLACED_BY_YOU_NOTE, isCreatedSide, linkMadeBy, type TransferMemories } from "./state";

export * from "./match";
export * from "./coverage";
export * from "./state";

/** Settings key holding user-rejected pairs as `[fromTxnId, toTxnId][]`. */
export const REJECTED_SETTINGS_KEY = "transfers.rejected";
/** Settings key holding linked pairs the user looked at and kept as `[fromTxnId, toTxnId][]`: never listed as doubtful again. */
export const KEPT_SETTINGS_KEY = "transfers.kept";

export interface SuggestOptions {
  /** Maximum calendar-day gap between the legs, either direction. Default 3. */
  maxDays?: number;
  /** Allowed deviation from the fx_rates-implied amount for cross-currency pairs. Default 1.5. */
  fxTolerancePct?: number;
  /** Only consider pairs where at least one leg is dated on/after this; keeps post-import runs cheap. */
  since?: IsoDate;
  /** Only what there was on this date: rows and balances dated after it, statements that start after it, and links to
   * rows after it are left out. */
  asOf?: IsoDate;
}

/** The rows dated on or before `asOf` and the links between two of them (all of both without a date). */
function cutToAsOf<L extends { outTxnId: string; inTxnId: string }>(txns: Transaction[], links: L[], asOf: IsoDate | undefined): { txns: Transaction[]; links: L[] } {
  if (asOf === undefined) return { txns, links };
  const cut = txns.filter((t) => t.tradeDate <= asOf);
  const ids = new Set(cut.map((t) => t.id));
  return { txns: cut, links: links.filter((l) => ids.has(l.outTxnId) && ids.has(l.inTxnId)) };
}

export interface TransferLinkView {
  link: TransferLink;
  out: Transaction;
  in: Transaction;
}

type RejectedPair = [string, string];

export function pairKey(from: string, to: string): string {
  return `${from}|${to}`;
}

/**
 * A row as the memories beside the links name it (rejected, kept, declined): an imported row by its import hash in its
 * account, which a statement deleted and imported again gives back; a row without one (a created other side, a row entered by
 * hand) by its id.
 */
export function rowIdentity(t: Pick<Transaction, "id" | "accountId" | "sourceRowHash">): string {
  return t.sourceRowHash ? `h:${t.accountId}:${t.sourceRowHash}` : t.id;
}

/** The identity of the row with this id; an entry stored as an id, by an earlier version, is read as its row's identity while the row exists. */
async function identityOfId(db: Db, idOrIdentity: string): Promise<string> {
  if (idOrIdentity.startsWith("h:")) return idOrIdentity;
  const t = await repo.getTransaction(db, idOrIdentity);
  return t ? rowIdentity(t) : idOrIdentity;
}

const identityPair = async (db: Db, [a, b]: [string, string]): Promise<[string, string]> => [await identityOfId(db, a), await identityOfId(db, b)];

async function readPairs(db: Db, key: string): Promise<RejectedPair[]> {
  const raw = await repo.getSetting<unknown>(db, key);
  if (!Array.isArray(raw)) return [];
  const pairs = raw.filter((p): p is RejectedPair => Array.isArray(p) && p.length === 2 && typeof p[0] === "string" && typeof p[1] === "string");
  return Promise.all(pairs.map((p) => identityPair(db, p)));
}

async function changePairs(db: Db, key: string, entry: [string, string], add: boolean): Promise<void> {
  const current = await readPairs(db, key);
  const [a, b] = await identityPair(db, entry);
  const has = current.some(([f, t]) => f === a && t === b);
  if (has === add) return;
  await repo.setSetting(db, key, add ? [...current, [a, b]] : current.filter(([f, t]) => !(f === a && t === b)));
}

/** The rejected pairs, as row identities (`rowIdentity`). */
export async function listRejectedPairs(db: Db): Promise<RejectedPair[]> {
  return readPairs(db, REJECTED_SETTINGS_KEY);
}

/** Remember that these two legs are not a transfer; `suggestTransfers` will not propose them again. */
export async function rejectSuggestion(db: Db, fromTxnId: string, toTxnId: string): Promise<void> {
  await changePairs(db, REJECTED_SETTINGS_KEY, [fromTxnId, toTxnId], true);
}

export async function unrejectSuggestion(db: Db, fromTxnId: string, toTxnId: string): Promise<void> {
  await changePairs(db, REJECTED_SETTINGS_KEY, [fromTxnId, toTxnId], false);
}

/** Settings key holding what the user undid of the app's own linking: pairs unlinked by hand, and other sides deleted by hand. */
export const DECLINED_SETTINGS_KEY = "transfers.declined";

/**
 * What the user undid of Confirm all and Create all, so that the next run (after every import) does not do it again: a pair
 * unlinked by hand is not confirmed or suggested again; a created other side deleted by hand is not created again in that
 * account. A pair confirmed or an other side created by hand later takes its decline back.
 */
export interface DeclinedTransfers {
  /** `[fromTxnId, toTxnId]`: not linked again. */
  pairs: [string, string][];
  /** `[legId, accountId]`: no other side of this leg created in this account again. */
  mirrors: [string, string][];
}

const isIdPair = (p: unknown): p is [string, string] => Array.isArray(p) && p.length === 2 && typeof p[0] === "string" && typeof p[1] === "string";

/** What the user declined, as row identities (`rowIdentity`): both legs of a pair; a mirror's leg and its account's id. */
export async function listDeclined(db: Db): Promise<DeclinedTransfers> {
  const raw = await repo.getSetting<unknown>(db, DECLINED_SETTINGS_KEY);
  const r = (raw && typeof raw === "object" ? raw : {}) as { pairs?: unknown; mirrors?: unknown };
  const pairs = Array.isArray(r.pairs) ? r.pairs.filter(isIdPair) : [];
  const mirrors = Array.isArray(r.mirrors) ? r.mirrors.filter(isIdPair) : [];
  return {
    pairs: await Promise.all(pairs.map((p) => identityPair(db, p))),
    mirrors: await Promise.all(mirrors.map(async ([leg, account]): Promise<[string, string]> => [await identityOfId(db, leg), account])),
  };
}

async function changeDeclined(db: Db, list: keyof DeclinedTransfers, entryIn: [string, string], add: boolean): Promise<void> {
  const cur = await listDeclined(db);
  const entry: [string, string] = list === "pairs" ? await identityPair(db, entryIn) : [await identityOfId(db, entryIn[0]), entryIn[1]];
  const has = cur[list].some(([a, b]) => a === entry[0] && b === entry[1]);
  if (has === add) return;
  cur[list] = add ? [...cur[list], entry] : cur[list].filter(([a, b]) => !(a === entry[0] && b === entry[1]));
  await repo.setSetting(db, DECLINED_SETTINGS_KEY, cur);
}

/** The user unlinked this pair: Confirm all does not link it again, and it is not suggested again. */
export const declinePair = (db: Db, fromTxnId: string, toTxnId: string) => changeDeclined(db, "pairs", [fromTxnId, toTxnId], true);
/** The user linked this pair by hand: the decline is taken back. */
export const undeclinePair = (db: Db, fromTxnId: string, toTxnId: string) => changeDeclined(db, "pairs", [fromTxnId, toTxnId], false);
/** The user deleted the other side created for this leg in this account: Create all does not create it there again. */
export const declineMirror = (db: Db, legId: string, accountId: string) => changeDeclined(db, "mirrors", [legId, accountId], true);
/** The user created this other side by hand: the decline is taken back. */
export const undeclineMirror = (db: Db, legId: string, accountId: string) => changeDeclined(db, "mirrors", [legId, accountId], false);

export async function listTransferLinks(db: Db): Promise<TransferLinkView[]> {
  const links = await db.select().from(transferLinks);
  if (links.length === 0) return [];
  const ids = [...new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]))];
  const txns = new Map<string, Transaction>();
  const CHUNK = 400;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const rows = await db.select().from(transactions).where(inArray(transactions.id, ids.slice(i, i + CHUNK)));
    for (const r of rows) txns.set(r.id, r);
  }
  const out: TransferLinkView[] = [];
  for (const link of links) {
    const o = txns.get(link.outTxnId);
    const i = txns.get(link.inTxnId);
    if (o && i) out.push({ link, out: o, in: i });
  }
  out.sort((a, b) => b.out.tradeDate.localeCompare(a.out.tradeDate) || b.link.createdAt.localeCompare(a.link.createdAt));
  return out;
}

/** Candidate outflow/inflow pairs not yet linked, rejected or classed internal, best first. */
export function suggestTransfers(db: Db, opts: SuggestOptions = {}): Promise<TransferSuggestion[]> {
  return once(db, `suggestTransfers|${optionsKey(opts)}`, () => findTransfers(db, opts));
}

/** The options as one text, whatever order they were written in. */
const optionsKey = (opts: SuggestOptions): string => JSON.stringify(Object.entries(opts).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)));

async function findTransfers(db: Db, opts: SuggestOptions): Promise<TransferSuggestion[]> {
  const maxDays = opts.maxDays ?? DEFAULT_MAX_DAYS;
  const fxTolerancePct = opts.fxTolerancePct ?? DEFAULT_FX_TOLERANCE_PCT;

  const [accounts, allTxns, fxRates, allLinks, rejected, declined] = await Promise.all([
    repo.listAccounts(db),
    repo.allTransactions(db),
    repo.allFxRates(db),
    db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks),
    listRejectedPairs(db),
    listDeclined(db),
  ]);
  const { txns, links } = cutToAsOf(allTxns, allLinks, opts.asOf);
  const accountById = new Map<string, Account>(accounts.map((a) => [a.id, a]));
  const linked = new Set<string>();
  for (const l of links) {
    linked.add(l.outTxnId);
    linked.add(l.inTxnId);
  }
  // a pair the user rejected, or unlinked after the app linked it, is not offered again
  const rejectedKeys = new Set([...rejected, ...declined.pairs].map(([f, t]) => pairKey(f, t)));
  const fx = new FxIndex(fxRates);

  const eligible = (t: Transaction) => !linked.has(t.id) && t.flowClass !== "internal" && accountById.has(t.accountId);
  const outs = txns.filter((t) => isOutflowLeg(t) && eligible(t));
  const insByDate = new Map<IsoDate, Transaction[]>();
  for (const t of txns) {
    if (!isInflowLeg(t) || !eligible(t)) continue;
    const list = insByDate.get(t.tradeDate);
    if (list) list.push(t);
    else insByDate.set(t.tradeDate, [t]);
  }

  const suggestions: TransferSuggestion[] = [];
  for (const out of outs) {
    const fromAccount = accountById.get(out.accountId)!;
    for (let d = -maxDays; d <= maxDays; d++) {
      const date = d === 0 ? out.tradeDate : addDays(out.tradeDate, d);
      const candidates = insByDate.get(date);
      if (!candidates) continue;
      for (const inn of candidates) {
        if (opts.since !== undefined && out.tradeDate < opts.since && inn.tradeDate < opts.since) continue;
        if (rejectedKeys.has(pairKey(rowIdentity(out), rowIdentity(inn)))) continue;
        const toAccount = accountById.get(inn.accountId)!;
        const s = scorePair(out, inn, fromAccount, toAccount, fx, { maxDays, fxTolerancePct });
        if (s) suggestions.push(s);
      }
    }
  }
  // two legs carrying one id are that movement: no other pairing of either is offered
  return penaliseAmbiguity(bindByReference(suggestions));
}

/**
 * A payment's reference numbers: whole runs of 12 or more digits (a UPI or IMPS reference), after the UPI handles are taken out (a
 * phone number before @ is a person, not a payment).
 */
export function paymentRefs(narration: string | null | undefined): string[] {
  const text = (narration ?? "").replace(/\S+@\S+/g, " ");
  return (text.match(/\d+/g) ?? []).filter((r) => r.length >= 12);
}

/** Words a bank uses for money returned on a payment that did not go through. */
const REVERSAL_RE = /\b(REV|REVERSAL|REVERSED|RETURN(ED)?|REFUND(ED)?|FAILED|RET)\b/i;

/** A transfer whose narration names several of the user's accounts (one platform's FD and bond accounts) and no row shows which. */
export interface UnplacedTransfer {
  leg: Transaction;
  fromAccount: Account;
  /** The accounts it names, none of which has a row for it. */
  candidates: Account[];
  /** Money sent abroad: the foreign amount and rate the bank printed; the candidates are the accounts kept in that currency. */
  remittance?: Remittance;
}

export interface MirrorSuggestion {
  /** The leg we have (a bank row naming the other account's institution). */
  leg: Transaction;
  fromAccount: Account;
  /** The account the money went to or came from, which has no row for it. */
  toAccount: Account;
  /** The payment is for fund units bought through the broker, known from the purchases and not from its narration. */
  paysForFunds?: true;
}

/**
 * One-sided transfers: a cash leg that names exactly one of the user's other institutions
 * and has no counterpart anywhere (not linked, not suggested) is the money's only trace, usually
 * because the other side's statement is not imported (a broker ledger that would take fifty
 * downloads). The counterpart can be created from it.
 */
/** Days either side of a leg's date within which the other account's statement, if imported, would show its side. */
export const MIRROR_COVERAGE_DAYS = 10;
/** A same-amount, opposite-direction row in the other account this far away is that side, however the matcher scored it. */
export const MIRROR_COUNTERPART_DAYS = 14;
/** Days apart at most when nothing but the amount says a payment bought a holding. */
const ONLY_AMOUNT_DAYS = 3;

function dayNumber(iso: IsoDate): number {
  return Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);
}

/** Platforms whose statements show purchases as the instrument arriving, with no cash leg. */
const IN_KIND_PLATFORM_TYPES: ReadonlySet<string> = new Set(["bond_platform", "fd_platform"]);
/** How long after a payment to a deposit or bond platform the same amount coming back is its refund. */
const REFUND_DAYS = 30;
/** An instrument arriving in an account: a deposit in kind, a buy, or an opening holding. */
function arrivesInKind(t: Transaction): boolean {
  return t.instrumentId !== null && (t.type === "DEPOSIT" || t.type === "BUY" || t.type === "OPENING_BALANCE");
}
/** A payment through the mutual-fund rails (ICCL, BSE StAR MF) into a broker: its trading ledger never shows that money. */
function isFundRailLegInto(narration: string | null | undefined, account: Pick<Account, "type">): boolean {
  return account.type === "broker" && FUND_RAIL_RE.test(narration ?? "");
}

/** Days from a payment for fund units to the day the tradebook dates them: Coin allots the same day to two days on. */
export const FUND_ALLOT_DAYS = 5;

/** What paid for funds costs against the money sent: at most that, and short of it by stamp duty (0.005%) and the rounding of units. */
function costsWhatWasPaid(cost: Dec, paid: Dec): boolean {
  return cost.lte(paid.plus("0.05")) && paid.minus(cost).lte(paid.times("0.0001").plus(1));
}

/**
 * Payments into a broker that fund purchases there account for, as `legId|accountId`. A bank that masks UPI handles
 * ("UPI-ZERODHA BROKING LIMI-********************.BRK@…") or prints only the payee's name leaves nothing in the narration
 * to tell money paid for fund units from money added to the trading ledger. The purchases tell: the funds bought on one day
 * within FUND_ALLOT_DAYS after the payment (or one purchase of that day) cost what was paid. A day's purchases answer for one
 * payment; payments whose narration already names the rails take theirs first, so a neighbour's purchases are not counted twice.
 * A payment linked to a row of the broker's own ledger (money added to trade with) is never one.
 */
export function paymentsIntoFunds(
  txns: readonly Transaction[],
  accounts: readonly Account[],
  isFund: (instrumentId: string) => boolean,
  links: readonly { outTxnId: string; inTxnId: string }[],
): Set<string> {
  const out = new Set<string>();
  const brokers = accounts.filter((a) => a.type === "broker");
  if (brokers.length === 0) return out;
  const byId = new Map(txns.map((t) => [t.id, t]));
  const partner = new Map<string, Transaction | undefined>();
  for (const l of links) {
    partner.set(l.outTxnId, byId.get(l.inTxnId));
    partner.set(l.inTxnId, byId.get(l.outTxnId));
  }
  const rawOf = (t: Transaction) => (t.raw as Record<string, unknown> | null) ?? {};
  for (const b of brokers) {
    const days = new Map<IsoDate, { row: Transaction; cost: Dec; used: boolean }[]>();
    for (const t of txns) {
      if (t.accountId !== b.id || t.type !== "BUY" || !t.instrumentId || !isFund(t.instrumentId)) continue;
      // the broker's overnight fund is bought from the trading ledger
      if (rawOf(t).overnight !== undefined || rawOf(t).overnightOf !== undefined) continue;
      days.set(t.tradeDate, [...(days.get(t.tradeDate) ?? []), { row: t, cost: t.amount.plus(t.fees).plus(t.taxes), used: false }]);
    }
    if (days.size === 0) continue;
    const order = [...days.keys()].sort();
    const legs = txns
      .filter((t) => {
        if (t.accountId === b.id || t.currency !== b.currency || !isOutflowLeg(t) || !narrationNamesAccount(t.narration, b)) return false;
        if (!partner.has(t.id)) return true;
        const p = partner.get(t.id);
        // its other side is one the app created in this broker: still only the bank's word for it
        return !!p && p.accountId === b.id && rawOf(p).mirrorOf === t.id;
      })
      .sort((x, y) => x.tradeDate.localeCompare(y.tradeDate));
    const claim = (t: Transaction): boolean => {
      const last = addDays(t.tradeDate, FUND_ALLOT_DAYS);
      for (const day of order) {
        if (day < t.tradeDate) continue;
        if (day > last) break;
        const buys = days.get(day)!;
        if (buys.every((x) => !x.used) && costsWhatWasPaid(buys.reduce((a, x) => a.plus(x.cost), ZERO), t.amount)) {
          for (const x of buys) x.used = true;
          return true;
        }
        const one = buys.find((x) => !x.used && costsWhatWasPaid(x.cost, t.amount));
        if (one) {
          one.used = true;
          return true;
        }
      }
      return false;
    };
    const named = legs.filter((t) => FUND_RAIL_RE.test(t.narration ?? ""));
    for (const t of named) claim(t);
    for (const t of legs) if (!named.includes(t) && claim(t)) out.add(`${t.id}|${b.id}`);
  }
  return out;
}

/**
 * Accounts kept by the owner's own record: every import into them is the owner's record or another tool's export
 * (`NOT_STATEMENT_SOURCES`), rows entered by hand aside. An account with no import at all is not one: it is one whose
 * statement was never imported.
 */
export function ownRecordAccounts(txns: readonly Pick<Transaction, "accountId" | "importBatchId">[], batches: readonly Pick<ImportBatch, "id" | "source" | "accountId">[]): Set<string> {
  const sourceOf = new Map(batches.map((b) => [b.id, b.source]));
  const sources = new Map<string, Set<string>>();
  const add = (accountId: string, source: string | undefined) => {
    if (source !== undefined) sources.set(accountId, (sources.get(accountId) ?? new Set()).add(source));
  };
  for (const b of batches) if (b.accountId) add(b.accountId, b.source);
  for (const t of txns) if (t.importBatchId) add(t.accountId, sourceOf.get(t.importBatchId));
  return new Set([...sources].filter(([, s]) => s.size > 0 && [...s].every((x) => NOT_STATEMENT_SOURCES.has(x))).map(([id]) => id));
}

/** What a card's bill may differ by from what the card owes and still be that bill: a rupee rounded off. */
const BILL_ROUNDING = "1";

/**
 * Which of several cards a payment that names them all pays, given what each card's own rows show it owing on the day:
 * the one card owing that amount, to the rupee; else the one card that owes anything (more than a rupee rounded off), when it
 * owes at least as much (a part of its bill). A card that owes nothing has no bill to pay. Two that fit, or none: not the app's
 * to guess.
 */
function cardOwing(paid: Transaction, cards: readonly Account[], owed: ReadonlyMap<string, Dec>): Account | null {
  const exact = cards.filter((c) => owed.get(c.id)!.minus(paid.amount).abs().lte(BILL_ROUNDING));
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) return null;
  const owing = cards.filter((c) => owed.get(c.id)!.gt(BILL_ROUNDING));
  return owing.length === 1 && owed.get(owing[0]!.id)!.gte(paid.amount) ? owing[0]! : null;
}

/**
 * Which of several cards a bill paid before any of their statements begin was for: the one whose statements start from a
 * balance owed. It has a past the app has not seen, which the bill belongs to; a card that starts at nothing shows none. Rows
 * the app created itself aside. Two such cards, or a card with a row by the day of the bill: not settled here.
 */
function cardWithPast(paid: Transaction, cards: readonly Account[], txns: readonly Transaction[]): Account | null {
  const first = new Map<string, Transaction>();
  for (const x of txns) {
    if ((x.raw as Record<string, unknown> | null)?.mirrorOf !== undefined || !cards.some((c) => c.id === x.accountId)) continue;
    const f = first.get(x.accountId);
    if (!f || x.tradeDate < f.tradeDate || (x.tradeDate === f.tradeDate && isBalancePlug(x) && !isBalancePlug(f))) first.set(x.accountId, x);
  }
  if (cards.some((c) => (first.get(c.id)?.tradeDate ?? "9999") <= paid.tradeDate)) return null;
  const fits = cards.filter((c) => {
    const f = first.get(c.id);
    return f !== undefined && isBalancePlug(f) && f.currency === paid.currency && cashEffect(f).lt(0);
  });
  return fits.length === 1 ? fits[0]! : null;
}

/**
 * Which card a payment to a service that pays card bills pays, when its line names no account at all: the one card
 * owing that amount on the day, to the rupee, or owing more by no more than the service's own cashback (the bank paid a
 * little less than the bill). Nothing ties the line to an issuer, so a part of a bill is never read into it.
 */
function cardBilled(paid: Transaction, cards: readonly Account[], owed: ReadonlyMap<string, Dec>): Account | null {
  const fits = cards.filter((c) => {
    const bill = owed.get(c.id)!;
    const short = bill.minus(paid.amount);
    return short.abs().lte(BILL_ROUNDING) || (short.gt(0) && short.lte(bill.times(BILL_CASHBACK_MAX_PCT).div(100)));
  });
  return fits.length === 1 ? fits[0]! : null;
}

export async function suggestMirrors(db: Db, opts: SuggestOptions = {}): Promise<MirrorSuggestion[]> {
  return (await mirrorsAndUnplaced(db, opts)).mirrors;
}

/**
 * Transfers whose narration names more than one of the user's accounts (one platform's FD and bond accounts both read
 * the platform's name), none of which shows the money: the app does not guess which, and until the user says it reads as spent, so
 * To settle lists them.
 */
export async function unplacedTransfers(db: Db, opts: SuggestOptions = {}): Promise<UnplacedTransfer[]> {
  return (await mirrorsAndUnplaced(db, opts)).unplaced;
}

function mirrorsAndUnplaced(db: Db, opts: SuggestOptions): Promise<{ mirrors: MirrorSuggestion[]; unplaced: UnplacedTransfer[] }> {
  return once(db, `mirrorsAndUnplaced|${optionsKey(opts)}`, () => findMirrorsAndUnplaced(db, opts));
}

async function findMirrorsAndUnplaced(db: Db, opts: SuggestOptions): Promise<{ mirrors: MirrorSuggestion[]; unplaced: UnplacedTransfer[] }> {
  const [accounts, allTxns, allCheckpoints, allLinks, paired, declined, instruments, batches] = await Promise.all([
    repo.listAccounts(db),
    repo.allTransactions(db),
    repo.allCheckpoints(db),
    db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks),
    suggestTransfers(db, opts),
    listDeclined(db),
    repo.listInstruments(db),
    repo.listImportBatches(db),
  ]);
  const kept = ownRecordAccounts(allTxns, batches);
  // an other side the user deleted is not created in that account again
  const declinedMirrors = new Set(declined.mirrors.map(([leg, account]) => pairKey(leg, account)));
  const { txns, links } = cutToAsOf(allTxns, allLinks, opts.asOf);
  const checkpoints = opts.asOf === undefined ? allCheckpoints : allCheckpoints.filter((c) => c.date <= opts.asOf!);
  const taken = new Set<string>();
  for (const l of links) {
    taken.add(l.outTxnId);
    taken.add(l.inTxnId);
  }
  for (const s of paired) {
    taken.add(s.from.id);
    taken.add(s.to.id);
  }
  // what each account's imported statements cover: their whole periods, joined where they chain exactly
  const coverage = await loadStatementCoverage(db, opts.asOf === undefined ? txns : allTxns, opts.asOf);
  // rows and checkpoints entered by hand (no batch) still show the account on their own day
  const handDays = new Map<string, Set<IsoDate>>();
  for (const t of txns) if (t.importBatchId === null && !writtenByApp(t)) handDays.set(t.accountId, (handDays.get(t.accountId) ?? new Set()).add(t.tradeDate));
  // a statement balance entered by hand shows the days before it, not after: a payment just after the statement is still its own
  for (const c of checkpoints) if (c.kind === "balance" && c.importBatchId === null && c.source !== HAND_STATEMENT_SOURCE) handDays.set(c.accountId, (handDays.get(c.accountId) ?? new Set()).add(c.date));
  const covered = (accountId: string, date: IsoDate) => isCovered(coverage, accountId, date) || [...(handDays.get(accountId) ?? [])].some((x) => Math.abs(dayNumber(x) - dayNumber(date)) <= MIRROR_COVERAGE_DAYS);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  // money a broker's ledger never shows: paid through the fund rails by its narration or by what it bought
  const fundKinds = new Map(instruments.map((i) => [i.id, i.kind]));
  const forFunds = paymentsIntoFunds(txns, accounts, (id) => fundKinds.get(id) === "mf", links);
  const outsideLedger = (t: Transaction, o: Account) => isFundRailLegInto(t.narration, o) || forFunds.has(`${t.id}|${o.id}`);
  const out: MirrorSuggestion[] = [];
  const unplaced: UnplacedTransfer[] = [];
  const vouched = new Set<string>();
  const reversals = new Set<string>();
  const beforeTrackedOn = (t: Transaction, o: Account) => trackedFrom(o) !== null && t.tradeDate < trackedFrom(o)!;
  /** Bills to place once every row has been read, and the sums already offered to cards in this pass. */
  const bills: { t: Transaction; from: Account; cards: Account[]; named: boolean }[] = [];
  const offered: { accountId: string; date: IsoDate; amount: Dec; currency: string }[] = [];
  for (const t of txns) {
    if (taken.has(t.id) || t.flowClass !== null || !(isOutflowLeg(t) || isInflowLeg(t))) continue;
    if (opts.since !== undefined && t.tradeDate < opts.since) continue;
    const from = accountById.get(t.accountId);
    if (!from || !tookMoneyOn(from, t.tradeDate)) continue;
    // money sent abroad: which account kept in that currency it reached, if any, is the owner's to say, never created
    // unasked. The accounts offered: not declined for it, tracked by then, and with no statement of their own covering the day
    const remitted = from.type === "bank" && isOutflowLeg(t) ? remittanceOf(t) : null;
    if (remitted) {
      const open = remittanceTargets(remitted, from, t.tradeDate, accounts).filter((o) => tookMoneyOn(o, t.tradeDate) && !(trackedFrom(o) !== null && t.tradeDate < trackedFrom(o)!) && !declinedMirrors.has(pairKey(rowIdentity(t), o.id)) && !covered(o.id, t.tradeDate));
      if (open.length > 0) unplaced.push({ leg: t, fromAccount: from, candidates: open, remittance: remitted });
      continue;
    }
    const named = accounts.filter((o) => o.id !== t.accountId && tookMoneyOn(o, t.tradeDate) && narrationNamesAccount(t.narration, o));
    // an account tracked from a statement balance entered by hand shows nothing of the money that moved before it; it
    // still counts as named, so a payment naming it and another account is no less ambiguous
    const beforeTracked = (o: Account) => beforeTrackedOn(t, o);
    // a bank's penny verification (₹1 to check the account) is not money moved
    if (named.length > 1 && t.amount.gte(10)) {
      // two of our accounts in one narration: not ours to guess. Unless one of them shows the money already (its own row, a
      // holding arriving for it), the user says which
      const d0 = dayNumber(t.tradeDate);
      // a bond bought between coupons arrives at its price while the money paid carries the interest accrued since: within 1%.
      // A row vouches for one payment only, and not for one it is already linked to another
      const close = (x: Transaction) => x.amount.eq(t.amount) || (arrivesInKind(x) && x.amount.minus(t.amount).abs().lte(t.amount.times("0.01")));
      // a payment that came straight back into the same account (a failed UPI reversed within days) moved nothing: the credit
      // shares its reference number, names the same place, or says it is a reversal; and is not another transfer's leg
      const refs = new Set(paymentRefs(t.narration));
      const isReversalOf = (x: Transaction) => paymentRefs(x.narration).some((r) => refs.has(r)) || named.some((o) => narrationNamesAccount(x.narration, o)) || REVERSAL_RE.test(x.narration ?? "");
      if (txns.some((x) => x.id !== t.id && x.accountId === t.accountId && !taken.has(x.id) && !reversals.has(x.id) && x.amount.eq(t.amount) && x.currency === t.currency && Math.abs(dayNumber(x.tradeDate) - d0) <= 3 && (isOutflowLeg(t) ? isInflowLeg(x) : isOutflowLeg(x)) && isReversalOf(x) && (reversals.add(x.id), true))) continue;
      const voucher = txns.find((x) => !taken.has(x.id) && !vouched.has(x.id) && named.some((o) => o.id === x.accountId) && close(x) && x.currency === t.currency && Math.abs(dayNumber(x.tradeDate) - d0) <= MIRROR_COUNTERPART_DAYS && (isOutflowLeg(t) ? isInflowLeg(x) || arrivesInKind(x) : isOutflowLeg(x)));
      if (voucher) {
        vouched.add(voucher.id);
        continue;
      }
      // offered: the accounts the user has not declined for it, whose statements do not cover the day (they would show it)
      const open = named.filter((o) => o.currency === t.currency && !beforeTracked(o) && !declinedMirrors.has(pairKey(rowIdentity(t), o.id)) && !(covered(o.id, t.tradeDate) && !outsideLedger(t, o)));
      // several cards of one issuer, which the narration cannot tell apart: the bill is the card's that owes it, judged
      // below with the other bills, in day order
      if (isOutflowLeg(t) && named.every((o) => o.type === "credit_card")) bills.push({ t, from, cards: open, named: true });
      else if (open.length > 0) unplaced.push({ leg: t, fromAccount: from, candidates: open });
      continue;
    }
    if (named.length !== 1) {
      // a service that pays card bills names itself, never the card: the bill may be a card's no statement shows paid yet
      if (named.length === 0 && from.type === "bank" && isOutflowLeg(t) && t.amount.gte(10) && paysCardBills(t.narration)) {
        const cards = accounts.filter((o) => o.type === "credit_card" && o.id !== t.accountId && tookMoneyOn(o, t.tradeDate) && o.currency === t.currency && !beforeTracked(o) && !kept.has(o.id) && !declinedMirrors.has(pairKey(rowIdentity(t), o.id)) && !covered(o.id, t.tradeDate));
        if (cards.length > 0) bills.push({ t, from, cards, named: false });
      }
      continue;
    }
    offer(t, from, named[0]!);
  }
  // Bills whose card the narration does not settle, oldest first and then by what they say, never by id: each other
  // side offered takes its sum off what that card owes for the bills after it, as the created row would on a later import, so a
  // folder read in one go and the same statements month by month place the same bills
  const said = (t: Transaction) => `${t.tradeDate}|${t.amount.toFixed(2).padStart(20, "0")}|${t.narration ?? ""}|${t.sourceRowHash ?? ""}|${t.id}`;
  bills.sort((a, b) => said(a.t).localeCompare(said(b.t)));
  for (const { t, from, cards, named } of bills) {
    const owed = new Map(cards.map((c) => [c.id, ZERO]));
    for (const x of txns) {
      const sum = owed.get(x.accountId);
      if (sum !== undefined && x.tradeDate <= t.tradeDate && x.currency === t.currency) owed.set(x.accountId, sum.minus(cashEffect(x)));
    }
    for (const o of offered) {
      const sum = owed.get(o.accountId);
      if (sum !== undefined && o.date <= t.tradeDate && o.currency === t.currency) owed.set(o.accountId, sum.minus(o.amount));
    }
    const card = named ? (cardOwing(t, cards, owed) ?? cardWithPast(t, cards, txns)) : cardBilled(t, cards, owed);
    // a card picked that cannot take the other side after all (kept by the owner's own record, a row of its own the owner has yet
    // to pair): named, it is still the owner's to place
    if (!(card && offer(t, from, card)) && named && cards.length > 0) unplaced.push({ leg: t, fromAccount: from, candidates: cards });
  }
  return { mirrors: out, unplaced };

  /** The other side of `t` offered in `to`, unless one of the reasons below says none can be created there. */
  function offer(t: Transaction, from: Account, to: Account): boolean {
    if (beforeTrackedOn(t, to)) return false;
    // an account the owner keeps by their own record lists what went there: a word of its name in a bank's narration
    // creates nothing in it. Its own row pairs by a shared id or amount, or the owner says where the money went
    if (kept.has(to.id)) return false;
    // the money's other side can only be created where no statement shows it: a different currency
    // would be a figure the account never held, and an account whose statement covers that date already
    // shows its own side (or genuinely does not: then it is an unmatched transfer to look at, not a gap)
    if (to.currency !== t.currency) return false;
    if (declinedMirrors.has(pairKey(rowIdentity(t), to.id))) return false;
    // a broker's trading ledger never shows money paid through the fund rails: it does not cover that side
    if (covered(to.id, t.tradeDate) && !outsideLedger(t, to)) return false;
    const outgoing = isOutflowLeg(t);
    const d = dayNumber(t.tradeDate);
    const near = (o: Transaction) => o.accountId === to.id && !taken.has(o.id) && o.amount.eq(t.amount) && o.currency === t.currency && Math.abs(dayNumber(o.tradeDate) - d) <= MIRROR_COUNTERPART_DAYS;
    const counterpart = txns.some((o) => near(o) && (outgoing ? isInflowLeg(o) : isOutflowLeg(o)));
    if (counterpart) return false;
    // a bond or deposit platform whose purchases arrive in kind: the holding arriving for the money is its other side
    // (at its price, while the payment carries the interest accrued since: within 1%)
    if (outgoing && IN_KIND_PLATFORM_TYPES.has(to.type) && txns.some((o) => o.accountId === to.id && !taken.has(o.id) && arrivesInKind(o) && o.currency === t.currency && Math.abs(dayNumber(o.tradeDate) - d) <= MIRROR_COUNTERPART_DAYS && o.amount.minus(t.amount).abs().lte(t.amount.times("0.01")))) return false;
    // and what such a platform pays into the bank is a deposit's interest or a bond's coupon or principal: it comes out of the
    // holding (booked from the platform's statement or the terms), never out of cash there. A created withdrawal would
    // take the interest off the money deposited and hide it as income
    // A refund is the exception: the same money paid to the platform within REFUND_DAYS before (an order not allotted, a
    // cancelled booking) comes back from its cash, so its other side is created as before
    if (!outgoing && IN_KIND_PLATFORM_TYPES.has(to.type) && !txns.some((o) => o.accountId === t.accountId && isOutflowLeg(o) && o.amount.eq(t.amount) && o.currency === t.currency && o.tradeDate <= t.tradeDate && dayNumber(t.tradeDate) - dayNumber(o.tradeDate) <= REFUND_DAYS && narrationNamesAccount(o.narration, to))) return false;
    out.push({ leg: t, fromAccount: from, toAccount: to, ...(forFunds.has(`${t.id}|${to.id}`) ? { paysForFunds: true as const } : {}) });
    if (outgoing && to.type === "credit_card") offered.push({ accountId: to.id, date: t.tradeDate, amount: t.amount, currency: t.currency });
    return true;
  }
}

/**
 * Statement coverage with the balance join: the ledger without created counterparts must reach an account's printed
 * closing balances on both sides of a gap for the statements to cover it. With `asOf`, only what there was on that date:
 * rows and balances dated after it and statements that start after it are left out, and no span reaches past it.
 */
export async function loadStatementCoverage(db: Db, txns?: readonly Transaction[], asOf?: IsoDate): Promise<Map<string, CoveredSpan[]>> {
  const [allBatches, allCheckpoints, accounts, instruments] = await Promise.all([repo.listImportBatches(db), repo.allCheckpoints(db), repo.listAccounts(db), repo.listInstruments(db)]);
  const given = txns ?? (await repo.allTransactions(db));
  const all = asOf === undefined ? given : given.filter((t) => t.tradeDate <= asOf);
  const checkpoints = asOf === undefined ? allCheckpoints : allCheckpoints.filter((c) => c.date <= asOf);
  const batches = asOf === undefined ? allBatches : batchesAsOf(allBatches, given, allCheckpoints, asOf);
  const own = new Map<string, Transaction[]>();
  for (const t of all) {
    if ((t.raw as Record<string, unknown> | null)?.mirrorOf) continue;
    const list = own.get(t.accountId);
    if (list) list.push(t);
    else own.set(t.accountId, [t]);
  }
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const symbolById = new Map(instruments.map((i) => [i.id, i.symbol]));
  const symbolOf = (id: string) => symbolById.get(id);
  // each account's rows walked once, however many of its days are asked about (`balanceReader`)
  const readers = new Map<string, BalanceReader>();
  const printed = new Map<string, Dec>();
  for (const c of checkpoints) if (c.kind === "balance" && c.value !== null) printed.set(`${c.accountId}|${c.date}`, c.value);
  const memo = new Map<string, boolean>();
  const reconciledAt = (accountId: string, date: IsoDate): boolean => {
    const key = `${accountId}|${date}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const account = accountById.get(accountId);
    const value = printed.get(key);
    let reader = readers.get(accountId);
    if (account && value !== undefined && !reader) readers.set(accountId, (reader = balanceReader(own.get(accountId) ?? [], account, symbolOf)));
    const ok = !!account && value !== undefined && reader!.at(account.currency, date).minus(value).abs().lt("0.01");
    memo.set(key, ok);
    return ok;
  };
  const coverage = statementCoverage(batches, all, checkpoints, reconciledAt);
  return asOf === undefined ? coverage : coverageAsOf(coverage, asOf);
}

/**
 * A counterpart whose row is gone (its import deleted). Read again, that row has a new identity: the counterpart the
 * transfer matching paired with it is its other side still, and follows it. Paired with nothing, it stands on nothing and goes.
 * Returns how many were deleted.
 */
async function healMirrorsWithoutSource(db: Db, accountId?: string): Promise<number> {
  const all = await repo.allTransactions(db);
  const byId = new Map(all.map((t) => [t.id, t]));
  let dropped = 0;
  for (const m of all) {
    if (accountId && m.accountId !== accountId) continue;
    const mirrorOf = (m.raw as Record<string, unknown> | null)?.mirrorOf;
    if (typeof mirrorOf !== "string" || byId.has(mirrorOf)) continue;
    const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, m.id), eq(transferLinks.inTxnId, m.id)));
    const other = link ? byId.get(link.outTxnId === m.id ? link.inTxnId : link.outTxnId) : undefined;
    if (other && other.accountId !== m.accountId && !(other.raw as Record<string, unknown> | null)?.mirrorOf) {
      await repo.updateTransaction(db, m.id, { raw: { ...(m.raw as Record<string, unknown>), mirrorOf: other.id } });
      continue;
    }
    if (link) await unlinkTransfer(db, link.id);
    await repo.deleteTransaction(db, m.id);
    await resizeAdjustments(db, m.accountId, m.tradeDate);
    dropped++;
  }
  return dropped;
}

/**
 * A created counterpart that an account's own statement then fails to show is not a movement of that account's money
 * (a third party paying from their Canara account reads "…/CANARA BANK/"): once a statement of the account covers the date
 * (its whole period) and no row replaced the mirror, the mirror and its link go, and the other side is an unmatched leg
 * again. Run after `replaceMirrorsWithRows` when a cash statement is imported, and on every open for the whole book (a
 * mirror created after the statement that disproves it). Returns how many were dropped.
 */
export async function dropMirrorsDisprovedByStatements(db: Db, accountId?: string): Promise<number> {
  // first, so that what follows judges each counterpart by the row it now stands on
  let dropped = await healMirrorsWithoutSource(db, accountId);
  const all = await repo.allTransactions(db);
  const coverage = await loadStatementCoverage(db, all);
  const txns = accountId ? all.filter((t) => t.accountId === accountId) : all;
  const byId = new Map(all.map((t) => [t.id, t]));
  const accounts = await repo.listAccounts(db);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const fundKinds = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.kind]));
  const forFunds = paymentsIntoFunds(all, accounts, (id) => fundKinds.get(id) === "mf", await db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks));
  for (const m of txns) {
    const mirrorOf = (m.raw as Record<string, unknown> | null)?.mirrorOf;
    if (!mirrorOf) continue;
    // a payment the purchases show was for fund units is rail money like one its narration names: marked so, whichever
    // of the bank statement, the ledger and the tradebook came last, and the ledger that never shows it does not disprove it
    const paysForFunds = typeof mirrorOf === "string" && forFunds.has(`${mirrorOf}|${m.accountId}`);
    const marked = (m.raw as Record<string, unknown>).paysForFunds === true;
    if (paysForFunds !== marked) {
      const { paysForFunds: _was, ...rest } = m.raw as Record<string, unknown>;
      await repo.updateTransaction(db, m.id, { raw: paysForFunds ? { ...rest, paysForFunds: true } : rest });
    }
    if (paysForFunds) continue;
    // before the day its account is tracked from (a card started from its latest statement balance): not its money
    const from = accountById.get(m.accountId) ? trackedFrom(accountById.get(m.accountId)!) : null;
    const beforeTracked = from !== null && m.tradeDate < from;
    if (!beforeTracked && !isCovered(coverage, m.accountId, m.tradeDate)) continue;
    const account = accountById.get(m.accountId);
    if (!beforeTracked && account && typeof mirrorOf === "string" && isFundRailLegInto(byId.get(mirrorOf)?.narration, account)) continue;
    const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, m.id), eq(transferLinks.inTxnId, m.id)));
    if (link) await unlinkTransfer(db, link.id);
    await repo.deleteTransaction(db, m.id);
    await resizeAdjustments(db, m.accountId, m.tradeDate);
    dropped++;
  }
  return dropped;
}

/**
 * An account closed: the other sides the app had created there for money dated after the closing day go, as none would be created
 * now (`tookMoneyOn`), so the rows do not depend on whether a statement came in before the closing. One the user placed, or a
 * link they looked at and kept, stays. Returns how many went.
 */
export async function dropMirrorsAfterClosing(db: Db, accountId: string): Promise<number> {
  const account = await repo.getAccount(db, accountId);
  if (!account || account.closedAt === null) return 0;
  const rows = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0 })).rows;
  let dropped = 0;
  for (const m of rows.filter((t) => isCreatedSide(t) && !tookMoneyOn(account, t.tradeDate))) {
    const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, m.id), eq(transferLinks.inTxnId, m.id)));
    if (!link || linkMadeBy(link, true) !== "app" || (await isKeptLink(db, link))) continue;
    await unlinkTransfer(db, link.id);
    await repo.deleteTransaction(db, m.id);
    dropped++;
  }
  return dropped;
}

/** @deprecated kept for callers that pass the new rows; coverage now comes from the account's statements. */
export async function dropMirrorsDisprovedByRows(db: Db, accountId: string, _rows?: readonly Transaction[]): Promise<number> {
  return dropMirrorsDisprovedByStatements(db, accountId);
}

/**
 * When an account's own statement finally arrives, its rows replace the counterparts that were
 * created for it: a mirror row with the same amount and direction within the match window
 * hands its transfer link to the real row and is deleted. Returns how many were replaced.
 */
export async function replaceMirrorsWithRows(db: Db, accountId: string, rows: readonly Transaction[], maxDays: number = MIRROR_COUNTERPART_DAYS): Promise<number> {
  const mirrors = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0 })).rows.filter((t) => !!(t.raw as Record<string, unknown> | null)?.mirrorOf);
  if (mirrors.length === 0) return takeBillsFromOtherCards(db, accountId, rows, maxDays);
  // a card's own spend row is money out of the card, like a withdrawal is out of a bank
  const isDebitLeg = (t: Transaction) => isOutflowLeg(t) || t.type === "CARD_SPEND";
  // same direction (a card's own row is CARD_PAYMENT where the mirror said DEPOSIT), same money, within the window a mirror
  // would have been refused for; every pair, nearest-dated first, then by content, each side used once (not file order)
  const pairs: { real: Transaction; mirror: Transaction; gap: number }[] = [];
  for (const real of rows) {
    if ((real.raw as Record<string, unknown> | null)?.mirrorOf) continue;
    if (!(isInflowLeg(real) || isDebitLeg(real))) continue;
    const d = dayNumber(real.tradeDate);
    const inflow = isInflowLeg(real);
    for (const m of mirrors) {
      const gap = Math.abs(dayNumber(m.tradeDate) - d);
      if (isInflowLeg(m) === inflow && isDebitLeg(m) === !inflow && m.currency === real.currency && m.amount.eq(real.amount) && gap <= maxDays) pairs.push({ real, mirror: m, gap });
    }
  }
  const key = (t: Transaction) => `${t.tradeDate}|${t.type}|${t.amount.toFixed()}|${t.narration ?? ""}|${t.sourceRowHash ?? ""}|${t.id}`;
  pairs.sort((a, b) => a.gap - b.gap || key(a.mirror).localeCompare(key(b.mirror)) || key(a.real).localeCompare(key(b.real)));
  let replaced = 0;
  const used = new Set<string>();
  for (const { real, mirror } of pairs) {
    if (used.has(real.id) || used.has(mirror.id)) continue;
    used.add(real.id);
    used.add(mirror.id);
    const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, mirror.id), eq(transferLinks.inTxnId, mirror.id)));
    if (link) {
      const other = link.outTxnId === mirror.id ? link.inTxnId : link.outTxnId;
      await unlinkTransfer(db, link.id);
      await confirmTransfer(db, { ...(link.outTxnId === mirror.id ? { fromTxnId: real.id, toTxnId: other } : { fromTxnId: other, toTxnId: real.id }), madeBy: "app", note: HANDOVER_LINK_NOTE });
    }
    await repo.deleteTransaction(db, mirror.id);
    await resizeAdjustments(db, accountId, mirror.tradeDate < real.tradeDate ? mirror.tradeDate : real.tradeDate);
    replaced++;
  }
  return replaced + (await takeBillsFromOtherCards(db, accountId, rows.filter((r) => !used.has(r.id)), maxDays));
}

/**
 * A bill the app placed on another card by what that card owed, which this card's own statement now shows paid:
 * the statement's line is the debit's other side, and the created one was a wrong guess. For each of this card's lines that
 * say its bill was paid and are linked to nothing: a created other side of the same sum on another card within the window,
 * whose bank line could as well be this card's (it names this card, or it goes to a service that pays card bills and names no
 * account; never when it prints the other card's own number), hands its link to the line, is deleted, and that card's opening
 * and adjustment lines are sized again. Where the bank paid less than the line by the service's cashback the created
 * side is only taken away, and the pair is found by the cashback rule itself. Not when a debit linked to nothing could be this line's.
 */
async function takeBillsFromOtherCards(db: Db, accountId: string, rows: readonly Transaction[], maxDays: number): Promise<number> {
  const mirrorOf = (t: Transaction) => (t.raw as Record<string, unknown> | null)?.mirrorOf;
  const reals = rows.filter((r) => !mirrorOf(r) && r.type === "CARD_PAYMENT" && isInflowLeg(r) && isCardBillPaid(r.narration));
  if (reals.length === 0) return 0;
  const accounts = await repo.listAccounts(db);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const account = accountById.get(accountId);
  if (account?.type !== "credit_card") return 0;
  const all = await repo.allTransactions(db);
  const byId = new Map(all.map((t) => [t.id, t]));
  const links = await db.select().from(transferLinks);
  const linkOf = new Map<string, TransferLink>();
  for (const l of links) {
    linkOf.set(l.outTxnId, l);
    linkOf.set(l.inTxnId, l);
  }
  const namesNobody = (t: Transaction) => !accounts.some((o) => o.id !== t.accountId && tookMoneyOn(o, t.tradeDate) && narrationNamesAccount(t.narration, o));
  const couldPayThisCard = (t: Transaction) => narrationNamesAccount(t.narration, account) || (paysCardBills(t.narration) && namesNobody(t));
  /** The bank's sum is the line's, or short of it by no more than a service's cashback. */
  const sameBill = (bank: Transaction, line: Transaction): "same" | "cashback" | null => {
    if (bank.currency !== line.currency) return null;
    if (bank.amount.eq(line.amount)) return "same";
    const short = line.amount.minus(bank.amount);
    return short.gt(0) && short.lte(line.amount.times(BILL_CASHBACK_MAX_PCT).div(100)) && paysCardBills(bank.narration) ? "cashback" : null;
  };
  const fromBank = (t: Transaction) => isOutflowLeg(t) && accountById.get(t.accountId)?.type !== "credit_card";
  const pairs: { real: Transaction; mirror: Transaction; source: Transaction; link: TransferLink; kind: "same" | "cashback"; gap: number }[] = [];
  for (const real of reals) {
    if (linkOf.has(real.id)) continue;
    const d = dayNumber(real.tradeDate);
    const within = (t: Transaction) => Math.abs(dayNumber(t.tradeDate) - d) <= maxDays;
    // a debit of this sum paired with nothing may be the line's own: the pairing rules say, and no guess is undone for it
    if (all.some((x) => !linkOf.has(x.id) && x.flowClass === null && fromBank(x) && within(x) && sameBill(x, real) !== null && couldPayThisCard(x))) continue;
    for (const m of all) {
      const sourceId = mirrorOf(m);
      const other = accountById.get(m.accountId);
      if (typeof sourceId !== "string" || m.accountId === accountId || other?.type !== "credit_card" || !isInflowLeg(m) || !within(m)) continue;
      const source = byId.get(sourceId);
      const link = linkOf.get(m.id);
      if (!source || !link || !fromBank(source) || (link.outTxnId !== source.id && link.inTxnId !== source.id)) continue;
      const kind = sameBill(source, real);
      if (kind === null || !couldPayThisCard(source)) continue;
      // a line that prints the other card's number is that card's bill, whatever this card's statement shows of the same sum
      if (paysCardByNumber(source.narration, other) && !paysCardByNumber(source.narration, account)) continue;
      pairs.push({ real, mirror: m, source, link, kind, gap: Math.abs(dayNumber(m.tradeDate) - d) });
    }
  }
  const key = (t: Transaction) => `${t.tradeDate}|${t.type}|${t.amount.toFixed()}|${t.narration ?? ""}|${t.sourceRowHash ?? ""}|${t.id}`;
  pairs.sort((a, b) => a.gap - b.gap || (a.kind === b.kind ? 0 : a.kind === "same" ? -1 : 1) || key(a.mirror).localeCompare(key(b.mirror)) || key(a.real).localeCompare(key(b.real)));
  let taken = 0;
  const used = new Set<string>();
  for (const { real, mirror, source, link, kind } of pairs) {
    if (used.has(real.id) || used.has(mirror.id)) continue;
    used.add(real.id);
    used.add(mirror.id);
    await unlinkTransfer(db, link.id);
    if (kind === "same") await confirmTransfer(db, { fromTxnId: source.id, toTxnId: real.id, madeBy: "app", note: HANDOVER_LINK_NOTE });
    await repo.deleteTransaction(db, mirror.id);
    await resizeAdjustments(db, mirror.accountId, mirror.tradeDate);
    taken++;
  }
  return taken;
}

/**
 * A payment that came straight back into the same account (a failed UPI or IMPS reversed within three days, the credit carrying
 * the payment's reference number) moved no money: both rows are internal, neither spending nor income. Only the
 * reference number is evidence enough here; a refund days later from the same merchant is income or a transfer, not this.
 * Returns how many pairs were marked.
 */
export async function classifyReversals(db: Db): Promise<number> {
  const [accounts, txns, links] = await Promise.all([repo.listAccounts(db), repo.allTransactions(db), db.select({ id: transferLinks.id, outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks)]);
  const linkOf = new Map<string, { id: string; other: string }>();
  for (const l of links) {
    linkOf.set(l.outTxnId, { id: l.id, other: l.inTxnId });
    linkOf.set(l.inTxnId, { id: l.id, other: l.outTxnId });
  }
  const byId = new Map(txns.map((t) => [t.id, t]));
  const cashAccounts = new Set(accounts.filter((a) => a.type === "bank" || a.type === "credit_card").map((a) => a.id));
  const used = new Set<string>();
  let marked = 0;
  // a payment linked only to an other side the app created for it (Create all ran before its reversal arrived with the next
  // statement) is still open to this rule: the created side goes with the link
  const mirrorOnly = (t: Transaction) => {
    const l = linkOf.get(t.id);
    return l !== undefined && typeof (byId.get(l.other)?.raw as Record<string, unknown> | null)?.mirrorOf === "string";
  };
  const open = (t: Transaction, allowMirror: boolean) =>
    cashAccounts.has(t.accountId) && t.instrumentId === null && (t.flowClass === null || (allowMirror && mirrorOnly(t))) && (!linkOf.has(t.id) || (allowMirror && mirrorOnly(t))) && !used.has(t.id);
  const outflow = (t: Transaction) => isOutflowLeg(t) || t.type === "CARD_SPEND";
  const inflow = (t: Transaction) => isInflowLeg(t);
  for (const t of txns) {
    if (!open(t, true) || !outflow(t)) continue;
    const refs = paymentRefs(t.narration);
    if (refs.length === 0) continue;
    const d = dayNumber(t.tradeDate);
    const back = txns.find((x) => x.id !== t.id && x.accountId === t.accountId && open(x, false) && inflow(x) && x.amount.eq(t.amount) && x.currency === t.currency && dayNumber(x.tradeDate) >= d && dayNumber(x.tradeDate) - d <= 3 && paymentRefs(x.narration).some((r) => refs.includes(r)));
    if (!back) continue;
    if (mirrorOnly(t)) {
      const l = linkOf.get(t.id)!;
      const mirror = byId.get(l.other)!;
      await unlinkTransfer(db, l.id);
      await repo.deleteTransaction(db, mirror.id);
      await resizeAdjustments(db, mirror.accountId, mirror.tradeDate);
    }
    await db.update(transactions).set({ flowClass: "internal" }).where(inArray(transactions.id, [t.id, back.id]));
    used.add(t.id).add(back.id);
    marked++;
  }
  return marked;
}

/**
 * A payment from a bank or card to a bond or deposit platform whose holding arrived there for it (purchases arrive in kind)
 * is linked to that arrival, so the money is moved, not spent. The payment names the platform (one of its accounts, or
 * several: the arrival says which); the holding arrives within MIRROR_COUNTERPART_DAYS, for the amount or within 1% of it (a bond
 * bought between coupons arrives at its price, the payment carries the interest accrued since). Each arrival takes one payment:
 * the nearest in amount, then in time; two equally near are not the app's to choose. Returns how many were linked.
 */
export async function linkInKindPurchases(db: Db): Promise<number> {
  const [accounts, txns, links, declined, rejected] = await Promise.all([repo.listAccounts(db), repo.allTransactions(db), db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks), listDeclined(db), listRejectedPairs(db)]);
  // a pair the user unlinked or said is not a transfer is not linked again
  const refused = new Set([...declined.pairs, ...rejected].map(([a, b]) => pairKey(a, b)));
  const taken = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const platforms = accounts.filter((a) => IN_KIND_PLATFORM_TYPES.has(a.type));
  if (platforms.length === 0) return 0;
  let linked = 0;
  const payments = txns
    .filter((t) => !taken.has(t.id) && t.flowClass === null && t.instrumentId === null && (isOutflowLeg(t) || t.type === "CARD_SPEND") && (byId.get(t.accountId)?.type === "bank" || byId.get(t.accountId)?.type === "credit_card"))
    .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.id.localeCompare(b.id));
  for (const t of payments) {
    const named = platforms.filter((o) => o.currency === t.currency && tookMoneyOn(o, t.tradeDate) && narrationNamesAccount(t.narration, o));
    if (named.length === 0) continue;
    const d = dayNumber(t.tradeDate);
    // a payment that came straight back (a failed UPI reversed: the credit carries its reference, names the place or says so) bought nothing
    const refs = new Set(paymentRefs(t.narration));
    const reversed = txns.some((x) => x.id !== t.id && x.accountId === t.accountId && !taken.has(x.id) && isInflowLeg(x) && x.amount.eq(t.amount) && x.currency === t.currency && Math.abs(dayNumber(x.tradeDate) - d) <= 3 && (paymentRefs(x.narration).some((r) => refs.has(r)) || named.some((o) => narrationNamesAccount(x.narration, o)) || REVERSAL_RE.test(x.narration ?? "")));
    if (reversed) continue;
    const fits = txns
      .filter((x) => !taken.has(x.id) && named.some((o) => o.id === x.accountId) && arrivesInKind(x) && x.currency === t.currency && Math.abs(dayNumber(x.tradeDate) - d) <= MIRROR_COUNTERPART_DAYS && x.amount.minus(t.amount).abs().lte(t.amount.times("0.01")) && !refused.has(pairKey(rowIdentity(t), rowIdentity(x))))
      .map((x) => ({ x, off: x.amount.minus(t.amount).abs(), gap: Math.abs(dayNumber(x.tradeDate) - d) }))
      .sort((a, b) => a.off.comparedTo(b.off) || a.gap - b.gap);
    const best = fits[0];
    if (!best) continue;
    const second = fits[1];
    if (second && second.off.eq(best.off) && second.gap === best.gap) continue;
    await confirmTransfer(db, { fromTxnId: t.id, toTxnId: best.x.id, madeBy: "app", note: IN_KIND_LINK_NOTE });
    taken.add(t.id).add(best.x.id);
    linked++;
  }
  // a payment through a gateway prints the gateway's name, not the platform's: an amount that is not a round sum, the same
  // to the paisa within ONLY_AMOUNT_DAYS, one payment and one arrival having it, and the payment naming no account of the owner's
  const near = (x: Transaction, t: Transaction) => x.currency === t.currency && x.amount.eq(t.amount) && Math.abs(dayNumber(x.tradeDate) - dayNumber(t.tradeDate)) <= ONLY_AMOUNT_DAYS;
  const arrivals = txns.filter((x) => !taken.has(x.id) && arrivesInKind(x) && platforms.some((o) => o.id === x.accountId && tookMoneyOn(o, x.tradeDate)) && !x.amount.mod(100).isZero());
  for (const x of arrivals) {
    const paid = payments.filter((t) => !taken.has(t.id) && near(x, t));
    const t = paid[0];
    if (paid.length !== 1 || !t || arrivals.some((y) => y.id !== x.id && !taken.has(y.id) && near(y, t))) continue;
    if (accounts.some((o) => o.id !== t.accountId && narrationNamesAccount(t.narration, o)) || refused.has(pairKey(rowIdentity(t), rowIdentity(x)))) continue;
    if (txns.some((y) => y.id !== t.id && y.accountId === t.accountId && isInflowLeg(y) && near(y, t))) continue;
    await confirmTransfer(db, { fromTxnId: t.id, toTxnId: x.id, madeBy: "app", note: IN_KIND_LINK_NOTE });
    taken.add(t.id).add(x.id);
    linked++;
  }
  return linked;
}

/** What the other side of `leg` in `to` reads, or null when none can stand there: a different currency, or no money leg. */
function otherSideOf(leg: Transaction, to: Account) {
  if (!(isOutflowLeg(leg) || isInflowLeg(leg)) || to.id === leg.accountId) return null;
  // money sent abroad arrives as the currency the bank bought: the printed amount, at the printed rate
  const remitted = isOutflowLeg(leg) ? remittanceOf(leg) : null;
  const abroad = remitted !== null && remitted.currency === to.currency && to.currency !== leg.currency ? remitted : null;
  if (to.currency !== leg.currency && !abroad) return null;
  const outgoing = isOutflowLeg(leg);
  // a card's inflow is a payment and its outflow a spend; a bank's or broker's are deposits and withdrawals
  const liability = LIABILITY_ACCOUNT_TYPES.has(to.type);
  const type: Transaction["type"] = outgoing ? (liability ? "CARD_PAYMENT" : "DEPOSIT") : liability ? "CARD_SPEND" : "WITHDRAWAL";
  return {
    type,
    tradeDate: leg.tradeDate,
    amount: abroad ? abroad.amount : leg.amount,
    fees: ZERO,
    taxes: ZERO,
    currency: abroad ? abroad.currency : leg.currency,
    ...(abroad && leg.currency === "INR" ? { fxRateToInr: abroad.rate } : {}),
    narration: abroad ? remittanceNarration(abroad) : `Other side of: ${leg.narration ?? leg.type}`,
    notes: abroad ? "Created from the bank's outward remittance, on your word that it went here." : "Created from the other account's statement; the counterpart statement was not imported.",
    raw: { mirrorOf: leg.id, ...(abroad ? { remittance: { fxRate: abroad.rate.toFixed(), amountHome: leg.amount.toFixed(), homeCurrency: leg.currency } } : {}) },
  };
}

/** Write the counterpart leg in `toAccountId` and link the pair; the new row says what it mirrors. */
export async function mirrorTransfer(db: Db, legId: string, toAccountId: string, extra: { madeBy: "app" | "you"; paysForFunds?: boolean }): Promise<TransferLink> {
  const leg = await repo.getTransaction(db, legId);
  if (!leg) throw new Error(t("transfers.errors.otherSideTransactionMissing"));
  const to = (await repo.listAccounts(db)).find((a) => a.id === toAccountId);
  if (!to) throw new Error(t("transfers.errors.otherSideAccountMissing"));
  const side = otherSideOf(leg, to);
  if (!side) throw new Error(t("transfers.errors.otherSideCurrency", { account: `${to.institution} · ${to.name}`, accountCurrency: to.currency, currency: leg.currency }));
  // checked before the counterpart is written, so a refusal leaves no row behind
  const [taken] = await db.select({ id: transferLinks.id }).from(transferLinks).where(or(eq(transferLinks.outTxnId, leg.id), eq(transferLinks.inTxnId, leg.id)));
  if (taken) throw new Error(t("transfers.errors.otherSideAlreadyLinked"));
  const counterpart = await repo.createTransaction(db, { ...side, accountId: to.id, instrumentId: null, quantity: null, price: null, raw: { ...side.raw, ...(extra.paysForFunds ? { paysForFunds: true } : {}) } });
  // a statement gap's adjustment or a closing write-off after it was sized without this row: sized again, so the
  // account still reaches its statement's balance
  await resizeAdjustments(db, to.id, leg.tradeDate);
  const pair = isOutflowLeg(leg) ? { fromTxnId: leg.id, toTxnId: counterpart.id } : { fromTxnId: counterpart.id, toTxnId: leg.id };
  return confirmTransfer(db, { ...pair, madeBy: extra.madeBy, ...(extra.madeBy === "you" ? { note: PLACED_BY_YOU_NOTE } : {}) });
}

/** The fields of a created side the user may have changed on it since: kept when it is written again. */
const OWN_FIELDS = ["type", "tradeDate", "amount", "fees", "taxes", "fxRateToInr", "narration", "notes"] as const;
const isDec = (x: unknown): x is Dec => x !== null && typeof x === "object";
const sameField = (a: unknown, b: unknown): boolean => (isDec(a) && isDec(b) ? a.eq(b) : (a ?? null) === (b ?? null));

/**
 * A row by hand changed (`after`) or deleted (null): what stands on it as a transfer follows, at once and as a replay of the
 * same decisions would leave it.
 * - The other side the app created for it is taken away and written again for the row as it is now: where the user chose
 *   its account, there; where the app did, in the same account too (closed since, or not), unless the narration or the row's own
 *   account changed: then wherever today's rule puts it, if anywhere (a narration that no longer names the account creates
 *   nothing). What the user changed on the created row itself stays. With the row deleted, or said to be income
 *   or spending, it goes.
 * - A link to a row of its own that the user had looked at and kept is judged again: they kept another sum, day or account.
 * Returns the accounts whose created side changed, for what stands on their cash.
 */
export async function afterLegChanged(db: Db, before: Transaction, after: Transaction | null): Promise<string[]> {
  const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, before.id), eq(transferLinks.inTxnId, before.id)));
  const other = link ? await repo.getTransaction(db, link.outTxnId === before.id ? link.inTxnId : link.outTxnId) : undefined;
  if (!link || !other) return [];
  const moneyChanged = !after || !after.amount.eq(before.amount) || (["currency", "type", "accountId", "instrumentId", "tradeDate"] as const).some((k) => after[k] !== before[k]);
  if (!isCreatedSide(other)) {
    if (!after || !moneyChanged) return [];
    // by what the row was called before: moved to another account it has another identity
    const was = (id: string) => rowIdentity(id === before.id ? before : other);
    await changePairs(db, KEPT_SETTINGS_KEY, [was(link.outTxnId), was(link.inTxnId)], false);
    // both sides in one account now: nothing moved between accounts
    if (after.accountId === other.accountId) await unlinkTransfer(db, link.id);
    return [];
  }
  if (after && !moneyChanged && after.narration === before.narration && after.flowClass === "internal") return [];
  const accountById = new Map((await repo.listAccounts(db)).map((a) => [a.id, a]));
  const place = accountById.get(other.accountId);
  const written = place ? otherSideOf(before, place) : null;
  const byApp = linkMadeBy(link, true) === "app";
  await unlinkTransfer(db, link.id);
  // read without its link: a rate it only took from the linked bank row went with it, one the user set is still there
  const alone = (await repo.getTransaction(db, other.id)) ?? other;
  const own: Partial<Transaction> = written ? Object.fromEntries(OWN_FIELDS.filter((k) => !sameField(alone[k], (written as Partial<Transaction>)[k])).map((k) => [k, alone[k]])) : {};
  await repo.deleteTransaction(db, other.id);
  await resizeAdjustments(db, other.accountId, other.tradeDate);
  const touched = new Set([other.accountId]);
  // the user's word on the row itself: income or spending, not a transfer
  if (!after || (after.flowClass !== null && after.flowClass !== "internal")) return [...touched];
  // where the money went is asked again only when what said it changed
  const ask = byApp && (after.narration !== before.narration || after.accountId !== before.accountId);
  const offered = ask ? (await suggestMirrors(db)).find((m) => m.leg.id === after.id) : undefined;
  const to = ask ? offered?.toAccount : place;
  const side = to ? otherSideOf(after, to) : null;
  if (!to || !side) return [...touched];
  // money that now moves the other way: the type given to it was about the way it moved then
  if (side.type !== written?.type) delete own.type;
  const paysForFunds = ask ? offered?.paysForFunds === true : (other.raw as Record<string, unknown>).paysForFunds === true;
  const made = await mirrorTransfer(db, after.id, to.id, { madeBy: byApp ? "app" : "you", paysForFunds });
  touched.add(to.id);
  if (to.id === other.accountId && Object.keys(own).length > 0) {
    await repo.updateTransaction(db, made.outTxnId === after.id ? made.inTxnId : made.outTxnId, own);
    await resizeAdjustments(db, to.id, other.tradeDate < after.tradeDate ? other.tradeDate : after.tradeDate);
  }
  return [...touched];
}

/** What the user said before about transfers, as `transferState` reads it. */
export async function transferMemories(db: Db, txns: readonly Transaction[]): Promise<TransferMemories> {
  const [kept, rejected, declined] = await Promise.all([listKeptPairs(db), listRejectedPairs(db), listDeclined(db)]);
  const accountOf = new Map(txns.map((x) => [rowIdentity(x), x.accountId]));
  const notIn = new Map<string, Set<string>>();
  const say = (row: string, accountId: string | undefined) => {
    if (accountId === undefined) return;
    const set = notIn.get(row);
    if (set) set.add(accountId);
    else notIn.set(row, new Set([accountId]));
  };
  for (const [a, b] of [...rejected, ...declined.pairs]) {
    say(a, accountOf.get(b));
    say(b, accountOf.get(a));
  }
  for (const [leg, accountId] of declined.mirrors) say(leg, accountId);
  return { kept: new Set(kept.map(([a, b]) => pairKey(a, b))), notIn };
}

/**
 * "Create all" on the Transfers page: the other side of every one-sided transfer. It confirms no suggestion: a leg that
 * has a candidate partner anywhere, at any score, is not a mirror candidate, so pairs below the auto-confirm score stay in
 * the review queue.
 */
export async function mirrorAll(db: Db, opts: SuggestOptions = {}): Promise<number> {
  const ms = await suggestMirrors(db, opts);
  for (const m of ms) await mirrorTransfer(db, m.leg.id, m.toAccount.id, { madeBy: "app", ...(m.paysForFunds ? { paysForFunds: true } : {}) });
  return ms.length;
}

export interface ConfirmTransferInput {
  fromTxnId: string;
  toTxnId: string;
  /** Free text stored on the link itself. */
  note?: string;
  /** Who says it is a transfer: a rule of the app's (stored as confidence "high"), or the user ("manual"). */
  madeBy: "app" | "you";
  /** The user looked at this pair and linked it (one-by-one Confirm, Link manually): it is never listed as doubtful. */
  reviewed?: boolean;
}

/** Write a transfer_links row and mark both legs `flowClass = "internal"` so they drop out of income/outflow. */
export async function confirmTransfer(db: Db, input: ConfirmTransferInput): Promise<TransferLink> {
  if (input.fromTxnId === input.toTxnId) throw new Error(t("transfers.errors.linkSameTransaction"));
  const [from, to] = await Promise.all([repo.getTransaction(db, input.fromTxnId), repo.getTransaction(db, input.toTxnId)]);
  if (!from) throw new Error(t("transfers.errors.linkFromMissing"));
  if (!to) throw new Error(t("transfers.errors.linkToMissing"));
  if (from.accountId === to.accountId) throw new Error(t("transfers.errors.linkSameAccount"));

  const existing = await db
    .select({ id: transferLinks.id })
    .from(transferLinks)
    .where(
      or(
        inArray(transferLinks.outTxnId, [from.id, to.id]),
        inArray(transferLinks.inTxnId, [from.id, to.id]),
      ),
    );
  if (existing.length > 0) throw new Error(t("transfers.errors.linkAlreadyLinked"));

  const id = repo.newId();
  const now = nowIso();
  await db.insert(transferLinks).values({
    id,
    outTxnId: from.id,
    inTxnId: to.id,
    confidence: input.madeBy === "you" ? "manual" : "high",
    confirmed: true,
    note: input.note?.trim() ? input.note.trim() : null,
    createdAt: now,
  });
  await db.update(transactions).set({ flowClass: "internal" }).where(inArray(transactions.id, [from.id, to.id]));
  // A confirmed link supersedes any earlier rejection of the same pair.
  await unrejectSuggestion(db, from.id, to.id);
  if (input.reviewed) await rememberKept(db, from.id, to.id);
  // a leg linked by a shared reference to a bank row that prints its rate takes that rate
  await deriveLinkedRates(db, [from.id, to.id]);
  return (await db.query.transferLinks.findFirst({ where: eq(transferLinks.id, id) }))!;
}

/** The kept links, as row identities (`rowIdentity`). */
export async function listKeptPairs(db: Db): Promise<RejectedPair[]> {
  return readPairs(db, KEPT_SETTINGS_KEY);
}

/** Whether the user kept this link (its legs by identity). */
export async function isKeptLink(db: Db, link: { outTxnId: string; inTxnId: string }): Promise<boolean> {
  const [a, b] = await identityPair(db, [link.outTxnId, link.inTxnId]);
  return (await listKeptPairs(db)).some(([f, t]) => f === a && t === b);
}

async function rememberKept(db: Db, fromTxnId: string, toTxnId: string): Promise<void> {
  await changePairs(db, KEPT_SETTINGS_KEY, [fromTxnId, toTxnId], true);
}

/** The user has looked at a doubtful link and says it is a transfer between their accounts: it stays and is not listed again. */
export async function keepTransferLink(db: Db, linkId: string): Promise<void> {
  const link = await db.query.transferLinks.findFirst({ where: eq(transferLinks.id, linkId) });
  if (!link) return;
  const [o, i] = await Promise.all([repo.getTransaction(db, link.outTxnId), repo.getTransaction(db, link.inTxnId)]);
  // a payment and the holding that arrived for it face each other as money leaving and arriving do
  const boughtInKind = o && i && (isOutflowLeg(o) || o.type === "CARD_SPEND") && arrivesInKind(i);
  if (o && i && !legsFaceEachOther(o, i) && !boughtInKind) throw new Error(t("transfers.errors.keepSameDirection"));
  await rememberKept(db, link.outTxnId, link.inTxnId);
}

/** Forget that the user kept a link: its legs have changed since they looked, so it is judged again. */
export async function forgetKeptLink(db: Db, linkId: string): Promise<void> {
  const link = await db.query.transferLinks.findFirst({ where: eq(transferLinks.id, linkId) });
  if (!link) return;
  await changePairs(db, KEPT_SETTINGS_KEY, [link.outTxnId, link.inTxnId], false);
}

/**
 * Why a link with a locker's companion row no longer balances, or nothing when it does: the two legs carry different
 * amounts or currencies, or the companion now moves money the other way (its purchase became a sale).
 */
/** A transfer's legs: money leaving one account and arriving in the other. */
const legsFaceEachOther = (o: Transaction, i: Transaction): boolean => isOutflowLeg(o) && isInflowLeg(i);

/**
 * Notes of the links a rule makes between two statement rows on evidence of its own (who the bank's row names, a charge the
 * payment carries), which the general score for a transfer does not see: such a link is doubted only when its two legs stop
 * carrying the same money.
 */
export const PENSION_LINK_NOTE = "pension contribution paid by the bank";
const EVIDENCE_LINK_NOTES: ReadonlySet<string> = new Set([PENSION_LINK_NOTE]);
/** The note of a payment linked to the holding that arrived on a platform for it; links already made carry this text. */
export const IN_KIND_LINK_NOTE = "bought on the platform: the holding arrived for this payment";

/** Why a payment's link to the holding that arrived for it no longer fits the rule that made it, or nothing when it does. */
function inKindLinkMismatch(o: Transaction, i: Transaction, toAccount: Account): string[] {
  const reasons: string[] = [];
  if (!(isOutflowLeg(o) || o.type === "CARD_SPEND") || !arrivesInKind(i)) return [t("transfers.reasons.holdingLinkBroken")];
  if (o.currency !== i.currency) return [t("transfers.reasons.differentCurrencies", { from: o.currency, to: i.currency })];
  const gap = Math.abs(dayNumber(i.tradeDate) - dayNumber(o.tradeDate));
  // the rule's second part ties a payment through a gateway by its sum alone: not a round one, the same to the paisa, within days
  const bySum = o.amount.eq(i.amount) && !i.amount.mod(100).isZero() && gap <= ONLY_AMOUNT_DAYS;
  if (!bySum && !narrationNamesAccount(o.narration, toAccount)) reasons.push(t("transfers.reasons.paymentDoesNotName", { institution: toAccount.institution }));
  if (gap > MIRROR_COUNTERPART_DAYS) reasons.push(t("transfers.reasons.tooFarApart", { count: gap, max: MIRROR_COUNTERPART_DAYS }));
  if (i.amount.minus(o.amount).abs().gt(o.amount.times("0.01"))) reasons.push(t("transfers.reasons.holdingAmounts", { paid: money(o.amount, o.currency), arrived: money(i.amount, i.currency) }));
  return reasons;
}

/** Why a link an account's own row took over no longer fits the rule for created other sides, or nothing when it does. */
function handoverLinkMismatch(o: Transaction, i: Transaction): string[] {
  if (!(isOutflowLeg(o) || o.type === "CARD_SPEND") || !isInflowLeg(i)) return [t("transfers.reasons.sameDirection")];
  if (o.currency !== i.currency) return [t("transfers.reasons.differentCurrencies", { from: o.currency, to: i.currency })];
  const reasons: string[] = [];
  if (!o.amount.eq(i.amount)) reasons.push(t("transfers.reasons.amounts", { left: money(o.amount, o.currency), arrived: money(i.amount, i.currency) }));
  const gap = Math.abs(dayNumber(i.tradeDate) - dayNumber(o.tradeDate));
  if (gap > MIRROR_COUNTERPART_DAYS) reasons.push(t("transfers.reasons.tooFarApart", { count: gap, max: MIRROR_COUNTERPART_DAYS }));
  return reasons;
}

/** Two linked transactions of different amounts: what left, what arrived, and what the difference counts as meanwhile. */
const amountsWhileLinked = (o: Transaction, i: Transaction): string =>
  t("transfers.reasons.amountsWhileLinked", { left: money(o.amount, o.currency), arrived: money(i.amount, i.currency), difference: money(o.amount.minus(i.amount).abs(), o.currency) });

export function companionLinkMismatch(o: Transaction, i: Transaction): string[] {
  const reasons: string[] = [];
  if (!legsFaceEachOther(o, i)) reasons.push(t("transfers.reasons.lockerReversed"));
  if (o.currency !== i.currency) reasons.push(t("transfers.reasons.differentCurrencies", { from: o.currency, to: i.currency }));
  else if (!o.amount.eq(i.amount)) reasons.push(amountsWhileLinked(o, i));
  return reasons;
}

export interface DoubtfulLink {
  link: TransferLink;
  out: Transaction;
  in: Transaction;
  fromAccount: Account;
  toAccount: Account;
  /** Today's score of the pair (0 when a rule says it is not a transfer). */
  score: number;
  reasons: string[];
  /** An unlinked leg that fits one side of the link better, when there is one. */
  better: { leg: Transaction; account: Account; score: number } | null;
  /** False when the link cannot be a transfer whatever the user says (both legs move money out, or both in): Unlink only. */
  keepable: boolean;
}

/**
 * Linked transfers between two statement rows that today's rules would not confirm on their own (score below
 * AUTO_CONFIRM_SCORE): a refund, a merchant payment, a payment to somebody else's account at another bank, two different
 * parties — or simply nothing in the narrations that ties them. Created counterparts, rows written by the app or by
 * hand, and pairs the user linked or kept after looking at them are not second-guessed; a link with a locker's companion row
 * is listed only when its legs stopped carrying the same money. Each comes with an unlinked leg that
 * fits better, if any (an IMPS to one bank linked to a credit in another while the credit in the first sat unlinked).
 */
const isCashlessCompanion = (t: Transaction): boolean => typeof (t.raw as Record<string, unknown> | null)?.cashless === "string";

export async function doubtfulTransferLinks(db: Db): Promise<DoubtfulLink[]> {
  const [accounts, txns, fxRates, links, kept] = await Promise.all([repo.listAccounts(db), repo.allTransactions(db), repo.allFxRates(db), db.select().from(transferLinks), listKeptPairs(db)]);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const txnById = new Map(txns.map((t) => [t.id, t]));
  const fx = new FxIndex(fxRates);
  const keptKeys = new Set(kept.map(([f, t]) => pairKey(f, t)));
  const linked = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
  const fromStatement = (t: Transaction) => t.importBatchId !== null && !(t.raw as Record<string, unknown> | null)?.mirrorOf && !(t.raw as Record<string, unknown> | null)?.redeems;
  const free = txns.filter((t) => !linked.has(t.id) && t.flowClass !== "internal" && accountById.has(t.accountId));
  const byDate = (legs: Transaction[]) => {
    const m = new Map<IsoDate, Transaction[]>();
    for (const t of legs) m.set(t.tradeDate, [...(m.get(t.tradeDate) ?? []), t]);
    return m;
  };
  const freeIns = byDate(free.filter(isInflowLeg));
  const freeOuts = byDate(free.filter(isOutflowLeg));
  const opts = { maxDays: DEFAULT_MAX_DAYS, fxTolerancePct: DEFAULT_FX_TOLERANCE_PCT };
  const near = (index: Map<IsoDate, Transaction[]>, date: IsoDate) => {
    const legs: Transaction[] = [];
    for (let d = -opts.maxDays; d <= opts.maxDays; d++) legs.push(...(index.get(d === 0 ? date : addDays(date, d)) ?? []));
    return legs;
  };
  const out: DoubtfulLink[] = [];
  for (const link of links) {
    const o = txnById.get(link.outTxnId);
    const i = txnById.get(link.inTxnId);
    if (!o || !i || keptKeys.has(pairKey(rowIdentity(o), rowIdentity(i)))) continue;
    // a link with a locker's companion is listed when its two legs no longer carry the same money: the purchase was
    // corrected after the link was made, by hand or by the app
    if (isCashlessCompanion(o) || isCashlessCompanion(i)) {
      const reasons = companionLinkMismatch(o, i);
      const fromAccount = accountById.get(o.accountId);
      const toAccount = accountById.get(i.accountId);
      if (reasons.length > 0 && fromAccount && toAccount) out.push({ link, out: o, in: i, fromAccount, toAccount, score: 0, reasons, better: null, keepable: legsFaceEachOther(o, i) });
      continue;
    }
    if (link.note !== null && EVIDENCE_LINK_NOTES.has(link.note)) {
      const fromAccount = accountById.get(o.accountId);
      const toAccount = accountById.get(i.accountId);
      const reasons = o.currency === i.currency && !o.amount.eq(i.amount) ? [amountsWhileLinked(o, i)] : [];
      if (reasons.length > 0 && fromAccount && toAccount) out.push({ link, out: o, in: i, fromAccount, toAccount, score: 0, reasons, better: null, keepable: legsFaceEachOther(o, i) });
      continue;
    }
    // a link the app made by a rule of its own (a holding bought on a platform; an account's own row taking over a
    // created other side) is judged by that rule, not by the general score whose three days it was never meant to meet
    if (link.note === IN_KIND_LINK_NOTE || link.note === HANDOVER_LINK_NOTE) {
      const fromAccount = accountById.get(o.accountId);
      const toAccount = accountById.get(i.accountId);
      if (!fromAccount || !toAccount) continue;
      const reasons = link.note === IN_KIND_LINK_NOTE ? inKindLinkMismatch(o, i, toAccount) : handoverLinkMismatch(o, i);
      const faces = (isOutflowLeg(o) || o.type === "CARD_SPEND") && (link.note === IN_KIND_LINK_NOTE ? arrivesInKind(i) : isInflowLeg(i));
      if (reasons.length > 0) out.push({ link, out: o, in: i, fromAccount, toAccount, score: 0, reasons, better: null, keepable: faces });
      continue;
    }
    if (!fromStatement(o) || !fromStatement(i)) continue;
    const fromAccount = accountById.get(o.accountId);
    const toAccount = accountById.get(i.accountId);
    if (!fromAccount || !toAccount) continue;
    const a = assessLink(o, i, fromAccount, toAccount, fx, opts);
    if (a.score >= AUTO_CONFIRM_SCORE) continue;
    let better: DoubtfulLink["better"] = null;
    const consider = (leg: Transaction, account: Account, score: number | undefined) => {
      if (score !== undefined && score > a.score + CLEAR_WIN_MARGIN && (!better || score > better.score)) better = { leg, account, score };
    };
    for (const c of near(freeIns, o.tradeDate)) if (c.accountId !== o.accountId) consider(c, accountById.get(c.accountId)!, scorePair(o, c, fromAccount, accountById.get(c.accountId)!, fx, opts)?.score);
    for (const c of near(freeOuts, i.tradeDate)) if (c.accountId !== i.accountId) consider(c, accountById.get(c.accountId)!, scorePair(c, i, accountById.get(c.accountId)!, toAccount, fx, opts)?.score);
    out.push({ link, out: o, in: i, fromAccount, toAccount, score: a.score, reasons: a.reasons, better, keepable: legsFaceEachOther(o, i) });
  }
  return out.sort((x, y) => y.out.amount.cmp(x.out.amount) || y.out.tradeDate.localeCompare(x.out.tradeDate));
}


/**
 * Remove a link. Both legs lose `flowClass = "internal"` (set to null, since the pre-link class is
 * not recorded); narration rules or the user can reclassify them.
 */
export async function unlinkTransfer(db: Db, linkId: string): Promise<void> {
  const link = await db.query.transferLinks.findFirst({ where: eq(transferLinks.id, linkId) });
  if (!link) return;
  await db.delete(transferLinks).where(eq(transferLinks.id, linkId));
  await db
    .update(transactions)
    .set({ flowClass: null })
    .where(and(inArray(transactions.id, [link.outTxnId, link.inTxnId]), eq(transactions.flowClass, "internal")));
  await deriveLinkedRates(db, [link.outTxnId, link.inTxnId]);
}

/** Where a leg keeps the rupee rate it took from its linked bank row (`printedRateFor`): the rate given and the row it came from. */
export const LINKED_RATE_KEY = "rateFromLink";

/**
 * The printed rate a linked leg takes from its bank row, derived: given while the link stands and the leg has no
 * rate of its own, followed when the bank's printed rate changes, taken back when the link goes. A rate the owner set (one that
 * differs from the rate given) is theirs: kept, and no longer followed. With `ids`, only those rows; else every row. Returns how
 * many rows changed.
 */
export async function deriveLinkedRates(db: Db, ids?: readonly string[]): Promise<number> {
  // a link made or undone touches two rows: those and their partners only, not the whole book
  const links = ids
    ? await db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks).where(or(inArray(transferLinks.outTxnId, [...ids]), inArray(transferLinks.inTxnId, [...ids])))
    : await db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks);
  const txns = ids ? (await db.select().from(transactions).where(inArray(transactions.id, [...new Set([...ids, ...links.flatMap((l) => [l.outTxnId, l.inTxnId])])]))) : await repo.allTransactions(db);
  const byId = new Map(txns.map((t) => [t.id, t]));
  const partner = new Map<string, { out: string; in: string }>();
  for (const l of links) {
    partner.set(l.outTxnId, { out: l.outTxnId, in: l.inTxnId });
    partner.set(l.inTxnId, { out: l.outTxnId, in: l.inTxnId });
  }
  let changed = 0;
  for (const t of ids ? ids.map((id) => byId.get(id)).filter((x): x is Transaction => !!x) : txns) {
    const raw = (t.raw as Record<string, unknown> | null) ?? {};
    const { [LINKED_RATE_KEY]: markRaw, ...rest } = raw;
    const mark = markRaw && typeof markRaw === "object" ? (markRaw as { rate?: unknown; of?: unknown }) : null;
    const p = partner.get(t.id);
    const o = p ? byId.get(p.out) : undefined;
    const i = p ? byId.get(p.in) : undefined;
    const want = o && i ? printedRateFor(o, i) : null;
    const rate = want && want.leg.id === t.id ? want.rate : null;
    const of = rate ? (want!.leg.id === o!.id ? i!.id : o!.id) : null;
    if (mark) {
      // changed by the owner since it was given: theirs now
      if (t.fxRateToInr?.toFixed() !== String(mark.rate)) {
        await repo.updateTransaction(db, t.id, { raw: rest });
      } else if (!rate) {
        await repo.updateTransaction(db, t.id, { fxRateToInr: null, raw: rest });
      } else if (rate.toFixed() !== String(mark.rate) || of !== mark.of) {
        await repo.updateTransaction(db, t.id, { fxRateToInr: rate, raw: { ...rest, [LINKED_RATE_KEY]: { rate: rate.toFixed(), of } } });
      } else continue;
      changed++;
    } else if (rate && t.fxRateToInr === null) {
      await repo.updateTransaction(db, t.id, { fxRateToInr: rate, raw: { ...raw, [LINKED_RATE_KEY]: { rate: rate.toFixed(), of } } });
      changed++;
    }
  }
  return changed;
}

export interface AutoConfirmOptions extends SuggestOptions {
  /** Default AUTO_CONFIRM_SCORE (0.9). */
  minScore?: number;
}

export interface AutoConfirmResult {
  linked: { link: TransferLink; suggestion: TransferSuggestion }[];
  /** Suggestions that cleared the score bar but shared a leg with a better pair. */
  skippedAmbiguous: number;
}

/**
 * Link every high-confidence pair, best first, never reusing a leg. This is the only bulk confirmation ("Confirm all" on the
 * Transfers page): it never takes a pair below AUTO_CONFIRM_SCORE, whatever `minScore` asks for; the rest stay for one-by-one
 * review (a one-by-one Confirm is `confirmTransfer` with `reviewed`).
 */
export async function autoConfirm(db: Db, opts: AutoConfirmOptions = {}): Promise<AutoConfirmResult> {
  const minScore = Math.max(opts.minScore ?? AUTO_CONFIRM_SCORE, AUTO_CONFIRM_SCORE);
  // a pair the user unlinked stays unlinked (suggestTransfers leaves it out too; this holds for any list it is given)
  const declined = new Set((await listDeclined(db)).pairs.map(([f, t]) => pairKey(f, t)));
  const suggestions = (await suggestTransfers(db, opts)).filter((s) => !declined.has(pairKey(rowIdentity(s.from), rowIdentity(s.to))));
  const picked = pickDisjoint(suggestions, minScore);
  const aboveBar = suggestions.filter((s) => s.score >= minScore).length;
  const linked: AutoConfirmResult["linked"] = [];
  for (const s of picked) {
    const link = await confirmTransfer(db, { fromTxnId: s.from.id, toTxnId: s.to.id, madeBy: "app" });
    linked.push({ link, suggestion: s });
  }
  return { linked, skippedAmbiguous: aboveBar - picked.length };
}
