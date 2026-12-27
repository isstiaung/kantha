// What the owner's tax settings could be, read off the latest filed return on record: the marginal slab rate, the surcharge
// rate, and the capital losses the return carries forward. A PROPOSAL only: nothing here writes a setting. The Tax page shows
// each with its working beside the field it is for, and the owner takes it with one click through the same journalled
// `tax.setting` the field itself uses, or leaves it.
//
// What a proposal is, and is not:
//   - It is LAST year's position: the band the return's own slab-rate income fell in, under the regime the return was filed
//     under, by that year's table (src/core/tax/slabs.ts). This year's income may differ and a Budget can move the bands; where
//     the table has the current year and the same income would fall in another band there, the proposal says so.
//   - The return that counts is the one that stands (`taxDocsInForce`) for the latest financial year a return is on record for.
//   - No proposal, with the reason, when: no return is on record; the return was held; it does not say its regime; it states no
//     income taxed at slab rates; the income is in a stretch of the old regime where the rate depends on age (the app does not
//     keep the owner's age and does not ask); the year is not in the table.
//   - Surcharge: the band of the return's total income, checked against the return itself: a band with a surcharge and a return
//     with none (or the other way round) is no proposal. Over ₹2 crore the rate depends on how much of the income is capital
//     gains and dividends: no proposal.
//   - Losses: Schedule CFL says, per head, what is carried forward in total and what of it is the year's own loss; which earlier
//     year a brought-forward loss is of stands in rows whose year the reader does not establish. So a proposal is made only
//     where no year needs telling: the return carries no capital loss forward (none into the next year), or all it carries is
//     the year's own loss (one line, of the return's year). Anything else is no proposal, with the two totals for the owner.
//
// Pure TS: no DB, no Tauri, no DOM.

import { indianFy } from "@/core/analytics/periods";
import type { IsoDate } from "@/core/model/dates";
import { ZERO, type Dec } from "@/core/model/decimal";
import type { CarriedLoss } from "@/core/tax/gains";
import type { FiledLoss, TaxSettings } from "@/core/tax/settings";
import { marginalSlabRate, surchargeRate, type SlabReason, type TaxRegime } from "@/core/tax/slabs";
import { taxDocsInForce, type DatedTaxDoc } from "./store";
import type { TaxDoc } from "./types";

/** The return's entries a proposal reads, by the reader's codes (itr.ts): stable across years and across JSON and XML. */
export const SUGGEST_CODES = {
  /** What was taxed at slab rates: total income less income at special rates. The schedule layout (ITR-2, ITR-3) states it. */
  slabIncome: "PartB-TI.AggregateIncome",
  totalIncome: "PartB-TI.TotalIncome",
  surcharge: "PartB-TTI.TotalSurcharge",
  rebate: "PartB-TTI.Rebate87A",
  /** Kept by the reader for every return of the schedule layout, nil or not: says the return has its loss schedules. */
  lossesCarried: "PartB-TI.LossesOfCurrentYearCarriedFwd",
  carriedShortTerm: "ScheduleCFL.TotalLossCFSummary.TotalSTCGPTILossCF",
  carriedLongTerm: "ScheduleCFL.TotalLossCFSummary.TotalLTCGPTILossCF",
  ownShortTerm: "ScheduleCFL.CurrentAYloss.TotalSTCGPTILossCF",
  ownLongTerm: "ScheduleCFL.CurrentAYloss.TotalLTCGPTILossCF",
} as const;

/** Why there is no proposal at all: nothing to read one from. */
export type NoReturn =
  /** No filed return is on record. */
  | "no_return"
  /** The latest return was not read whole. */
  | "return_held";

export type NoSlabProposal =
  | NoReturn
  /** The return does not say which regime it was filed under. */
  | "regime_not_stated"
  /** The return states neither an income taxed at slab rates nor, with nothing at special rates, a total income. */
  | "income_not_stated"
  /** The old regime up to ₹5 lakh: the rate there depends on age. */
  | "depends_on_age"
  /** The slab table has no row for the return's year and regime. */
  | "year_not_in_table";

export type SlabProposal =
  | {
      ok: true;
      /** The band's rate, percent: what the button sets. */
      percent: string;
      /** The band: income over `over`, up to `upTo` (null: no upper limit). */
      over: string;
      upTo: string | null;
      /** The return's own income taxed at slab rates: the owner's figure, shown to the owner only. */
      income: Dec;
      /** The table's row is sure; else why not. */
      sure: boolean;
      reason?: SlabReason;
      /** The return took the rebate under section 87A: the band's rate was not what the income bore. */
      rebate: boolean;
      /** The rate set already is this one. */
      matches: boolean;
      /** The current financial year, when it is later than the return's and the same income falls in a band with another rate there. */
      now?: { fy: number; percent: string };
    }
  | { ok: false; why: NoSlabProposal };

