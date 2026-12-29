// Fund events: the Events list of a holding, the ledger rows the app writes from it, and what it pre-fills.
//
// The user records an event once; `applyFundEvents` writes its rows (raw.fundEvent = the event's id, raw.fundEventRole its
// place among them), rewrites them when the event or the ledger under it changes, and removes them with their transfer links
// when the event goes. It is idempotent and runs after every edit and on every open (src/core/maintenance.ts). The rows are
// the app's: an edit to one is undone on the next run, as a locker's companions are.

import { eq, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transactions, transferLinks, type Account, type FundEventRow, type Instrument, type Transaction } from "@/core/db/schema";
import { buildPositionBook, instrumentKey } from "@/core/engine/positions";
import { settlesOnExchange, unsettledOn } from "@/core/holdings/snapshot";
import { ZERO, type Dec } from "@/core/model/decimal";
import { addDays, today, type IsoDate } from "@/core/model/dates";
import type { FundEventKind } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { fundHouseWords } from "@/core/reconcile";
import { confirmTransfer, FUND_PAYOUT_LINK_NOTE, unlinkTransfer } from "@/core/transfers";
import { PAID_ROLE, fundEventOf, fundEventRoleOf, planFundEvents, windUpPayouts, type PlannedEvent, type WantedRow } from "./plan";
import { checkEvent, otherInstrumentOf, parseFundEvent, type FundEvent, type FundEventDraft, type PaidTo } from "./types";
import { t } from "@/strings";

export * from "./types";
export { PAID_ROLE, eventOrder, fundEventOf, fundEventRoleOf, planFundEvents, windUpPayouts, type EventFacts, type PlannedEvent, type WantedRow } from "./plan";

/** Days either side of an event's date in which a bank credit may be its payout. */
export const CREDIT_WINDOW_DAYS = 15;

const accountLabel = (a: Pick<Account, "institution" | "name">) => `${a.institution} · ${a.name}`;
/** Why an event's money could not be linked to its bank credit. */
const creditNotLinked = (reason: string): string => t("instruments.eventProblem.creditNotLinked", { reason });

interface Loaded {
  rows: FundEventRow[];
  events: FundEvent[];
  unreadable: Map<string, string[]>;
  ledger: Transaction[];
  instruments: Map<string, Instrument>;
  accounts: Map<string, Account>;
  links: { id: string; outTxnId: string; inTxnId: string }[];
}

async function load(db: Db): Promise<Loaded> {
  const [rows, ledger, instruments, accounts, links] = await Promise.all([
    repo.listFundEvents(db),
    repo.allTransactions(db),
    repo.listInstruments(db),
    repo.listAccounts(db),
    db.select({ id: transferLinks.id, outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks),
  ]);
  const events: FundEvent[] = [];
  const unreadable = new Map<string, string[]>();
  for (const r of rows) {
    const parsed = parseFundEvent(r);
    if (parsed.event) events.push(parsed.event);
    else unreadable.set(r.id, parsed.problems);
  }
  return { rows, events, unreadable, ledger, instruments: new Map(instruments.map((i) => [i.id, i])), accounts: new Map(accounts.map((a) => [a.id, a])), links };
}

/** The events touching an instrument, and every instrument they reach through side pockets and mergers, and so on. */
function connected(events: readonly { instrumentId: string; kind: FundEventKind; params: unknown }[], instrumentId: string): Set<string> {
  const reach = new Set([instrumentId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const e of events) {
      const other = otherInstrumentOf(e);
      const ids = [e.instrumentId, ...(other ? [other] : [])];
      if (ids.some((id) => reach.has(id)) && ids.some((id) => !reach.has(id))) {
        for (const id of ids) reach.add(id);
        grew = true;
      }
    }
  }
  return reach;
}

function creditsInUse(rows: readonly FundEventRow[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const r of rows) {
    const p = (r.params as Record<string, unknown>).paidTo as PaidTo | undefined;
    if (p && p.kind === "credit" && typeof p.txnId === "string") m.set(r.id, p.txnId);
  }
  return m;
}

function plan(l: Loaded, instrumentId?: string): PlannedEvent[] {
  const reach = instrumentId ? connected(l.events, instrumentId) : null;
  const events = reach ? l.events.filter((e) => reach.has(e.instrumentId) || reach.has(otherInstrumentOf(e) ?? "")) : l.events;
  return planFundEvents({
    events,
    ledger: l.ledger,
    instruments: l.instruments,
    accountLabel: (id) => {
      const a = l.accounts.get(id);
      return a ? accountLabel(a) : "a bank account";
    },
    links: l.links,
    creditsInUse: creditsInUse(l.rows),
    exchangeSettled: (id) => settlesOnExchange(l.accounts.get(id)?.type),
  });
}

export interface ApplyResult {
  /** Rows created, updated or removed, and links made or undone. */
  changed: number;
  /** Per event: why its rows differ from what it says, or why it wrote none. */
  problems: Map<string, string[]>;
}

const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : x));
const decEq = (a: Dec | null, b: Dec | null) => (a === null || b === null ? a === b : a.eq(b));
function sameRow(t: Transaction, w: WantedRow): boolean {
  return (
    t.accountId === w.accountId &&
    t.instrumentId === w.instrumentId &&
    t.type === w.type &&
    t.tradeDate === w.tradeDate &&
    t.currency === w.currency &&
    (t.narration ?? "") === w.narration &&
    decEq(t.quantity, w.quantity) &&
    decEq(t.price, w.price) &&
    t.amount.eq(w.amount) &&
    t.fees.isZero() &&
    t.taxes.isZero() &&
    canon(t.raw) === canon(w.raw)
  );
}

