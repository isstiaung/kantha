// What the Harvesting tab works out that is more than layout: what was left out and why, the caveats said once, each
// suggestion's details in sentences, and the words for the codes harvest.ts gives. No DOM, so vitest runs it.

import { D, ZERO, type Dec } from "@/core/model/decimal";
import { HARVEST_MIN_SHARE_OF_LIMIT, type GainHarvest, type HarvestCaveat, type HarvestReport, type HarvestSale, type HarvestSkipped, type LossHarvest } from "@/core/tax";
import { t, type StringKey } from "@/strings";
import { exactPercent, financialYear, list, money as plainMoney } from "@/strings/format";
import { priceTexts, unitsText } from "./whatIfView";

/** A list shows this many suggestions before "Show all". */
export const SUGGESTIONS_SHOWN_AT_ONCE = 10;
/** A left-out line names its holdings up to this many; over it, only how many. */
export const SKIPPED_NAMED_UP_TO = 5;

// -- what was left out ------------------------------------------------------------------------------------------------------

/** Why a holding is in neither list: the module's own counts and codes. */
export type HarvestSkipCode = "not_capital" | "loss_sets_off_nothing" | HarvestSkipped["code"];

export interface HarvestSkipRow {
  code: HarvestSkipCode;
  count: number;
  /** The holdings, where the module names them (those with no price or no exchange rate). */
  holdings: { accountId: string; instrumentId: string }[];
}

// The codes harvest.ts gives only as types, listed so that leaving one out does not compile.
const SKIPS: Record<HarvestSkipCode, true> = { not_capital: true, loss_sets_off_nothing: true, no_price: true, no_exchange_rate: true };
const CAVEATS: Record<HarvestCaveat, true> = {
  fresh_holding_period: true,
  charges_not_estimated: true,
  exit_load_not_known: true,
  price_stale: true,
  fmv_2018_missing: true,
  loss_lots_in_front: true,
  uses_up_losses: true,
  adds_tax_now: true,
  gain_lots_in_front: true,
  slab_rate_needed: true,
};
const STOPS: Record<GainHarvest["stoppedBy"], true> = { limit: true, short_term_lot: true, loss_lot: true, holding_end: true };
export const HARVEST_SKIP_CODES = Object.keys(SKIPS) as HarvestSkipCode[];
export const HARVEST_CAVEATS = Object.keys(CAVEATS) as HarvestCaveat[];
export const HARVEST_STOPS = Object.keys(STOPS) as GainHarvest["stoppedBy"][];

/** What was left out of both lists, a reason a row, only the reasons that happened. */
export function harvestSkips(report: Pick<HarvestReport, "leftOut">): HarvestSkipRow[] {
  const { notCapital, lossSetsOffNothing, unpriced } = report.leftOut;
  const of = (code: HarvestSkipped["code"]) => unpriced.filter((u) => u.code === code).map((u) => ({ accountId: u.accountId, instrumentId: u.instrumentId }));
  const rows: HarvestSkipRow[] = [
    { code: "not_capital", count: notCapital, holdings: [] },
    { code: "loss_sets_off_nothing", count: lossSetsOffNothing, holdings: [] },
    { code: "no_price", count: of("no_price").length, holdings: of("no_price") },
    { code: "no_exchange_rate", count: of("no_exchange_rate").length, holdings: of("no_exchange_rate") },
  ];
  return rows.filter((r) => r.count > 0);
}

const SKIP_NAMED: Record<HarvestSkipped["code"], StringKey> = { no_price: "tax.harvest.skipped.no_priceNamed", no_exchange_rate: "tax.harvest.skipped.no_exchange_rateNamed" };

/** A left-out line in words: how many and why, with the holdings' names when the module gives them and they are few. */
export function harvestSkipText(row: HarvestSkipRow, nameOf: (instrumentId: string) => string): string {
  if ((row.code === "no_price" || row.code === "no_exchange_rate") && row.holdings.length > 0 && row.holdings.length <= SKIPPED_NAMED_UP_TO) {
    const names = [...new Set(row.holdings.map((h) => nameOf(h.instrumentId)))].sort((x, y) => x.localeCompare(y));
    return t(SKIP_NAMED[row.code], { count: row.count, names: list(names) });
  }
  const key: StringKey = `tax.harvest.skipped.${row.code}`;
  return t(key, { count: row.count });
}

// -- caveats ----------------------------------------------------------------------------------------------------------------

/** A caveat in words. A caveat with no text in the English catalog does not compile. */
export function harvestCaveatText(caveat: HarvestCaveat): string {
  const key: StringKey = `tax.harvest.caveats.${caveat}`;
  return t(key);
}

/** Every caveat on any suggestion, once, in the module's own order: what the page says for the whole tab. */
export function harvestCaveats(report: Pick<HarvestReport, "gains" | "losses" | "combination">): HarvestCaveat[] {
  const seen = new Set<HarvestCaveat>([...report.gains, ...report.combination.picks, ...report.losses].flatMap((s) => s.caveats));
  return HARVEST_CAVEATS.filter((c) => seen.has(c));
}