export type NoSurchargeProposal =
  | NoReturn
  | "regime_not_stated"
  /** The return states no total income. */
  | "income_not_stated"
  | "year_not_in_table"
  /** Total income over ₹2 crore: the rate depends on how much of it is capital gains at special rates and dividends. */
  | "depends_on_kinds_of_income"
  /** The band carries a surcharge and the return states none, or the return states one and the band carries none. */
  | "return_differs";

export type SurchargeProposal =
  | {
      ok: true;
      /** Percent of tax; "0": no surcharge. */
      percent: string;
      over: string;
      upTo: string | null;
      /** The return's own total income: the owner's figure, shown to the owner only. */
      income: Dec;
      sure: boolean;
      reason?: SlabReason;
      matches: boolean;
    }
  | { ok: false; why: Exclude<NoSurchargeProposal, "return_differs"> }
  | { ok: false; why: "return_differs"; /** The band's rate, percent. */ percent: string; /** Whether the return states a surcharge. */ stated: boolean };

export type NoLossesProposal =
  | NoReturn
  /** A return with no schedule of losses carried forward (ITR-1, ITR-4). */
  | "losses_not_stated"
  /** The return carries forward losses of earlier years: which year each is of is not established. */
  | "earlier_years_carried";

export type LossesProposal =
  | {
      ok: true;
      /** The financial year the losses open: the one after the return's. */
      openFy: number;
      /** What `{ what: "openingLosses", fy: openFy, losses }` takes; empty: the return carries no capital loss forward. */
      losses: FiledLoss[];
      /** What is entered as filed for `openFy` already is this. */
      matches: boolean;
    }
  | { ok: false; why: Exclude<NoLossesProposal, "earlier_years_carried"> }
  | { ok: false; why: "earlier_years_carried"; openFy: number; /** What the return carries forward in all. */ shortTerm: Dec; longTerm: Dec };

export interface ReturnSuggestions {
  /** The return the proposals are read from: its financial year, regime and form. Null year: no return on record. */
  fy: number | null;
  regime?: TaxRegime;
  form?: string;
  slab: SlabProposal;
  surcharge: SurchargeProposal;
  losses: LossesProposal;
}

/** What a proposal reads of a document. `warnings`: the notes that hold a file; a document on record has none (store.ts). */
export type SuggestDoc = Pick<TaxDoc, "kind" | "fy" | "asOf" | "entries"> & Partial<Pick<TaxDoc, "regime" | "form" | "warnings">> & DatedTaxDoc;

const amountAt = (doc: SuggestDoc, code: string): Dec | null => doc.entries.find((e) => e.code === code && e.basis === "filed")?.amount ?? null;

/** The latest financial year's return that stands, or null. */
export function latestReturn<T extends SuggestDoc>(docs: readonly T[]): T | null {
  const returns = taxDocsInForce(docs.filter((d) => d.kind === "itr"));
  return returns.length > 0 ? returns[returns.length - 1]!.inForce : null;
}

function slabProposal(doc: SuggestDoc, settings: Pick<TaxSettings, "slabRate">, nowFy: number | null): SlabProposal {
  if (!doc.regime) return { ok: false, why: "regime_not_stated" };
  // a return that states no slab-rate income and nothing at special rates (the flat layout of ITR-1 and ITR-4) taxes all of
  // its total income at slab rates
  const income = amountAt(doc, SUGGEST_CODES.slabIncome) ?? (doc.entries.some((e) => e.topic === "income.special") ? null : amountAt(doc, SUGGEST_CODES.totalIncome));
  if (income === null) return { ok: false, why: "income_not_stated" };
  const rate = marginalSlabRate(doc.fy, doc.regime, income);
  if (!rate.ok) return { ok: false, why: rate.why };
  const rebate = amountAt(doc, SUGGEST_CODES.rebate)?.gt(0) ?? false;
  const later = nowFy !== null && nowFy > doc.fy ? marginalSlabRate(nowFy, doc.regime, income) : null;
  return {
    ok: true,
    percent: rate.percent,
    over: rate.over,
    upTo: rate.upTo,
    income,
    sure: rate.sure,
    ...(rate.reason ? { reason: rate.reason } : {}),
    rebate,
    matches: settings.slabRate !== null && settings.slabRate.eq(rate.percent),
    ...(later?.ok && later.percent !== rate.percent ? { now: { fy: nowFy!, percent: later.percent } } : {}),
  };
}