async function linkOf(db: Db, txnId: string) {
  const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, txnId), eq(transferLinks.inTxnId, txnId)));
  return link;
}

/**
 * Bring the ledger in line with the fund events: each event's rows written, rewritten where they differ, linked to the bank
 * credit they reached; rows of events that are gone removed with their links. With an instrument, only the events reaching it
 * (through side pockets and mergers too). Returns what changed and each event's problems.
 */
export async function applyFundEvents(db: Db, instrumentId?: string): Promise<ApplyResult> {
  const l = await load(db);
  const planned = plan(l, instrumentId);
  const result: ApplyResult = { changed: 0, problems: new Map() };
  for (const [id, problems] of l.unreadable) result.problems.set(id, problems);
  const known = new Set(l.rows.map((r) => r.id));

  // rows of events that are gone (or cannot be read), and their links
  const keepRowsOf = new Set(l.events.map((e) => e.id));
  for (const t of l.ledger) {
    const ev = fundEventOf(t);
    if (ev === null || (known.has(ev) && keepRowsOf.has(ev))) continue;
    const link = await linkOf(db, t.id);
    if (link) await unlinkTransfer(db, link.id);
    await repo.deleteTransaction(db, t.id);
    result.changed++;
  }

  const stored = new Map<string, Transaction[]>();
  for (const t of l.ledger) {
    const ev = fundEventOf(t);
    if (ev !== null && keepRowsOf.has(ev)) stored.set(ev, [...(stored.get(ev) ?? []), t]);
  }
  for (const p of planned) {
    if (p.problems.length > 0) result.problems.set(p.event.id, p.problems);
    const mine = stored.get(p.event.id) ?? [];
    const byRole = new Map<string, Transaction>();
    for (const t of mine) {
      const role = fundEventRoleOf(t) ?? "";
      if (byRole.has(role)) {
        // a role written twice (an interrupted run): one stays
        const link = await linkOf(db, t.id);
        if (link) await unlinkTransfer(db, link.id);
        await repo.deleteTransaction(db, t.id);
        result.changed++;
      } else byRole.set(role, t);
    }
    const wanted = new Set(p.rows.map((w) => w.role));
    for (const [role, t] of byRole) {
      if (wanted.has(role)) continue;
      const link = await linkOf(db, t.id);
      if (link) await unlinkTransfer(db, link.id);
      await repo.deleteTransaction(db, t.id);
      result.changed++;
    }
    for (const w of p.rows) {
      const fields = { accountId: w.accountId, instrumentId: w.instrumentId, type: w.type, tradeDate: w.tradeDate, quantity: w.quantity, price: w.price, amount: w.amount, fees: ZERO, taxes: ZERO, currency: w.currency, narration: w.narration, raw: w.raw };
      let t = byRole.get(w.role);
      if (!t) {
        t = await repo.createTransaction(db, { ...fields, flowClass: w.flowClass ?? null });
        result.changed++;
      } else if (!sameRow(t, w)) {
        t = await repo.updateTransaction(db, t.id, fields);
        result.changed++;
      }
      if (w.role !== PAID_ROLE) continue;
      // the payout's money: linked to the credit it reached, or left unlinked as money gone to an account the app lacks
      const link = await linkOf(db, t.id);
      if (w.linkTo) {
        if (link && link.outTxnId === t.id && link.inTxnId === w.linkTo) continue;
        if (link) await unlinkTransfer(db, link.id);
        try {
          await confirmTransfer(db, { fromTxnId: t.id, toTxnId: w.linkTo, madeBy: "app", reviewed: true, note: FUND_PAYOUT_LINK_NOTE });
        } catch (err) {
          // the credit was linked elsewhere since the plan was made: the money stays out of transfer matching until it is picked again
          result.problems.set(p.event.id, [...(result.problems.get(p.event.id) ?? []), creditNotLinked((err as Error).message)]);
          await db.update(transactions).set({ flowClass: "internal" }).where(eq(transactions.id, t.id));
        }
        result.changed++;
      } else {
        if (link) {
          await unlinkTransfer(db, link.id);
          result.changed++;
        }
        if (t.flowClass !== "internal") {
          // not a transfer to pair: the event says where it went, so nothing suggests a partner for it
          await db.update(transactions).set({ flowClass: "internal" }).where(eq(transactions.id, t.id));
          result.changed++;
        }
      }
    }
    // a credit found again after its statement was re-imported: the event names it from now on
    if (p.rebound && p.event.kind !== "side_pocket" && p.event.kind !== "merger") {
      const paidTo = p.event.params.paidTo;
      const credit = await repo.getTransaction(db, p.rebound);
      if (paidTo.kind === "credit" && credit) await repo.updateFundEvent(db, p.event.id, { params: { ...p.event.params, paidTo: { ...paidTo, txnId: credit.id } } });
    }
  }
  return result;
}