/** Why a gain suggestion stops where it does, in words. */
export function stoppedByText(code: GainHarvest["stoppedBy"]): string {
  const key: StringKey = `tax.harvest.stopped.${code}`;
  return t(key);
}

// -- a suggestion's details -------------------------------------------------------------------------------------------------

/** Money in a sentence. The module gives some figures as another's negative, and nothing negated must not read "-₹0". */
const money = (v: Dec): string => plainMoney(v.isZero() ? ZERO : v);

/** A net gain as the loss it is: its sign turned, and nothing stays nothing (never a minus before a zero). */
const asLoss = (gain: Dec): Dec => (gain.isZero() ? ZERO : gain.neg());

function common(s: HarvestSale): string[] {
  const first = s.lots[0]?.acquired ?? null;
  return [
    t("tax.harvest.detail.units", { held: unitsText(s.unitsHeld), units: unitsText(s.units) }),
    first === null ? t("tax.harvest.detail.purchasesNoDay", { count: s.lots.length }) : t("tax.harvest.detail.purchases", { count: s.lots.length, from: first }),
    ...priceTexts(s.price),
  ];
}

/** A gain suggestion in sentences: the units and the price, why it stops there, and what the figures are made of. */
export function gainDetail(g: GainHarvest): string[] {
  const out = [...common(g), stoppedByText(g.stoppedBy)];
  out.push(t("tax.harvest.detail.covered", { gain: money(g.gain), covered: money(g.exemptionUsed) }));
  if (g.futureTaxSaved.gt(0)) out.push(t("tax.harvest.detail.futureTax", { rate: exactPercent(g.ratePercent), covered: money(g.exemptionUsed), saved: money(g.futureTaxSaved) }));
  if (g.lossesInPrefix.gt(0)) out.push(t("tax.harvest.detail.lossesInFront", { amount: money(g.lossesInPrefix) }));
  if (g.lossesUsedUp.gt(0)) out.push(t("tax.harvest.detail.lossesUsedUp", { amount: money(g.lossesUsedUp) }));
  if (g.taxAdded.gt(0)) out.push(t("tax.harvest.detail.taxNow", { amount: money(g.taxAdded) }));
  return out;
}

/** A loss suggestion in sentences: the units and the price, the loss by term, and what it does to the year. */
export function lossDetail(l: LossHarvest): string[] {
  const out = common(l);
  out.push(t("tax.harvest.detail.lossByTerm", { short: money(asLoss(l.shortTerm)), long: money(asLoss(l.longTerm)) }));
  if (l.coveredByExemption) out.push(t("tax.harvest.detail.coveredByLimit"));
  if (l.exemptionGivenUp.gt(0)) out.push(t("tax.harvest.detail.limitGivenUp", { amount: money(l.exemptionGivenUp) }));
  if (!l.complete) out.push(t("tax.harvest.detail.slabNotCounted", { amount: money(l.slabTaxableReduced) }));
  return out;
}

/** The best combination in sentences. */
export function combinationTexts(report: Pick<HarvestReport, "combination" | "fy">): string[] {
  const c = report.combination;
  if (c.picks.length === 0) return [];
  const out = [
    t("tax.harvest.together.summary", { count: c.picks.length, proceeds: money(c.proceeds), gain: money(c.gain), used: money(c.exemptionUsed), left: money(c.unusedAfter) }),
    c.taxAdded.gt(0) ? t("tax.harvest.together.taxNow", { tax: money(c.taxAdded), saved: money(c.futureTaxSaved) }) : t("tax.harvest.together.noTaxNow", { saved: money(c.futureTaxSaved) }),
  ];
  if (c.lossesUsedUp.gt(0)) out.push(t("tax.harvest.together.lossesUsedUp", { amount: money(c.lossesUsedUp) }));
  out.push(t("tax.harvest.together.rule", { share: exactPercent(D(HARVEST_MIN_SHARE_OF_LIMIT).times(100)), year: financialYear(report.fy) }));
  return out;
}

/** All the loss suggestions booked together, in sentences; none when there is at most one (the row says it). */
export function lossesTogetherTexts(report: Pick<HarvestReport, "lossesTogether">): string[] {
  const x = report.lossesTogether;
  if (x.count < 2) return [];
  const out = [t("tax.harvest.losses.together", { count: x.count, loss: money(x.loss), saved: money(x.taxSaved), short: money(x.lossCarried.shortTerm), long: money(x.lossCarried.longTerm) })];
  if (!x.complete) out.push(t("tax.harvest.losses.togetherSlab"));
  if (x.exemptionGivenUp.gt(0)) out.push(t("tax.harvest.losses.togetherLimit", { amount: money(x.exemptionGivenUp) }));
  out.push(t("tax.harvest.losses.togetherNote"));
  return out;
}

/** The rows a list shows: all of them, or the first few. */
export function firstRows<T>(rows: readonly T[], all: boolean, shown = SUGGESTIONS_SHOWN_AT_ONCE): T[] {
  return all || rows.length <= shown ? [...rows] : rows.slice(0, shown);
}
