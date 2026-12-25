// What the Settings tab works out for itself: which funds to ask about, and the form for losses brought forward as filed.
// Pure: no DOM. Every change is made by the journalled action `tax.setting`; this only shapes what is sent.

import type { AnalyticsContext } from "@/core/analytics";
import { indianFy } from "@/core/analytics/periods";
import type { Dec } from "@/core/model/decimal";
import { CARRY_FORWARD_YEARS, classify, type CapitalGainsReport, type CarriedLoss, type FundTaxKind, type ReasonCode, type TaxSettingChange, type TaxSettings } from "@/core/tax";
import { FUND_NOT_CLASSED, isDust } from "./year";

/** A number as typed in a field of money or percent: commas, spaces, a rupee or a percent sign are fine and are not part of it. */
export const typedNumber = (text: string): string => text.replace(/[,₹%\s]/g, "");

// -- how a fund is taxed ------------------------------------------------------------------------------------------------------

export interface FundChoice {
  /** `taxKey`: what the choice is kept under. */
  key: string;
  /** The fund's name as the app has it; its key when no instrument has that key any more. */
  name: string;
  /** The owner's choice; null: left to the app. */
  chosen: FundTaxKind | null;
  /** What the app reads the fund as by itself, and why it is not sure; null when the fund is not in the app any more. */
  appKind: FundTaxKind | null;
  reason: ReasonCode | null;
}

/**
 * The funds the tab lists: every fund in the ledger that the app cannot class for sure by itself, and every fund the owner
 * has already chosen for. By name.
 */
export function fundChoices(a: Pick<AnalyticsContext, "txns" | "ctx">, fundKinds: TaxSettings["fundKinds"]): FundChoice[] {
  // the account a fund is first seen in says whether it is a capital asset at all (a retirement account's is not)
  const accountOf = new Map<string, string>();
  for (const txn of a.txns) if (txn.instrumentId !== null && !accountOf.has(txn.instrumentId)) accountOf.set(txn.instrumentId, txn.accountId);
  const out = new Map<string, FundChoice>();
  for (const [id, instrument] of a.ctx.instruments) {
    if (instrument.kind !== "mf" && instrument.kind !== "etf") continue;
    const accountId = accountOf.get(id);
    const read = classify(instrument, accountId === undefined ? null : (a.ctx.accounts.get(accountId)?.type ?? null));
    if (!read.capital) continue;
    const chosen = fundKinds[read.key] ?? null;
    const unsure = read.reason !== null && FUND_NOT_CLASSED.includes(read.reason);
    // a fund nothing was ever bought of is asked about only once the owner has chosen for it
    if (chosen === null && !(unsure && accountId !== undefined)) continue;
    if (!out.has(read.key)) out.set(read.key, { key: read.key, name: instrument.name, chosen, appKind: read.fundKind, reason: unsure ? read.reason : null });
  }
  for (const [key, chosen] of Object.entries(fundKinds)) if (!out.has(key)) out.set(key, { key, name: key, chosen, appKind: null, reason: null });
  return [...out.values()].sort((x, y) => x.name.localeCompare(y.name) || x.key.localeCompare(y.key));
}

// -- losses brought forward as filed ------------------------------------------------------------------------------------------

export interface LossDraftRow {
  /** The financial year the loss arose in; null: not chosen yet. */
  fy: number | null;
  shortTerm: string;
  longTerm: string;
}

/** The form for the losses brought forward into one financial year. */
export interface LossDraft {
  /** The financial year the losses open. */
  openFy: number;
  rows: LossDraftRow[];
}

const BLANK_ROW: LossDraftRow = { fy: null, shortTerm: "", longTerm: "" };
const amountText = (d: Dec): string => d.toDecimalPlaces(2).toFixed();
const rowsOf = (losses: readonly CarriedLoss[]): LossDraftRow[] => [...losses].sort((x, y) => x.fy - y.fy).map((l) => ({ fy: l.fy, shortTerm: amountText(l.shortTerm), longTerm: amountText(l.longTerm) }));

/**
 * The form a financial year opens with: the losses already entered as filed for it; else the app's own working for that year
 * (losses of a rupee or more), for the owner to correct; else one empty line.
 */
export function lossDraft(openFy: number, filed: TaxSettings["openingLosses"], report: Pick<CapitalGainsReport, "years">): LossDraft {
  const entered = filed[openFy];
  if (entered !== undefined) return { openFy, rows: entered.length > 0 ? rowsOf(entered) : [{ ...BLANK_ROW }] };
  const own = (report.years.find((y) => y.fy === openFy)?.losses.carriedIn ?? []).filter((l) => !isDust(l.shortTerm) || !isDust(l.longTerm));
  return { openFy, rows: own.length > 0 ? rowsOf(own) : [{ ...BLANK_ROW }] };
}

/**
 * The form as the change to make. An empty amount is zero; a line with no year and no amount is left out; a line with an
 * amount and no year is sent as it is, and the core's check says what is wrong with it.
 */
export function lossChange(draft: LossDraft): TaxSettingChange {
  const losses = draft.rows
    .map((r) => ({ fy: r.fy, shortTerm: typedNumber(r.shortTerm), longTerm: typedNumber(r.longTerm) }))
    .filter((r) => r.fy !== null || r.shortTerm !== "" || r.longTerm !== "")
    .map((r) => ({ fy: r.fy ?? 0, shortTerm: r.shortTerm || "0", longTerm: r.longTerm || "0" }));
  return { what: "openingLosses", fy: draft.openFy, losses };
}

/** The years a loss brought forward into `openFy` can be of: the eight before it, newest first (an older loss has lapsed). */
export function lossYearOptions(openFy: number): number[] {
  return Array.from({ length: CARRY_FORWARD_YEARS }, (_, i) => openFy - 1 - i);
}

/**
 * The financial years losses can be entered as brought forward into: from the first year the ledger has a sale in (or eight
 * years back when it has none) to the current one, newest first. The current year is first: it is the one the last return
 * filed carries its losses into.
 */
export function openingYearOptions(report: Pick<CapitalGainsReport, "years">, today: string): number[] {
  const now = indianFy(today);
  const first = Math.min(report.years[0]?.fy ?? now - CARRY_FORWARD_YEARS, now);
  return Array.from({ length: now - first + 1 }, (_, i) => now - i);
}

/** The years that have losses entered as filed, newest first, each with its lines oldest first. */
export function filedLosses(filed: TaxSettings["openingLosses"]): { openFy: number; losses: CarriedLoss[] }[] {
  return Object.entries(filed)
    .map(([fy, losses]) => ({ openFy: Number(fy), losses: [...losses].sort((x, y) => x.fy - y.fy) }))
    .sort((x, y) => y.openFy - x.openFy);
}