// -- Saving -------------------------------------------------------------------------------------------------------------

/** Save an event (new, or an edit when it has an id) and write its rows. Throws with the problems when its figures are wrong. */
export async function saveFundEvent(db: Db, draft: FundEventDraft): Promise<FundEventRow> {
  const problems = checkEvent(draft);
  if (problems.length > 0) throw new Error(problems.join(" "));
  const input = { instrumentId: draft.instrumentId, accountId: draft.accountId, kind: draft.kind, date: draft.date, params: draft.params as unknown as Record<string, unknown>, note: draft.note?.trim() ? draft.note.trim() : null };
  let before: string | null = null;
  if (draft.id) {
    const prior = await repo.getFundEvent(db, draft.id);
    if (!prior) throw new Error(t("instruments.eventError.eventGone"));
    before = prior.instrumentId;
  }
  const [saved] = await storeAndApply(db, [{ id: draft.id, input }], before);
  return saved!;
}

/**
 * Stores the events and writes their rows. When that fails, the events that are new are taken out again with what they wrote,
 * so that saving once more does not record them twice; an edit is simply made again.
 */
async function storeAndApply(db: Db, events: readonly { id?: string; input: Parameters<typeof repo.createFundEvent>[1] }[], before: string | null = null): Promise<FundEventRow[]> {
  const saved: FundEventRow[] = [];
  const fresh: FundEventRow[] = [];
  try {
    for (const { id, input } of events) {
      const row = id ? await repo.updateFundEvent(db, id, input) : await repo.createFundEvent(db, input);
      saved.push(row);
      if (!id) fresh.push(row);
    }
    for (const id of new Set([...saved.map((s) => s.instrumentId), ...(before ? [before] : [])])) await applyFundEvents(db, id);
    return saved;
  } catch (e) {
    try {
      for (const row of fresh) await repo.deleteFundEvent(db, row.id);
      for (const id of new Set(fresh.map((row) => row.instrumentId))) await applyFundEvents(db, id);
    } catch {
      // the first failure is the one to tell; the rows are put right on the next open (`applyFundEvents`)
    }
    throw e;
  }
}

