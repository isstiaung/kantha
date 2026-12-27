// What the Settings tab works out for itself: which funds to ask about, the form for losses brought forward as filed, and
// how a proposal read off the latest filed return is worded beside the field it is for.
// Pure: no DOM. Every change is made by the journalled action `tax.setting`; this only shapes what is sent.

import type { AnalyticsContext } from "@/core/analytics";
import { indianFy } from "@/core/analytics/periods";
import { D, type Dec } from "@/core/model/decimal";
import { CARRY_FORWARD_YEARS, classify, type CapitalGainsReport, type CarriedLoss, type FundTaxKind, type ReasonCode, type SlabReason, type TaxSettingChange, type TaxSettings } from "@/core/tax";
import type { ReturnSuggestions } from "@/core/taxdocs/suggest";
import { t } from "@/strings";
import { exactPercent, financialYear, money, rupeesInWords } from "@/strings/format";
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

// -- what the latest filed return proposes ------------------------------------------------------------------------------------

/**
 * A proposal from the latest filed return (src/core/taxdocs/suggest.ts) as the tab shows it beside a field: its working in
 * sentences, and, only when it differs from what is set, the button that takes it. Nothing is set until that button is
 * pressed, and it sends the same journalled change the field itself sends.
 */
export interface ProposalView {
  lines: string[];
  action?: { label: string; change: TaxSettingChange };
}

const rate = (percent: string): string => exactPercent(D(percent));
const limit = (rupees: string): string => rupeesInWords(D(rupees));
const unsureLine = (reason: SlabReason | undefined, fy: number): string[] => (reason ? [t(`tax.suggest.unsure.${reason}`, { year: financialYear(fy) })] : []);

/**
 * What stops every proposal at once, said once for the two rates: no return on record, or the latest one not read whole.
 * Null when there is a return to read.
 */
export function noReturnNote(s: ReturnSuggestions): string | null {
  if (s.fy === null) return t("tax.suggest.none.no_return");
  if (!s.slab.ok && s.slab.why === "return_held") return t("tax.suggest.none.return_held", { year: financialYear(s.fy) });
  return null;
}

/** The slab rate the return proposes, or why it proposes none. Null when there is no return to read (`noReturnNote` says so). */
export function slabProposalView(s: ReturnSuggestions): ProposalView | null {
  if (s.fy === null || noReturnNote(s) !== null) return null;
  const year = financialYear(s.fy);
  const p = s.slab;
  if (!p.ok) return p.why === "no_return" || p.why === "return_held" ? null : { lines: [t(`tax.suggest.slab.none.${p.why}`, { year })] };
  const now = p.now ? [t("tax.suggest.slab.now", { year: financialYear(p.now.fy), rate: rate(p.now.percent) })] : [];
  if (p.matches) return { lines: [t("tax.suggest.slab.matches", { year, rate: rate(p.percent) }), ...now, ...unsureLine(p.reason, s.fy)] };
  const income = money(p.income);
  const band =
    p.percent === "0" && p.upTo !== null
      ? t("tax.suggest.slab.band.nil", { income, upTo: limit(p.upTo) })
      : p.upTo === null
        ? t("tax.suggest.slab.band.above", { income, rate: rate(p.percent), over: limit(p.over) })
        : t("tax.suggest.slab.band.between", { income, rate: rate(p.percent), over: limit(p.over), upTo: limit(p.upTo) });
  return {
    lines: [t(`tax.suggest.from.${s.regime ?? "unsaid"}`, { year }), band, ...(p.rebate ? [t("tax.suggest.slab.rebate")] : []), t("tax.suggest.caution", { year }), ...now, ...unsureLine(p.reason, s.fy)],
    action: { label: t("tax.suggest.slab.use", { rate: rate(p.percent) }), change: { what: "slabRate", percent: p.percent } },
  };
}

/** The surcharge the return proposes ("none" is one), or why it proposes none. Null when there is no return to read. */
export function surchargeProposalView(s: ReturnSuggestions): ProposalView | null {
  if (s.fy === null || noReturnNote(s) !== null) return null;
  const year = financialYear(s.fy);
  const p = s.surcharge;
  if (!p.ok) {
    if (p.why === "no_return" || p.why === "return_held") return null;
    if (p.why === "return_differs") return { lines: [p.stated ? t("tax.suggest.surcharge.none.returnOnly", { year }) : t("tax.suggest.surcharge.none.bandOnly", { year, rate: rate(p.percent) })] };
    return { lines: [t(`tax.suggest.surcharge.none.${p.why}`, { year })] };
  }
  const none = p.percent === "0";
  if (p.matches) return { lines: [none ? t("tax.suggest.surcharge.matchesNone", { year }) : t("tax.suggest.surcharge.matches", { year }), ...unsureLine(p.reason, s.fy)] };
  const income = money(p.income);
  const band =
    none && p.upTo !== null
      ? t("tax.suggest.surcharge.band.nil", { income, upTo: limit(p.upTo) })
      : p.upTo === null
        ? t("tax.suggest.surcharge.band.above", { income, rate: rate(p.percent), over: limit(p.over) })
        : t("tax.suggest.surcharge.band.between", { income, rate: rate(p.percent), over: limit(p.over), upTo: limit(p.upTo) });
  return {
    // the surcharge bands are the same under both regimes in most years, so the regime is not part of this working
    lines: [t("tax.suggest.from.unsaid", { year }), band, t("tax.suggest.caution", { year }), ...unsureLine(p.reason, s.fy)],
    action: { label: none ? t("tax.suggest.surcharge.useNone") : t("tax.suggest.surcharge.use", { rate: rate(p.percent) }), change: { what: "surchargeRate", percent: none ? null : p.percent } },
  };
}

/**
 * The losses the return carries forward into the next year, for the losses section, or why it proposes none. Null when
 * there is no return to read: the rates section has said so already.
 */
export function lossesProposalView(s: ReturnSuggestions): ProposalView | null {
  if (s.fy === null) return null;
  const year = financialYear(s.fy);
  const p = s.losses;
  if (!p.ok) {
    if (p.why === "no_return" || p.why === "return_held") return null;
    if (p.why === "earlier_years_carried") return { lines: [t("tax.suggest.losses.none.earlier_years_carried", { year, openYear: financialYear(p.openFy), shortTerm: money(p.shortTerm), longTerm: money(p.longTerm) })] };
    return { lines: [t(`tax.suggest.losses.none.${p.why}`, { year })] };
  }
  const openYear = financialYear(p.openFy);
  if (p.matches) return { lines: [t("tax.suggest.losses.matches", { year, openYear })] };
  const own = p.losses[0];
  return {
    lines: [own ? t("tax.suggest.losses.ownCarried", { year, openYear, shortTerm: money(D(own.shortTerm)), longTerm: money(D(own.longTerm)) }) : t("tax.suggest.losses.noneCarried", { year, openYear })],
    action: { label: t("tax.suggest.losses.use"), change: { what: "openingLosses", fy: p.openFy, losses: p.losses } },
  };
}
