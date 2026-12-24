// The ledger rows each fund event stands for. Pure: no DB, no DOM.
//
// Events are planned in the order the ledger applies their rows: by date, then a side-pocket allotment, a payout keeping
// units, a payout extinguishing them, a merger (same-day rows sort by type: a CORP_ACTION before a SELL before a WITHDRAWAL).
// Each event reads the ledger as it stands at that point: every row that is not an event's, plus the rows planned for the
// events before it. So a final payout takes whatever earlier payouts left, and a merger carries the cost a side pocket left.
//
//   payout extinguishing units   SELL of the units for the amount (FIFO gain), then the money leaves: a WITHDRAWAL linked to
//                                the bank credit it reached, or marked untracked (an account the app does not have)
//   payout keeping units         income: a DIVIDEND or INTEREST attributed to the holding; a return of capital: a CORP_ACTION
//                                moving min(amount, cost) / cost of every lot's cost out and a SELL of no units for that cash
//                                (nothing realised), any amount beyond the cost booked as income. Then the money leaves, as
//                                above. Its cost row sits after the day's purchases and before its sales (positions.ts
//                                rankOf), and the cost it divides by is the cost there
//   side-pocket allotment        one in-kind DEPOSIT of the side pocket per lot of the main fund held, settled, on the date,
//                                at that lot's cost × NAV_side / NAV_total and its purchase date (s.49(2AG)/(2AH)), and a
//                                CORP_ACTION moving that share of the cost out of the main fund (none when NAV_side is 0),
//                                placed before the day's purchases (positions.ts rankOf). A lot whose share of a count of
//                                units rounds to none adds its cost to the row before it: every row carries units
//   scheme merger                one in-kind DEPOSIT of the new scheme per lot, at the lot's units × ratio, its cost and its
//                                purchase date; an in-kind WITHDRAWAL of every unit of the old scheme at their cost
// The in-kind rows carry raw.inKind ("side_pocket", "merger"), as a demerger's do: units moving between holdings
// already in the portfolio, never an external flow for returns.

import type { Instrument, Transaction } from "@/core/db/schema";
import { buildPositionBook, compareTransactions, instrumentKey, type Lot } from "@/core/engine/positions";
import { unsettledOn } from "@/core/holdings/snapshot";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { FlowClass, FundEventKind, TransactionType } from "@/core/model/enums";
import type { FundEvent, PaidTo } from "./types";
import { t } from "@/strings";
import { money as moneyShown, quantity } from "@/strings/format";

/** The role of the row that carries a payout's money out of the holding's account. */
export const PAID_ROLE = "paid";

/** A row an event wants in the ledger. `role` keys it among the event's rows, so a rewrite updates it in place. */
export interface WantedRow {
  role: string;
  accountId: string;
  instrumentId: string | null;
  type: TransactionType;
  tradeDate: IsoDate;
  quantity: Dec | null;
  price: Dec | null;
  amount: Dec;
  currency: string;
  narration: string;
  raw: Record<string, unknown>;
  /** The payout's money row only: the bank credit it is linked to, or null when it went to an account the app lacks. */
  linkTo?: string | null;
  flowClass?: FlowClass | null;
}

/** What the plan found on the day, for the Events list. */
export interface EventFacts {
  /** Units of the holding held when the event applies (settled, for a side pocket). */
  held: Dec;
  /** The holding's cost then. */
  cost: Dec;
  /** Units the event took or gave: extinguished, allotted, merged. */
  units: Dec | null;
  /** Share of the cost moved out (a side pocket, a return of capital). */
  costFraction: Dec | null;
  /** How the event was booked when it differs from what it says: a return of capital with no cost left to return, or more
   * than the cost (the part beyond it), is income. */
  bookedAs?: "income";
  /** A return of capital: the part of the payout returned against the cost (the cost went down by it). */
  capitalReturned?: Dec;
  /** A return of capital above the cost: the part beyond it, booked as income. */
  incomeBooked?: Dec;
}

export interface PlannedEvent {
  event: FundEvent;
  rows: WantedRow[];
  /** Why the rows differ from what the event says, or why it wrote none; in the user's words. */
  problems: string[];
  facts: EventFacts;
  /** The bank credit this payout reached, found again after its statement was re-imported (its params should name it). */
  rebound?: string;
}