/** Save several events at once (a wind-up's tranches), then write their rows. */
export async function saveFundEvents(db: Db, drafts: readonly FundEventDraft[]): Promise<FundEventRow[]> {
  const problems = drafts.flatMap((d, k) => checkEvent(d).map((problem) => t("instruments.eventCheck.payment", { number: k + 1, problem })));
  if (problems.length > 0) throw new Error(problems.join(" "));
  return storeAndApply(
    db,
    drafts.map((d) => ({ id: d.id, input: { instrumentId: d.instrumentId, accountId: d.accountId, kind: d.kind, date: d.date, params: d.params as unknown as Record<string, unknown>, note: d.note?.trim() ? d.note.trim() : null } })),
  );
}

/** Remove an event, and with it its rows and their transfer links. */
export async function removeFundEvent(db: Db, id: string): Promise<void> {
  const prior = await repo.getFundEvent(db, id);
  await repo.deleteFundEvent(db, id);
  await applyFundEvents(db, prior?.instrumentId);
}

/** The instrument and every one its events reach (side pockets, mergers), whose prices a saved event may now need. */
export async function instrumentsReachedByEvents(db: Db, instrumentId: string): Promise<string[]> {
  return [...connected(await repo.listFundEvents(db), instrumentId)];
}

/** A side pocket's own instrument: a fund of the same class as the main one, known by its ISIN. */
export async function createSidePocketInstrument(db: Db, main: Instrument, input: { name: string; isin: string | null }): Promise<Instrument> {
  const name = input.name.trim();
  if (!name) throw new Error(t("instruments.eventError.sideName"));
  const isin = input.isin?.trim().toUpperCase() || null;
  if (isin && !/^IN[A-Z0-9]{10}$/.test(isin)) throw new Error(t("instruments.eventError.sideIsin"));
  if (isin) {
    const existing = await repo.findInstrumentByIdentifier(db, { isin });
    if (existing) return existing;
  }
  return repo.createInstrument(db, { kind: "mf", name, isin, currency: main.currency, assetClass: main.assetClass, subClass: main.subClass, geography: main.geography, liquidity: "illiquid", identifiers: {} });
}

// -- The Events list ----------------------------------------------------------------------------------------------------

/** Where a payout's money went, as the Events list shows it. */
export type PaidToView =
  | { kind: "untracked" }
  /** The credit it was linked to is no longer in the ledger. */
  | { kind: "creditGone" }
  /** A credit whose account is not known any more. */
  | { kind: "credit" }
  | { kind: "creditIn"; account: string; date: IsoDate; narration: string | null };

export interface FundEventView {
  event: FundEvent | null;
  /** The stored row (always there, even when its figures cannot be read). */
  row: FundEventRow;
  problems: string[];
  /** Units held when it applied, what it took or gave, the cost then, and the share of cost moved. */
  facts: PlannedEvent["facts"] | null;
  /** The rows it wrote. */
  rows: Transaction[];
  /** Where the payout's money went, for the page to say: the credit's account, day and narration, or an account the app lacks. */
  paidTo: PaidToView | null;
  /** The event moves units into this instrument rather than out of it (a side pocket's or a merger's target). */
  incoming: boolean;
}

/** The events of a holding (and those moving units into it), oldest first, with what each wrote and any problem. */
export async function fundEventViews(db: Db, instrumentId: string): Promise<FundEventView[]> {
  const l = await load(db);
  const planned = new Map(plan(l, instrumentId).map((p) => [p.event.id, p]));
  const rowsOf = new Map<string, Transaction[]>();
  for (const t of l.ledger) {
    const ev = fundEventOf(t);
    if (ev) rowsOf.set(ev, [...(rowsOf.get(ev) ?? []), t]);
  }
  const out: FundEventView[] = [];
  for (const row of l.rows) {
    const other = otherInstrumentOf(row);
    if (row.instrumentId !== instrumentId && other !== instrumentId) continue;
    const p = planned.get(row.id);
    const event = p?.event ?? null;
    const rows = rowsOf.get(row.id) ?? [];
    let paidTo: PaidToView | null = null;
    const paid = rows.find((t) => fundEventRoleOf(t) === PAID_ROLE);
    if (paid) {
      const r = (paid.raw as Record<string, unknown> | null) ?? {};
      if (r.untracked) paidTo = { kind: "untracked" };
      else if (r.creditMissing) paidTo = { kind: "creditGone" };
      else {
        const credit = l.ledger.find((t) => t.id === r.paidTo);
        const a = credit ? l.accounts.get(credit.accountId) : undefined;
        paidTo = credit && a ? { kind: "creditIn", account: accountLabel(a), date: credit.tradeDate, narration: credit.narration ?? null } : { kind: "credit" };
      }
    }
    out.push({ event, row, problems: p?.problems ?? l.unreadable.get(row.id) ?? [], facts: p?.facts ?? null, rows, paidTo, incoming: row.instrumentId !== instrumentId });
  }
  return out.sort((a, b) => a.row.date.localeCompare(b.row.date) || a.row.createdAt.localeCompare(b.row.createdAt));
}