function surchargeProposal(doc: SuggestDoc, settings: Pick<TaxSettings, "surchargeRate">): SurchargeProposal {
  const total = amountAt(doc, SUGGEST_CODES.totalIncome);
  if (total === null) return { ok: false, why: "income_not_stated" };
  // the surcharge bands of the two regimes are the same in most years: a return that does not say its regime still has a rate then
  const tried = (doc.regime ? [doc.regime] : (["old", "new"] as const)).map((regime) => surchargeRate(doc.fy, regime, total));
  const band = tried[0]!;
  if (!doc.regime) {
    const other = tried[1]!;
    // neither regime has a rate, for the one reason: that reason, not the regime, is what stops the proposal
    if (!band.ok && !other.ok && band.why === other.why) return { ok: false, why: band.why };
    const same = band.ok && other.ok && band.percent === other.percent && band.over === other.over && band.upTo === other.upTo;
    if (!same) return { ok: false, why: "regime_not_stated" };
  }
  if (!band.ok) return { ok: false, why: band.why };
  const stated = amountAt(doc, SUGGEST_CODES.surcharge)?.gt(0) ?? false;
  if (stated !== (band.percent !== "0")) return { ok: false, why: "return_differs", percent: band.percent, stated };
  const unsure = tried.find((r) => r.ok && !r.sure);
  return { ok: true, percent: band.percent, over: band.over, upTo: band.upTo, income: total, sure: !unsure, ...(unsure?.ok && unsure.reason ? { reason: unsure.reason } : {}), matches: settings.surchargeRate.eq(band.percent) };
}

const sameLosses = (entered: readonly CarriedLoss[] | undefined, losses: readonly FiledLoss[]): boolean =>
  entered !== undefined && entered.length === losses.length && losses.every((l) => entered.some((e) => e.fy === l.fy && e.shortTerm.eq(l.shortTerm) && e.longTerm.eq(l.longTerm)));

function lossesProposal(doc: SuggestDoc, settings: Pick<TaxSettings, "openingLosses">): LossesProposal {
  if (amountAt(doc, SUGGEST_CODES.lossesCarried) === null) return { ok: false, why: "losses_not_stated" };
  const openFy = doc.fy + 1;
  // the reader keeps a cell of Schedule CFL only when it is not nil
  const shortTerm = amountAt(doc, SUGGEST_CODES.carriedShortTerm) ?? ZERO;
  const longTerm = amountAt(doc, SUGGEST_CODES.carriedLongTerm) ?? ZERO;
  const ownShort = amountAt(doc, SUGGEST_CODES.ownShortTerm) ?? ZERO;
  const ownLong = amountAt(doc, SUGGEST_CODES.ownLongTerm) ?? ZERO;
  if (!shortTerm.eq(ownShort) || !longTerm.eq(ownLong)) return { ok: false, why: "earlier_years_carried", openFy, shortTerm, longTerm };
  const losses: FiledLoss[] = shortTerm.isZero() && longTerm.isZero() ? [] : [{ fy: doc.fy, shortTerm: shortTerm.toFixed(), longTerm: longTerm.toFixed() }];
  return { ok: true, openFy, losses, matches: sameLosses(settings.openingLosses[openFy], losses) };
}

/**
 * The proposals from the documents on record, beside what is set. `today` says which financial year is the current one (for
 * the note that the same income falls in another band now); without it no such note is made.
 */
export function suggestFromReturn(docs: readonly SuggestDoc[], settings: Pick<TaxSettings, "slabRate" | "surchargeRate" | "openingLosses">, today?: IsoDate): ReturnSuggestions {
  const doc = latestReturn(docs);
  if (!doc) return { fy: null, slab: { ok: false, why: "no_return" }, surcharge: { ok: false, why: "no_return" }, losses: { ok: false, why: "no_return" } };
  const about = { fy: doc.fy, ...(doc.regime ? { regime: doc.regime } : {}), ...(doc.form ? { form: doc.form } : {}) };
  if ((doc.warnings?.length ?? 0) > 0) return { ...about, slab: { ok: false, why: "return_held" }, surcharge: { ok: false, why: "return_held" }, losses: { ok: false, why: "return_held" } };
  return { ...about, slab: slabProposal(doc, settings, today ? indianFy(today) : null), surcharge: surchargeProposal(doc, settings), losses: lossesProposal(doc, settings) };
}