export interface PlanInput {
  /** The events to plan, in any order. Rows of events not listed stay in the ledger as they are. */
  events: readonly FundEvent[];
  /** Every ledger row. */
  ledger: readonly Transaction[];
  instruments: ReadonlyMap<string, Instrument>;
  accountLabel: (accountId: string) => string;
  /** Transfer links as [out, in] pairs. */
  links: readonly { outTxnId: string; inTxnId: string }[];
  /** Whether an account's units settle through the exchange (a broker's demat); otherwise only a same-day purchase is unsettled. */
  exchangeSettled?: (accountId: string) => boolean;
  /** Bank credits other events already stand on (event id → credit id), so one credit pays one payout. */
  creditsInUse: ReadonlyMap<string, string>;
}

const KIND_ORDER: Record<FundEventKind, number> = { side_pocket: 0, payout_keep: 1, payout_extinguish: 2, merger: 3 };

export function eventOrder(a: Pick<FundEvent, "date" | "kind" | "createdAt" | "id">, b: Pick<FundEvent, "date" | "kind" | "createdAt" | "id">): number {
  return a.date.localeCompare(b.date) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

const raw = (t: Transaction): Record<string, unknown> => (t.raw as Record<string, unknown> | null) ?? {};
export const fundEventOf = (t: Transaction): string | null => {
  const v = raw(t).fundEvent;
  return typeof v === "string" ? v : null;
};
export const fundEventRoleOf = (t: Transaction): string | null => {
  const v = raw(t).fundEventRole;
  return typeof v === "string" ? v : null;
};

// The three below write figures into narrations, which are stored and known by their words: they stay exactly as they are.
// What a message shows goes through strings/format (`moneyShown`, `quantity`) and a day goes in as it is kept.
/** "1,234.5" with Indian grouping; for narrations. */
const num = (d: Dec, dp = 3): string => {
  const [i, f] = d.toDecimalPlaces(dp).toFixed().split(".");
  const n = i!.replace(/^-/, "");
  const last3 = n.slice(-3);
  const rest = n.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${d.isNegative() ? "-" : ""}${rest ? `${rest},${last3}` : last3}${f ? `.${f}` : ""}`;
};
const money = (d: Dec, currency: string) => (currency === "INR" ? `₹${num(d, 2)}` : `${currency} ${num(d, 2)}`);
const pct = (f: Dec) => `${f.times(100).toDecimalPlaces(4).toFixed()}%`;

/** Plan every event's rows, each on the ledger as the events before it left it. */
export function planFundEvents(input: PlanInput): PlannedEvent[] {
  const ordered = [...input.events].sort(eventOrder);
  const inRun = new Set(ordered.map((e) => e.id));
  const existing = new Map<string, Map<string, Transaction>>();
  const byAccount = new Map<string, Transaction[]>();
  for (const t of input.ledger) {
    const ev = fundEventOf(t);
    if (ev !== null && inRun.has(ev)) {
      const role = fundEventRoleOf(t) ?? t.id;
      const m = existing.get(ev) ?? new Map<string, Transaction>();
      if (!m.has(role)) m.set(role, t);
      existing.set(ev, m);
      continue;
    }
    byAccount.set(t.accountId, [...(byAccount.get(t.accountId) ?? []), t]);
  }
  const linkedTo = new Map<string, string>();
  for (const l of input.links) {
    linkedTo.set(l.outTxnId, l.inTxnId);
    linkedTo.set(l.inTxnId, l.outTxnId);
  }
  const txnById = new Map(input.ledger.map((t) => [t.id, t]));
  const usedBy = new Map<string, string>(); // credit id → event id
  for (const [ev, credit] of input.creditsInUse) if (!inRun.has(ev)) usedBy.set(credit, ev);

  const out: PlannedEvent[] = [];
  for (const e of ordered) {
    const rows = byAccount.get(e.accountId) ?? [];
    const planned = planOne(e, rows, input, existing.get(e.id) ?? new Map(), { linkedTo, txnById, usedBy });
    out.push(planned);
    // the rows join the ledger the next event reads
    const mine = existing.get(e.id) ?? new Map<string, Transaction>();
    const asRows = planned.rows.map((w) => asTransaction(e.id, w, mine.get(w.role)));
    for (const t of asRows) byAccount.set(t.accountId, [...(byAccount.get(t.accountId) ?? []), t]);
  }
  return out;
}

/** A planned row as the ledger would hold it (its stored id and creation time when it exists, so same-day order is kept). */
export function asTransaction(eventId: string, w: WantedRow, stored?: Transaction): Transaction {
  return {
    id: stored?.id ?? `planned:${eventId}:${w.role}`,
    accountId: w.accountId,
    instrumentId: w.instrumentId,
    type: w.type,
    tradeDate: w.tradeDate,
    tradeAt: null,
    quantity: w.quantity,
    price: w.price,
    amount: w.amount,
    fees: ZERO,
    taxes: ZERO,
    currency: w.currency,
    fxRateToInr: null,
    narration: w.narration,
    notes: null,
    groupId: null,
    flowClass: w.flowClass ?? null,
    importBatchId: null,
    sourceRowHash: null,
    raw: w.raw,
    // its place in the day comes from its type and what it says, never from when it was stored
    createdAt: stored?.createdAt ?? "9999-12-31T00:00:00.000Z",
  };
}

interface Links {
  linkedTo: Map<string, string>;
  txnById: Map<string, Transaction>;
  usedBy: Map<string, string>;
}

/** The lots of a holding when an event applies: every row up to and including its day, or only settled ones. */
function lotsOn(rows: readonly Transaction[], accountId: string, instrumentId: string, date: IsoDate, settled: boolean, exchange = false): { lots: Lot[]; held: Dec; cost: Dec } {
  return lotsOf(buildPositionBook(rows.filter((t) => t.tradeDate <= date && !(settled && unsettledOn(t, date, exchange)))), accountId, instrumentId);
}

/** The lots of a holding just before a row in ledger order: what a CORP_ACTION placed there trims. */
function lotsBefore(rows: readonly Transaction[], accountId: string, instrumentId: string, at: Transaction): { lots: Lot[]; held: Dec; cost: Dec } {
  return lotsOf(buildPositionBook(rows.filter((t) => compareTransactions(t, at) < 0)), accountId, instrumentId);
}

function lotsOf(book: ReturnType<typeof buildPositionBook>, accountId: string, instrumentId: string): { lots: Lot[]; held: Dec; cost: Dec } {
  const pos = book.get(instrumentKey(accountId, instrumentId));
  if (!pos) return { lots: [], held: ZERO, cost: ZERO };
  return { lots: pos.lots.map((l) => ({ ...l })), held: pos.quantity, cost: pos.costNative };
}

/**
 * A count of units shared over lots by their units, each rounded to 3 places on the running total so the shares sum to the
 * count exactly and none is negative. A lot whose share rounds to none adds its cost to the lot before it (the first such lot,
 * to the next), so no row is written without units.
 */
export function shareUnits<L extends { quantity: Dec; cost: Dec }>(lots: readonly L[], total: Dec): { lot: L; units: Dec; cost: Dec }[] {
  const held = lots.reduce((s, l) => s.plus(l.quantity), ZERO);
  if (held.lte(0) || total.lte(0)) return [];
  let cum = ZERO;
  let given = ZERO;
  const shares = lots.map((lot, k) => {
    cum = cum.plus(lot.quantity);
    const upTo = k === lots.length - 1 ? total : total.times(cum).div(held).toDecimalPlaces(3);
    const units = Dec_max(upTo.minus(given), ZERO);
    given = given.plus(units);
    return { lot, units, cost: lot.cost };
  });
  const out: { lot: L; units: Dec; cost: Dec }[] = [];
  let carried = ZERO;
  for (const s of shares) {
    if (s.units.gt(0)) {
      out.push({ ...s, cost: s.cost.plus(carried) });
      carried = ZERO;
    } else if (out.length > 0) out[out.length - 1]!.cost = out[out.length - 1]!.cost.plus(s.cost);
    else carried = carried.plus(s.cost);
  }
  return out;
}

function planOne(e: FundEvent, rows: readonly Transaction[], input: PlanInput, stored: Map<string, Transaction>, links: Links): PlannedEvent {
  const inst = input.instruments.get(e.instrumentId);
  const name = inst?.name ?? "the holding";
  // the name in a message; `name` above is written into narrations, which are stored as they are
  const shown = inst?.name ?? t("instruments.events.theHolding");
  // a message is given the day as it is kept and shows it itself
  const date = e.date;
  const currency = inst?.currency ?? "INR";
  const problems: string[] = [];
  const tag = (role: string, more: Record<string, unknown> = {}) => ({ fundEvent: e.id, fundEventRole: role, ...more });
  const row = (role: string, w: Omit<WantedRow, "role" | "accountId" | "currency" | "tradeDate" | "raw"> & { raw?: Record<string, unknown> }): WantedRow => ({ role, accountId: e.accountId, currency, tradeDate: e.date, ...w, raw: tag(role, w.raw) });
  const facts: EventFacts = { held: ZERO, cost: ZERO, units: null, costFraction: null };

  /** The payout's money leaving the holding's account: to the bank credit it reached, or to an account the app lacks. */
  const paidRow = (amount: Dec, paidTo: PaidTo): { row: WantedRow; rebound?: string } => {
    const mine = stored.get(PAID_ROLE);
    if (paidTo.kind === "untracked") {
      return { row: row(PAID_ROLE, { instrumentId: null, type: "WITHDRAWAL", quantity: null, price: null, amount, narration: `${name}: payout paid into an account not in the app`, raw: { holding: e.instrumentId, untracked: true }, linkTo: null, flowClass: "internal" }) };
    }
    // the credit ticked, or the same credit read again from a re-imported statement (same account, day, amount and words)
    const free = (t: Transaction) => {
      const other = links.linkedTo.get(t.id);
      return (other === undefined || other === mine?.id) && (links.usedBy.get(t.id) ?? e.id) === e.id;
    };
    let credit = links.txnById.get(paidTo.txnId);
    let rebound: string | undefined;
    if (!credit) {
      const same = [...links.txnById.values()].filter((t) => t.accountId === paidTo.accountId && t.type === "DEPOSIT" && t.instrumentId === null && t.tradeDate === paidTo.date && t.amount.eq(paidTo.amount) && (t.narration ?? null) === paidTo.narration && free(t));
      if (same.length === 1) {
        credit = same[0]!;
        rebound = credit.id;
      }
    }
    if (credit && free(credit)) {
      links.usedBy.set(credit.id, e.id);
      if (!credit.amount.eq(amount)) problems.push(t("instruments.eventForm.creditDiffers", { credit: moneyShown(credit.amount, credit.currency), amount: moneyShown(amount, currency) }));
      return { row: row(PAID_ROLE, { instrumentId: null, type: "WITHDRAWAL", quantity: null, price: null, amount, narration: `${name}: payout paid into ${input.accountLabel(credit.accountId)} on ${credit.tradeDate}`, raw: { holding: e.instrumentId, paidTo: credit.id }, linkTo: credit.id }), ...(rebound ? { rebound } : {}) };
    }
    problems.push(credit ? t("instruments.eventProblem.creditLinkedElsewhere") : t("instruments.eventProblem.creditGone"));
    return { row: row(PAID_ROLE, { instrumentId: null, type: "WITHDRAWAL", quantity: null, price: null, amount, narration: `${name}: payout paid into a bank credit that is gone`, raw: { holding: e.instrumentId, creditMissing: true }, linkTo: null, flowClass: "internal" }) };
  };

  const out: WantedRow[] = [];
  let rebound: string | undefined;
  switch (e.kind) {
    case "payout_extinguish": {
      const p = e.params;
      const amount = D(p.amount);
      const { held, cost } = lotsOn(rows, e.accountId, e.instrumentId, e.date, false);
      facts.held = held;
      facts.cost = cost;
      let units = p.final ? (held.gt(0) ? held : ZERO) : D(p.units);
      if (p.final && held.lte(0)) problems.push(t("instruments.eventProblem.lastNoUnits", { name: shown, date }));
      if (!p.final && units.gt(held)) {
        problems.push(held.gt(0) ? t("instruments.eventProblem.moreThanHeld", { held: quantity(held, 3), date, units: quantity(units, 3) }) : t("instruments.eventProblem.moreThanHeldNone", { held: quantity(held, 3), date, units: quantity(units, 3) }));
        units = held.gt(0) ? held : ZERO;
      }
      facts.units = units;
      out.push(row("sell", { instrumentId: e.instrumentId, type: "SELL", quantity: units, price: units.gt(0) ? amount.div(units).toDecimalPlaces(4) : null, amount, narration: `${name}: ${num(units)} units extinguished by the fund for ${money(amount, currency)}${p.final ? ", the last of them" : ""}` }));
      const paid = paidRow(amount, p.paidTo);
      out.push(paid.row);
      rebound = paid.rebound;
      break;
    }
    case "payout_keep": {
      const p = e.params;
      const amount = D(p.amount);
      const asIncome = p.incomeType === "DIVIDEND" ? "a dividend" : "interest";
      // a return of capital trims the lots where its cost row sits in the ledger (after the day's purchases, before its sales),
      // so the cost it divides by is the cost there, whichever row was stored first
      const at = asTransaction(e.id, row("cost", { instrumentId: e.instrumentId, type: "CORP_ACTION", quantity: ZERO, price: null, amount: ZERO, narration: "", raw: { costFraction: "0", returnOfCapital: true } }), stored.get("cost"));
      const { held, cost } = p.treatment === "income" ? lotsOn(rows, e.accountId, e.instrumentId, e.date, false) : lotsBefore(rows, e.accountId, e.instrumentId, at);
      facts.held = held;
      facts.cost = cost;
      let income = p.treatment === "income" ? amount : ZERO;
      if (p.treatment !== "income") {
        if (held.lte(0) || !cost.gt(0)) {
          problems.push(held.lte(0) ? t("instruments.eventProblem.noUnitsNoCost", { name: shown, date }) : t("instruments.eventProblem.nilCost", { date }));
          facts.bookedAs = "income";
          income = amount;
        } else {
          // capital is returned up to the cost, which goes to nil; anything beyond it is income
          const returned = amount.lt(cost) ? amount : cost;
          const f = amount.lt(cost) ? amount.div(cost) : D(1);
          facts.costFraction = f;
          facts.capitalReturned = returned;
          income = amount.minus(returned);
          if (income.gt(0)) {
            const values = { date, cost: moneyShown(cost, currency), returned: moneyShown(returned, currency), income: moneyShown(income, currency) };
            problems.push(p.incomeType === "DIVIDEND" ? t("instruments.eventProblem.beyondCostDividend", { ...values }) : t("instruments.eventProblem.beyondCostInterest", { ...values }));
            facts.bookedAs = "income";
            facts.incomeBooked = income;
          }
          out.push(row("cost", { instrumentId: e.instrumentId, type: "CORP_ACTION", quantity: ZERO, price: null, amount: ZERO, narration: `${name}: return of capital lowers the cost by ${money(returned, currency)} (${pct(f)} of every lot)`, raw: { costFraction: f.toFixed(), returnOfCapital: true } }));
          out.push(row("capital", { instrumentId: e.instrumentId, type: "SELL", quantity: ZERO, price: null, amount: returned, narration: `${name}: return of capital of ${money(returned, currency)}, units kept`, raw: { returnOfCapital: true } }));
        }
      }
      if (income.gt(0)) {
        const beyond = income.lt(amount) ? ` (the ${money(income, currency)} beyond the cost)` : "";
        out.push(row("income", { instrumentId: e.instrumentId, type: p.incomeType, quantity: null, price: null, amount: income, narration: `${name}: payout of ${money(amount, currency)}, units kept, booked as ${asIncome}${beyond}` }));
      }
      const paid = paidRow(amount, p.paidTo);
      out.push(paid.row);
      rebound = paid.rebound;
      break;
    }
    case "side_pocket": {
      const p = e.params;
      const side = input.instruments.get(p.sideInstrumentId);
      const { lots, held, cost } = lotsOn(rows, e.accountId, e.instrumentId, e.date, true, input.exchangeSettled?.(e.accountId) ?? false);
      facts.held = held;
      facts.cost = cost;
      if (!side) {
        problems.push(t("instruments.eventProblem.sideGone"));
        break;
      }
      if (held.lte(0) || lots.length === 0) {
        problems.push(t("instruments.eventProblem.nothingAllotted", { name: shown, date }));
        break;
      }
      const f = D(p.navSide).div(D(p.navTotal));
      facts.costFraction = f;
      const total = p.units === null ? held : D(p.units);
      facts.units = total;
      // one per unit held keeps each lot's units; another count is shared by units held (a lot whose share rounds to none adds
      // its cost to the row before it: a DEPOSIT without units would be cash)
      const priced = lots.map((lot) => ({ ...lot, cost: lot.costNative.times(f) }));
      const allotted = p.units === null ? priced.map((lot) => ({ lot, units: lot.quantity, cost: lot.cost })) : shareUnits(priced, total);
      allotted.forEach(({ lot, units, cost: lotCost }, k) => {
        out.push({
          role: `allot:${k}`,
          accountId: e.accountId,
          instrumentId: side.id,
          type: "DEPOSIT",
          tradeDate: e.date,
          quantity: units,
          price: lotCost.gt(0) && units.gt(0) ? lotCost.div(units).toDecimalPlaces(4) : null,
          amount: lotCost,
          currency,
          narration: `${side.name}: ${num(units)} units allotted in the side pocket of ${name}, held from ${lot.date}, at a cost of ${money(lotCost, currency)}`,
          raw: tag(`allot:${k}`, { inKind: "side_pocket", acquiredDate: lot.date, from: e.instrumentId }),
        });
      });
      // units bought on the split day itself are not settled: they get no side-pocket units and keep their whole cost (the cost
      // row comes before the day's purchases)
      const sameDay = rows.filter((t) => t.instrumentId === e.instrumentId && t.type === "BUY" && unsettledOn(t, e.date, input.exchangeSettled?.(e.accountId) ?? false)).reduce((q, t) => q.plus(t.quantity ?? ZERO), ZERO);
      if (sameDay.gt(0) && f.gt(0)) problems.push(t("instruments.eventProblem.unsettledSameDay", { units: quantity(sameDay, 3), date }));
      if (f.gt(0)) out.push(row("cost", { instrumentId: e.instrumentId, type: "CORP_ACTION", quantity: ZERO, price: null, amount: ZERO, narration: `${name}: ${pct(f)} of the cost moved to its side pocket ${side.name} (NAV ${p.navSide} of ${p.navTotal})`, raw: { costFraction: f.toFixed(), child: side.id } }));
      break;
    }
    case "merger": {
      const p = e.params;
      const target = input.instruments.get(p.toInstrumentId);
      const { lots, held, cost } = lotsOn(rows, e.accountId, e.instrumentId, e.date, false);
      facts.held = held;
      facts.cost = cost;
      if (!target) {
        problems.push(t("instruments.eventProblem.targetGone"));
        break;
      }
      if (held.lte(0) || lots.length === 0) {
        problems.push(t("instruments.eventProblem.nothingMerged", { name: shown, date }));
        break;
      }
      const ratio = D(p.ratio);
      facts.units = held.times(ratio);
      lots.forEach((lot, k) => {
        const units = lot.quantity.times(ratio);
        out.push({
          role: `in:${k}`,
          accountId: e.accountId,
          instrumentId: target.id,
          type: "DEPOSIT",
          tradeDate: e.date,
          quantity: units,
          price: units.gt(0) && lot.costNative.gt(0) ? lot.costNative.div(units).toDecimalPlaces(4) : null,
          amount: lot.costNative,
          currency,
          narration: `${target.name}: ${num(units)} units from the merger of ${name}, held from ${lot.date}, at a cost of ${money(lot.costNative, currency)}`,
          raw: tag(`in:${k}`, { inKind: "merger", acquiredDate: lot.date, from: e.instrumentId }),
        });
      });
      out.push(row("merged", { instrumentId: e.instrumentId, type: "WITHDRAWAL", quantity: held, price: null, amount: cost, narration: `${name}: ${num(held)} units merged into ${target.name}`, raw: { inKind: "merger", to: target.id } }));
      break;
    }
  }
  return { event: e, rows: out, problems, facts, ...(rebound ? { rebound } : {}) };
}

/** How many units a wind-up's tranches extinguish: pro rata by amount, the last taking what remains. */
export function windUpPayouts<C extends { date: IsoDate; amount: Dec }>(held: Dec, credits: readonly C[]): { credit: C; units: Dec; final: boolean }[] {
  const sorted = [...credits].sort((a, b) => a.date.localeCompare(b.date));
  const total = sorted.reduce((s, c) => s.plus(c.amount), ZERO);
  let given = ZERO;
  return sorted.map((credit, k) => {
    const final = k === sorted.length - 1;
    const units = final ? Dec_max(held.minus(given), ZERO) : total.gt(0) ? held.times(credit.amount).div(total).toDecimalPlaces(3) : ZERO;
    given = given.plus(units);
    return { credit, units, final };
  });
}

const Dec_max = (a: Dec, b: Dec): Dec => (a.gt(b) ? a : b);