// -- Pre-fill -----------------------------------------------------------------------------------------------------------

export interface CandidateCredit {
  txnId: string;
  accountId: string;
  account: string;
  date: IsoDate;
  amount: Dec;
  currency: string;
  narration: string | null;
  /** The "paid by" name the narration carries. */
  matched: string;
}

export interface FundEventProposal {
  accountId: string;
  /** Accounts that hold or held the instrument, most units first. */
  accounts: { id: string; label: string; units: Dec }[];
  date: IsoDate | null;
  /** Units held, settled, on the date (that day's own trades left out); now, without a date. */
  units: Dec;
  /** The holding's cost then. */
  cost: Dec;
  /** The latest price on or before the date. */
  nav: { price: Dec; date: IsoDate } | null;
  /** The latest price before the date: the whole fund's NAV just before a split. */
  navBefore: { price: Dec; date: IsoDate } | null;
  /** The names a payout's bank credit is looked for by. */
  paidBy: string[];
  /** Bank credits that may be the payout, oldest first. */
  credits: CandidateCredit[];
}

export interface ProposeInput {
  instrumentId: string;
  accountId?: string;
  date?: IsoDate | null;
  /** The "paid by" names; the fund house's, from the instrument's name, when not given. */
  paidBy?: readonly string[];
  /** The event being edited: its own rows and its own credit do not count against it. */
  eventId?: string;
}

/** The fund house's names, from a scheme's name: its first word and its usual abbreviations (FRANKLIN, FTMF, TEMPLETON). */
export function defaultPaidBy(instrumentName: string): string[] {
  return fundHouseWords(instrumentName);
}

/** Whether a narration carries one of the names, each a whole word or phrase, any case, any spacing. */
export function namesPayer(narration: string | null | undefined, names: readonly string[]): string | null {
  if (!narration) return null;
  for (const n of names) {
    const w = n.trim();
    if (w.length < 3) continue;
    const re = new RegExp(`(?<![A-Za-z0-9])${w.split(/\s+/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s._-]+")}(?![A-Za-z0-9])`, "i");
    if (re.test(narration)) return w;
  }
  return null;
}

