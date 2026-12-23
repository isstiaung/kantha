// Fund events: what a fund did to a holding that no trade records. Pure types and parsing: no DB, no DOM.
//
// An event is stored once (fund_events) with its figures in `params` (Decimals as strings); the app writes the ledger rows it
// stands for (src/core/fundevents/plan.ts) and rewrites them whenever it changes.

import type { FundEventRow } from "@/core/db/schema";
import { Decimal, type Dec } from "@/core/model/decimal";
import { isIsoDate, type IsoDate } from "@/core/model/dates";
import { FUND_EVENT_KINDS, type FundEventKind } from "@/core/model/enums";
import { t, type StringKey } from "@/strings";

/** Where a payout's money went: a bank credit in the ledger, or an account the app does not have. */
export type PaidTo =
  | {
      kind: "credit";
      txnId: string;
      /** What the credit was when ticked, so a re-imported statement's row can be found again. */
      accountId: string;
      date: IsoDate;
      amount: string;
      narration: string | null;
    }
  | { kind: "untracked" };

/** A wind-up tranche, a side pocket's payment, a fund-forced redemption: units go for an amount. */
export interface PayoutExtinguishParams {
  units: string;
  amount: string;
  /** Extinguishes every unit that remains (the figure in `units` is then only what the statement showed). */
  final: boolean;
  /** Names the bank credit's narration carries (the fund house's, or that of a distributor paying in its place). */
  paidBy: string[];
  paidTo: PaidTo;
}

/** A side pocket's interest, a recovery after the units are gone: money comes and the units stay. */
export interface PayoutKeepParams {
  amount: string;
  /** Income by default; a return of capital lowers the holding's cost by the amount instead. */
  treatment: "income" | "return_of_capital";
  incomeType: "DIVIDEND" | "INTEREST";
  paidBy: string[];
  paidTo: PaidTo;
}

/** Units of a segregated portfolio, allotted against the main fund's units held on the split date. */
export interface SidePocketParams {
  sideInstrumentId: string;
  /** Units allotted in all; null is one per unit of the main fund held, settled, on the date. */
  units: string | null;
  /** The side pocket's NAV on the split, and the whole fund's NAV just before it: the cost splits by their ratio. */
  navSide: string;
  navTotal: string;
}

/** The units of one scheme become units of another at a ratio, keeping their cost and purchase dates. */
export interface MergerParams {
  toInstrumentId: string;
  /** Units of the new scheme per unit of the old. */
  ratio: string;
}