/** What the app proposes for an event on a holding: units held, cost, NAV, and the bank credits that look like the payout. */
export async function proposeEvent(db: Db, input: ProposeInput): Promise<FundEventProposal> {
  const [ledger, instrument, accounts, events, links, prices] = await Promise.all([
    repo.allTransactions(db),
    repo.getInstrument(db, input.instrumentId),
    repo.listAccounts(db),
    repo.listFundEvents(db),
    db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks),
    repo.pricesFor(db, input.instrumentId),
  ]);
  if (!instrument) throw new Error(t("instruments.eventError.instrumentGone"));
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const own = input.eventId === undefined ? ledger : ledger.filter((t) => fundEventOf(t) !== input.eventId);
  const now = today();
  const date = input.date ?? null;

  // the accounts that hold or held it
  const holders = [...new Set(own.filter((t) => t.instrumentId === input.instrumentId).map((t) => t.accountId))];
  const unitsIn = (accountId: string) => buildPositionBook(own.filter((t) => t.accountId === accountId)).get(instrumentKey(accountId, input.instrumentId))?.quantity ?? ZERO;
  const held = holders.map((id) => ({ id, label: accountById.get(id) ? accountLabel(accountById.get(id)!) : id, units: unitsIn(id) })).sort((a, b) => b.units.cmp(a.units) || a.label.localeCompare(b.label));
  const accountId = input.accountId ?? held[0]?.id ?? "";

  // units and cost held, settled, on the date
  const on = date ?? now;
  const pos = buildPositionBook(own.filter((t) => t.accountId === accountId && t.tradeDate <= on && !unsettledOn(t, on, settlesOnExchange(accountById.get(accountId)?.type)))).get(instrumentKey(accountId, input.instrumentId));

  const sorted = [...prices].sort((a, b) => a.date.localeCompare(b.date));
  const navOn = (d: IsoDate, strict: boolean) => {
    const p = sorted.filter((x) => (strict ? x.date < d : x.date <= d)).at(-1);
    return p ? { price: p.price, date: p.date } : null;
  };

  // bank credits whose narration names a payer, near the date (or over the holding's life), not linked, not another event's
  const paidBy = input.paidBy && input.paidBy.length > 0 ? [...input.paidBy] : defaultPaidBy(instrument.name);
  const linked = new Set(links.flatMap((k) => [k.outTxnId, k.inTxnId]));
  const usedElsewhere = new Set<string>();
  for (const e of events) {
    if (e.id === input.eventId) continue;
    const p = (e.params as Record<string, unknown>).paidTo as PaidTo | undefined;
    if (p?.kind === "credit") usedElsewhere.add(p.txnId);
  }
  const ownPaid = ledger.find((t) => input.eventId !== undefined && fundEventOf(t) === input.eventId && fundEventRoleOf(t) === PAID_ROLE);
  const first = own.filter((t) => t.instrumentId === input.instrumentId && t.accountId === accountId).map((t) => t.tradeDate).sort()[0] ?? null;
  const from = date ? addDays(date, -CREDIT_WINDOW_DAYS) : first;
  const to = date ? addDays(date, CREDIT_WINDOW_DAYS) : now;
  const credits: CandidateCredit[] = [];
  for (const t of ledger) {
    const a = accountById.get(t.accountId);
    if (!a || a.type !== "bank" || t.type !== "DEPOSIT" || t.instrumentId !== null) continue;
    if ((from && t.tradeDate < from) || t.tradeDate > to) continue;
    if (usedElsewhere.has(t.id)) continue;
    // a credit linked to this event's own payout is still its own
    const ownLink = ownPaid !== undefined && links.some((k) => k.outTxnId === ownPaid.id && k.inTxnId === t.id);
    if (!ownLink && (linked.has(t.id) || t.flowClass === "internal")) continue;
    const matched = namesPayer(t.narration, paidBy);
    if (!matched) continue;
    credits.push({ txnId: t.id, accountId: t.accountId, account: accountLabel(a), date: t.tradeDate, amount: t.amount, currency: t.currency, narration: t.narration, matched });
  }
  credits.sort((x, y) => x.date.localeCompare(y.date) || x.amount.cmp(y.amount));

  return {
    accountId,
    accounts: held,
    date,
    units: pos?.quantity ?? ZERO,
    cost: pos?.costNative ?? ZERO,
    nav: navOn(on, false),
    navBefore: navOn(on, true),
    paidBy,
    credits,
  };
}

/** A credit as an event's "paid to". */
export function paidToCredit(c: Pick<CandidateCredit, "txnId" | "accountId" | "date" | "amount" | "narration">): PaidTo {
  return { kind: "credit", txnId: c.txnId, accountId: c.accountId, date: c.date, amount: c.amount.toFixed(), narration: c.narration };
}

/**
 * A wind-up's tranches from the credits ticked: one payout extinguishing units per credit, units shared by amount, the last
 * final (it extinguishes what remains). The user then edits each one's units from the statement.
 */
export function proposeWindUp(instrumentId: string, accountId: string, held: Dec, credits: readonly CandidateCredit[], paidBy: readonly string[]): Extract<FundEventDraft, { kind: "payout_extinguish" }>[] {
  return windUpPayouts(held, credits).map(({ credit, units, final }) => ({
    kind: "payout_extinguish" as const,
    instrumentId,
    accountId,
    date: credit.date,
    note: null,
    params: { units: units.toFixed(), amount: credit.amount.toFixed(), final, paidBy: [...paidBy], paidTo: paidToCredit(credit) },
  }));
}