interface Base {
  id: string;
  instrumentId: string;
  accountId: string;
  date: IsoDate;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export type FundEvent =
  | (Base & { kind: "payout_extinguish"; params: PayoutExtinguishParams })
  | (Base & { kind: "payout_keep"; params: PayoutKeepParams })
  | (Base & { kind: "side_pocket"; params: SidePocketParams })
  | (Base & { kind: "merger"; params: MergerParams });

export type FundEventParams = FundEvent["params"];

/** What the user saves: an event without its bookkeeping fields (kind still narrows params). */
export type FundEventDraft = FundEvent extends infer E ? (E extends FundEvent ? Omit<E, "id" | "createdAt" | "updatedAt"> & { id?: string } : never) : never;

const FUND_EVENT_LABEL_KEY: Record<FundEventKind, StringKey> = {
  payout_extinguish: "instruments.events.kind.payoutExtinguish",
  payout_keep: "instruments.events.kind.payoutKeep",
  side_pocket: "instruments.events.kind.sidePocket",
  merger: "instruments.events.kind.merger",
};

/** A kind of fund event as the pages name it; a kind stored before its label existed shows as it is stored. */
export const fundEventLabel = (kind: string): string => (Object.hasOwn(FUND_EVENT_LABEL_KEY, kind) ? t(FUND_EVENT_LABEL_KEY[kind as FundEventKind]) : kind);

const isDec = (v: unknown): v is string => {
  if (typeof v !== "string" || v.trim() === "") return false;
  try {
    return new Decimal(v).isFinite();
  } catch {
    return false;
  }
};
const dec = (v: string): Dec => new Decimal(v);
const words = (v: unknown): string[] => (Array.isArray(v) ? v.filter((w): w is string => typeof w === "string" && w.trim() !== "").map((w) => w.trim()) : []);

function paidTo(v: unknown): PaidTo | null {
  const p = v as Record<string, unknown> | null | undefined;
  if (!p || typeof p !== "object") return null;
  if (p.kind === "untracked") return { kind: "untracked" };
  if (p.kind !== "credit" || typeof p.txnId !== "string" || typeof p.accountId !== "string" || typeof p.date !== "string" || !isDec(p.amount)) return null;
  return { kind: "credit", txnId: p.txnId, accountId: p.accountId, date: p.date, amount: p.amount, narration: typeof p.narration === "string" ? p.narration : null };
}

/**
 * The problems with an event's figures, in the user's words; none when it can be applied. Checks only what the event says
 * itself; what it says about the ledger (units held on the day, the holding's cost) is the plan's to check.
 */
export function checkEvent(e: Pick<FundEvent, "kind" | "date" | "instrumentId" | "accountId"> & { params: unknown }): string[] {
  const out: string[] = [];
  if (!FUND_EVENT_KINDS.includes(e.kind)) return [t("instruments.eventCheck.notKind", { kind: String(e.kind) })];
  if (!isIsoDate(e.date)) out.push(t("instruments.eventCheck.date"));
  const p = (e.params ?? {}) as Record<string, unknown>;
  const positive = (k: string, missing: StringKey, notPositive: StringKey) => {
    if (!isDec(p[k])) out.push(t(missing));
    else if (!dec(p[k] as string).gt(0)) out.push(t(notPositive));
  };
  const amountPaid = () => positive("amount", "instruments.eventCheck.amountMissing", "instruments.eventCheck.amountNotPositive");
  const payee = () => {
    if (!paidTo(p.paidTo)) out.push(t("instruments.eventCheck.whereMissing"));
    else if ((p.paidTo as PaidTo).kind === "credit" && (p.paidTo as { accountId: string }).accountId === e.accountId) out.push(t("instruments.eventCheck.creditInOwnAccount"));
  };
  switch (e.kind) {
    case "payout_extinguish":
      amountPaid();
      if (p.final !== true) positive("units", "instruments.eventCheck.unitsCancelledMissing", "instruments.eventCheck.unitsCancelledNotPositive");
      else if (p.units !== undefined && p.units !== "" && !isDec(p.units)) out.push(t("instruments.eventCheck.unitsCancelledNotNumber"));
      payee();
      break;
    case "payout_keep":
      amountPaid();
      if (p.treatment !== "income" && p.treatment !== "return_of_capital") out.push(t("instruments.eventCheck.countsAsMissing"));
      if (p.incomeType !== "DIVIDEND" && p.incomeType !== "INTEREST") out.push(t("instruments.eventCheck.incomeTypeMissing"));
      payee();
      break;
    case "side_pocket":
      if (typeof p.sideInstrumentId !== "string" || p.sideInstrumentId === "") out.push(t("instruments.eventCheck.sideMissing"));
      else if (p.sideInstrumentId === e.instrumentId) out.push(t("instruments.eventCheck.sideIsFund"));
      if (p.units !== null && p.units !== undefined && p.units !== "") positive("units", "instruments.eventCheck.unitsAllottedMissing", "instruments.eventCheck.unitsAllottedNotPositive");
      if (!isDec(p.navTotal) || !dec(p.navTotal as string).gt(0)) out.push(t("instruments.eventCheck.navTotalMissing"));
      if (!isDec(p.navSide) || dec(p.navSide as string).lt(0)) out.push(t("instruments.eventCheck.navSideMissing"));
      else if (isDec(p.navTotal) && !dec(p.navSide as string).lt(dec(p.navTotal as string))) out.push(t("instruments.eventCheck.navSideTooHigh"));
      break;
    case "merger":
      if (typeof p.toInstrumentId !== "string" || p.toInstrumentId === "") out.push(t("instruments.eventCheck.targetMissing"));
      else if (p.toInstrumentId === e.instrumentId) out.push(t("instruments.eventCheck.targetIsFund"));
      positive("ratio", "instruments.eventCheck.ratioMissing", "instruments.eventCheck.ratioNotPositive");
      break;
  }
  return out;
}

/** A stored row as a typed event, or the reasons it cannot be read. */
export function parseFundEvent(row: FundEventRow): { event: FundEvent; problems: [] } | { event: null; problems: string[] } {
  const problems = checkEvent(row);
  if (problems.length > 0) return { event: null, problems };
  const p = row.params as Record<string, unknown>;
  const base: Base = { id: row.id, instrumentId: row.instrumentId, accountId: row.accountId, date: row.date, note: row.note, createdAt: row.createdAt, updatedAt: row.updatedAt };
  switch (row.kind) {
    case "payout_extinguish":
      return { event: { ...base, kind: "payout_extinguish", params: { units: isDec(p.units) ? (p.units as string) : "0", amount: p.amount as string, final: p.final === true, paidBy: words(p.paidBy), paidTo: paidTo(p.paidTo)! } }, problems: [] };
    case "payout_keep":
      return { event: { ...base, kind: "payout_keep", params: { amount: p.amount as string, treatment: p.treatment as PayoutKeepParams["treatment"], incomeType: p.incomeType as PayoutKeepParams["incomeType"], paidBy: words(p.paidBy), paidTo: paidTo(p.paidTo)! } }, problems: [] };
    case "side_pocket":
      return { event: { ...base, kind: "side_pocket", params: { sideInstrumentId: p.sideInstrumentId as string, units: isDec(p.units) ? (p.units as string) : null, navSide: p.navSide as string, navTotal: p.navTotal as string } }, problems: [] };
    case "merger":
      return { event: { ...base, kind: "merger", params: { toInstrumentId: p.toInstrumentId as string, ratio: p.ratio as string } }, problems: [] };
  }
}

/** The instrument an event moves units into, besides its own holding (a side pocket, a merger's scheme). */
export function otherInstrumentOf(e: { kind: FundEventKind; params: unknown }): string | null {
  const p = (e.params ?? {}) as Record<string, unknown>;
  if (e.kind === "side_pocket" && typeof p.sideInstrumentId === "string") return p.sideInstrumentId;
  if (e.kind === "merger" && typeof p.toInstrumentId === "string") return p.toInstrumentId;
  return null;
}
