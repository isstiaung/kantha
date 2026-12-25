// Harvesting for the financial year a day falls in: gains up to the yearly tax-free limit on long-term equity, and losses
// that can be booked. Pure TS: no DB, no Tauri, no DOM. Built on capitalGains, taxLines and settleYears through whatIf.ts.
//
// A sale takes the oldest units first, per account and instrument (the app's lots, as realisedPnl replays them), so every
// suggestion is "sell this many units of this holding": a FIFO prefix. A lot in front cannot be skipped.
//
// THE RULES (none names a holding, a fund house or an owner's row):
//
//  1. The unused limit is the year's limit less what the year's settlement already used, after everything sold up to the day
//     and every set-off (losses first, as the settlement applies them).
//  2. A gain suggestion is for a holding whose FIFO queue STARTS with lots that are long-term under s.112A on the day. Only
//     that run of lots is sold: it ends before the first short-term lot. Within the run the sale goes as far as the unused
//     limit allows and no further; a loss lot inside the run is sold with the rest (its loss nets against the gains), and the
//     sale stops at the point of the run where the gain is highest when the limit is not reached. Units are cut DOWN to the
//     decimal places the holding's own lots carry (a share's are whole).
//  3. The future tax a gain suggestion saves is the rate on those gains times the part the exemption covers: bought back, the
//     units cost that much more. Losses the sale uses up on the way (this year's or brought forward, which the settlement
//     sets off before the exemption) are shown, not counted as saved.
//  4. The best combination is GREEDY BY GAIN PER RUPEE SOLD: holdings in the order of exempt gain over proceeds of their own
//     suggestion, highest first; each takes what is left of the limit after the ones before it. A holding that would use
//     less than 1% of the year's limit is not added, and the list ends once less than that is left: units cut down to whole
//     ones leave a few rupees of the limit over, and nobody sells a thousandth of a fund unit to fill them.
//  5. A loss suggestion is for a holding whose FIFO queue starts with a lot at a loss on the day (not one whose
//     loss sets off nothing, as where a gain would be exempt; not a holding that is not a capital asset). It sells the smallest prefix that books the most loss. The
//     tax it saves this year is the year's estimate without the sale less the estimate with it, so a long-term loss helps
//     only against long-term gains by itself; what is not used this year is carried forward and shown.
//  6. The two lists are worked out SEPARATELY, each against the year as it stands. Done together they can cancel: a booked
//     loss is set off before the exemption, so it can eat gains the exemption would have covered for nothing. A loss
//     suggestion whose saving is nothing for that reason is flagged (`coveredByExemption`), and `exemptionGivenUp` says how
//     much of the exemption a loss would put out of use in any case.
//
// What a suggestion costs to do is data for the page to word (`caveats`): bought back, the units start a fresh holding
// period; brokerage, STT and other charges are not estimated; a fund's exit load is not known to the app.
//
// One capitalGains for the year as it stands; then per holding a replay of its own instrument's rows only, and settleYears
// over the year's lines for each candidate (whatIf.ts: saleLines, yearWith).

import type { Instrument } from "@/core/db/schema";
import { Decimal, D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, type IsoDate } from "@/core/model/dates";
import type { AnalyticsContext } from "@/core/analytics/context";
import { indianFy } from "@/core/analytics/periods";
import { classify } from "./classify";
import type { CapitalGainsOptions, TaxLine, TaxNeed, YearSettlement } from "./gains";
import type { ReasonCode, TaxClass } from "./rules";
import {
  WHAT_IF_WAIT_DAYS,
  baseYear,
  inPortfolio,
  ledgerOn,
  lossTotals,
  lotsOf,
  openHoldings,
  priceOn,
  reasonsOf,
  saleLines,
  taxBase,
  taxChange,
  yearWith,
  type HypotheticalSale,
  type LossTotals,
  type TaxBase,
  type WhatIfLot,
  type WhatIfPrice,
} from "./whatIf";

export type HarvestOptions = CapitalGainsOptions;

/** The combination adds no holding that would use less than this share of the year's limit (rule 4). */
export const HARVEST_MIN_SHARE_OF_LIMIT = "0.01";

export type HarvestCaveat =
  | "fresh_holding_period" // bought back, the units are short-term again from the day they are bought
  | "charges_not_estimated" // brokerage, STT, stamp duty and other charges on the sale and on buying back are not in any figure
  | "exit_load_not_known" // a fund may charge an exit load: the app does not know it
  | "price_stale" // the price or the exchange rate used is older than the app takes for a current value
  | "fmv_2018_missing" // a lot bought up to 31 Jan 2018 has no value for that day: its gain is at the actual cost, so too high
  | "loss_lots_in_front" // FIFO puts lots at a loss among the lots sold: their loss nets against the gains
  | "uses_up_losses" // losses of this year or brought forward are set off against the gain first: they are used up
  | "adds_tax_now" // the sale adds tax this year all the same
  | "gain_lots_in_front" // FIFO puts lots at a gain among the lots sold for a loss
  | "slab_rate_needed"; // gains at slab rates change and no slab rate was given: the tax saved leaves them out

/** One suggested sale: a FIFO prefix of one holding on the day. */
export interface HarvestSale {
  accountId: string;
  instrumentId: string;
  /** `taxKey` of the instrument. */
  instrumentKey: string;
  taxClass: TaxClass;
  listed: boolean;
  unitsHeld: Dec;
  units: Dec;
  /** The price and the day it is of. */
  price: WhatIfPrice;
  /** units × price in INR, nothing taken off. */
  proceeds: Dec;
  /** The lots the sale takes, oldest first. */
  lots: WhatIfLot[];
  caveats: HarvestCaveat[];
  /** A 31 Jan 2018 value the lots needed and did not have. */
  needs: TaxNeed[];
  sure: boolean;
  reasons: ReasonCode[];
}

export interface GainHarvest extends HarvestSale {
  /** The gain for tax the sale realises: the gain lots less any loss lots FIFO puts among them (`lossesInPrefix`). */
  gain: Dec;
  lossesInPrefix: Dec;
  /** Of the gain: what the yearly exemption covers, and what losses were set off against first (used up). */
  exemptionUsed: Dec;
  lossesUsedUp: Dec;
  /** The year's estimate with the sale less without it: nothing when the gain fits the limit. */
  taxAdded: Dec;
  /** The rate on these gains, percent, and that rate on `exemptionUsed`: the tax a later sale no longer bears. */
  ratePercent: Dec;
  futureTaxSaved: Dec;
  /** Why the sale stops where it does: the limit is used up; the next lot is short-term; the next lots only lower the gain; nothing is left. */
  stoppedBy: "limit" | "short_term_lot" | "loss_lot" | "holding_end";
}

export interface LossHarvest extends HarvestSale {
  /** The loss the sale books, a positive figure, and its parts by term as net gains for tax (a loss is negative). */
  loss: Dec;
  shortTerm: Dec;
  longTerm: Dec;
  /** The year's estimate without the sale less with it. */
  taxSaved: Dec;
  /** Gains at slab rates the sale takes away after set-off; taxed in `taxSaved` only when a slab rate was given. */
  slabTaxableReduced: Dec;
  complete: boolean;
  /** What the sale adds to the losses carried to the next year. */
  lossCarried: LossTotals;
  /** How much less of the yearly exemption the year uses with the sale: gains the exemption covered for nothing, now eaten by the loss. */
  exemptionGivenUp: Dec;
  /** The saving is nothing ONLY because the loss goes against gains the exemption already covered. */
  coveredByExemption: boolean;
}

export interface HarvestSkipped {
  accountId: string;
  instrumentId: string;
  code: "no_price" | "no_exchange_rate";
}

export interface HarvestReport {
  day: IsoDate;
  fy: number;
  /** The yearly limit on long-term equity gains (null before FY 2018-19), what the year has used and what is left. */
  exemption: { limit: Dec | null; used: Dec; unused: Dec; sure: boolean };
  /** The year as it stands: every difference is taken from it. */
  year: YearSettlement;
  /** Per holding ALONE against the year as it stands, the most tax saved first. They do not add up: each wants the same limit. */
  gains: GainHarvest[];
  /** Holdings that fit the limit together, by the stated rule; each pick is sized after the ones before it. */
  combination: {
    rule: "greedy_gain_per_rupee_sold";
    picks: GainHarvest[];
    proceeds: Dec;
    gain: Dec;
    exemptionUsed: Dec;
    unusedAfter: Dec;
    lossesUsedUp: Dec;
    futureTaxSaved: Dec;
    taxAdded: Dec;
  };
  /** Per holding ALONE against the year as it stands, the most tax saved first. */
  losses: LossHarvest[];
  /** Every loss suggestion booked together: the savings of each alone do not add up. */
  lossesTogether: { count: number; loss: Dec; taxSaved: Dec; complete: boolean; lossCarried: LossTotals; exemptionGivenUp: Dec };
  /** Capital holdings looked at; and what was left out: holdings that are not capital assets, those whose loss would set off nothing, holdings with no price. */
  holdings: number;
  leftOut: { notCapital: number; lossSetsOffNothing: number; unpriced: HarvestSkipped[] };
  /** Always: the two lists are worked out apart, and bought-back units are counted at the same price. */
  notes: readonly ["lists_worked_out_separately"];
  rowsAfterDay: number;
}

interface Holding {
  accountId: string;
  instrument: Instrument;
  key: string;
  taxClass: TaxClass;
  listed: boolean;
  unitsHeld: Dec;
  decimals: number;
  price: WhatIfPrice;
  /** Everything held sold on the day: one line per open lot, oldest first. */
  lines: TaxLine[];
}

const sum = (lines: readonly TaxLine[], of: (l: TaxLine) => Dec): Dec => lines.reduce((acc, l) => acc.plus(of(l)), ZERO);
const poolTaxable = (y: YearSettlement): Dec => y.buckets.reduce((acc, b) => (b.charge === "112A" && b.term === "long" ? acc.plus(b.taxable) : acc), ZERO);
const unabsorbed = (y: YearSettlement): Dec => [...y.losses.carriedOut, ...y.losses.lapsed].reduce((acc, l) => acc.plus(l.shortTerm).plus(l.longTerm), ZERO);

/**
 * Gains to realise within the yearly tax-free limit and losses to book, for the financial year `day` falls in, from the
 * holdings open at the end of `day`. See the rules at the top of the file.
 */
export function harvest(analytics: AnalyticsContext, day: IsoDate, options: HarvestOptions = {}): HarvestReport {
  const ledger = ledgerOn(analytics, day);
  const fy = indianFy(day);
  const base: TaxBase = taxBase(ledger, options, fy);
  const year = baseYear(base, fy);
  const ctx = analytics.ctx;
  const horizon = addDays(day, WHAT_IF_WAIT_DAYS);
  const settle = (extra: readonly TaxLine[]): YearSettlement => yearWith(base, fy, extra);

  // -- the holdings open on the day, each sold whole once to see its lots -----------------------------------------------------
  const holdings: Holding[] = [];
  const unpriced: HarvestSkipped[] = [];
  let notCapital = 0;
  const saleOf = (h: Pick<Holding, "accountId" | "instrument" | "price">, units: Dec, tag: string): HypotheticalSale => ({
    id: `hypothetical:${tag}:${h.accountId}:${h.instrument.id}`,
    accountId: h.accountId,
    instrumentId: h.instrument.id,
    day,
    units,
    amount: units.times(h.price.perUnit),
    currency: h.price.currency,
    rateToInr: h.price.rateToInr,
  });
  const instruments = ledger
    .instrumentIds()
    .map((id) => ctx.instruments.get(id))
    .filter((i): i is Instrument => i !== undefined && inPortfolio(analytics, i))
    .sort((x, y) => x.id.localeCompare(y.id));
  for (const instrument of instruments) {
    const found: Holding[] = [];
    for (const open of openHoldings(ledger, instrument.id).sort((x, y) => x.accountId.localeCompare(y.accountId))) {
      const cls = classify(instrument, ctx.accounts.get(open.accountId)?.type ?? null, options.fundKinds);
      if (!cls.capital) {
        notCapital++;
        continue;
      }
      const priced = priceOn(ledger, open.accountId, instrument, open.units);
      if (!priced.ok) {
        unpriced.push({ accountId: open.accountId, instrumentId: instrument.id, code: priced.code });
        continue;
      }
      found.push({ accountId: open.accountId, instrument, key: cls.key, taxClass: cls.taxClass, listed: cls.listed, unitsHeld: open.units, decimals: open.decimals, price: priced.price, lines: [] });
    }
    if (found.length === 0) continue;
    const whole = found.map((h) => saleOf(h, h.unitsHeld, "all"));
    const { lines } = saleLines(ledger, whole, options);
    found.forEach((h, n) => {
      h.lines = lines.get(whole[n]!.id) ?? [];
      if (h.lines.length > 0) holdings.push(h);
      else unpriced.push({ accountId: h.accountId, instrumentId: h.instrument.id, code: "no_exchange_rate" });
    });
  }

  /** The lines of a sale of the first `units` of a holding, and the suggestion's common part. */
  const prefix = (h: Holding, units: Dec, tag: string): { lines: TaxLine[]; common: HarvestSale; after: (already: readonly TaxLine[]) => YearSettlement } => {
    const sale = saleOf(h, units, tag);
    const made = saleLines(ledger, [sale], options);
    const lines = made.lines.get(sale.id) ?? [];
    const caveats = new Set<HarvestCaveat>(["fresh_holding_period", "charges_not_estimated"]);
    if (h.instrument.kind === "mf") caveats.add("exit_load_not_known");
    if (h.price.stale) caveats.add("price_stale");
    if (made.needs.some((n) => n.kind === "fmv_2018" || n.kind === "fmv_2018_restructured")) caveats.add("fmv_2018_missing");
    const common: HarvestSale = {
      accountId: h.accountId,
      instrumentId: h.instrument.id,
      instrumentKey: h.key,
      taxClass: h.taxClass,
      listed: h.listed,
      unitsHeld: h.unitsHeld,
      units,
      price: h.price,
      proceeds: sum(lines, (l) => l.proceeds),
      lots: lotsOf(lines, day, horizon),
      caveats: [...caveats],
      needs: made.needs,
      sure: lines.every((l) => l.sure),
      reasons: [],
    };
    return { lines, common, after: (already) => settle([...already, ...lines]) };
  };

  // -- 1. gains within the yearly limit ---------------------------------------------------------------------------------------
  const limit = year.exemption.limit;
  /** The suggestion for one holding on top of sales already picked (`already`, settled as `before`); its lines for the next pick. */
  const gainOf = (h: Holding, already: readonly TaxLine[], before: YearSettlement, tag: string): { pick: GainHarvest; lines: TaxLine[] } | null => {
    if (limit === null || !limit.minus(before.exemption.used).gt(0)) return null;
    // the run of long-term s.112A lots the queue starts with
    const run: TaxLine[] = [];
    for (const l of h.lines) {
      if (l.charge !== "112A" || l.term !== "long") break;
      run.push(l);
    }
    // the points of the run where the gain so far is higher than anywhere before
    const peaks: { k: number; units: Dec }[] = [];
    let gain = ZERO;
    let highest = ZERO;
    let units = ZERO;
    run.forEach((l, k) => {
      gain = gain.plus(l.gainForTax);
      units = units.plus(l.units);
      if (gain.gt(highest)) {
        highest = gain;
        peaks.push({ k, units });
      }
    });
    if (peaks.length === 0) return null;
    // the first peak that goes over the limit: more gain never takes less of the limit, so a bisection finds it
    const poolBefore = poolTaxable(before);
    const over = (p: { k: number }): Dec => poolTaxable(settle([...already, ...run.slice(0, p.k + 1)])).minus(poolBefore);
    let lo = 0;
    let hi = peaks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (over(peaks[mid]!).gt(0)) hi = mid;
      else lo = mid + 1;
    }
    const tries: Dec[] = [];
    const first = peaks[lo];
    if (first) {
      // inside that lot: the part of it that is over the limit stays unsold
      const lot = run[first.k]!;
      const excess = over(first);
      const part = lot.gainForTax.gt(0) ? Decimal.max(lot.units.times(ONE.minus(excess.div(lot.gainForTax))), ZERO) : ZERO;
      tries.push(first.units.minus(lot.units).plus(part).toDecimalPlaces(h.decimals, Decimal.ROUND_DOWN));
      // cut down to whole units the sale may end among loss lots: the peak before it is then the better stop
      if (lo > 0) tries.push(peaks[lo - 1]!.units);
    } else tries.push(peaks[peaks.length - 1]!.units);

    let best: { made: ReturnType<typeof prefix>; after: YearSettlement; used: Dec } | null = null;
    for (const u of tries) {
      if (!u.gt(0) || (best && best.made.common.units.eq(u))) continue;
      const made = prefix(h, u, tag);
      const after = made.after(already);
      const used = after.exemption.used.minus(before.exemption.used);
      if (!best || used.gt(best.used) || (used.eq(best.used) && u.lt(best.made.common.units))) best = { made, after, used };
    }
    if (!best || !best.used.gt(0)) return null;
    const { made, after, used } = best;
    const realised = sum(made.lines, (l) => l.gainForTax);
    const lossesInPrefix = sum(made.lines, (l) => (l.gainForTax.lt(0) ? l.gainForTax.neg() : ZERO));
    const lossesUsedUp = Decimal.max(unabsorbed(before).minus(unabsorbed(after)), ZERO);
    const taxAdded = after.estimate.total.minus(before.estimate.total);
    // the rate on the gains the exemption covers, bucket by bucket
    let futureTaxSaved = ZERO;
    for (const b of after.buckets) {
      if (b.charge !== "112A" || b.term !== "long" || b.rate.type !== "flat") continue;
      const was = before.buckets.find((x) => x.key === b.key)?.exemption ?? ZERO;
      futureTaxSaved = futureTaxSaved.plus(b.exemption.minus(was).times(b.rate.percent).div(100));
    }
    const rate = made.lines[0]?.rate;
    const end = made.lines.length;
    const stoppedBy: GainHarvest["stoppedBy"] = first ? "limit" : end < run.length ? "loss_lot" : end < h.lines.length ? "short_term_lot" : "holding_end";
    const caveats = new Set(made.common.caveats);
    if (lossesInPrefix.gt(0)) caveats.add("loss_lots_in_front");
    if (lossesUsedUp.gt(0)) caveats.add("uses_up_losses");
    if (taxAdded.gt(0)) caveats.add("adds_tax_now");
    const reasons = reasonsOf(made.lines, after);
    return {
      lines: made.lines,
      pick: { ...made.common, caveats: [...caveats], sure: made.common.sure && reasons.length === 0, reasons, gain: realised, lossesInPrefix, exemptionUsed: used, lossesUsedUp, taxAdded, ratePercent: rate?.type === "flat" ? D(rate.percent) : ZERO, futureTaxSaved, stoppedBy },
    };
  };

  const byKey = (x: HarvestSale, y: HarvestSale): number => x.instrumentKey.localeCompare(y.instrumentKey) || x.accountId.localeCompare(y.accountId);
  const alone = holdings.map((h) => ({ h, made: gainOf(h, [], year, "gain") })).filter((x): x is { h: Holding; made: NonNullable<ReturnType<typeof gainOf>> } => x.made !== null);
  const gains = alone.map((x) => x.made.pick).sort((x, y) => y.futureTaxSaved.cmp(x.futureTaxSaved) || x.proceeds.cmp(y.proceeds) || byKey(x, y));

  // the best combination: greedy by gain per rupee sold
  const perRupee = (p: GainHarvest): Dec => (p.proceeds.gt(0) ? p.exemptionUsed.div(p.proceeds) : ZERO);
  const order = [...alone].sort((x, y) => perRupee(y.made.pick).cmp(perRupee(x.made.pick)) || byKey(x.made.pick, y.made.pick));
  const picks: GainHarvest[] = [];
  let picked: TaxLine[] = [];
  let standing: YearSettlement = year;
  const least = limit === null ? ZERO : limit.times(HARVEST_MIN_SHARE_OF_LIMIT);
  for (const { h } of order) {
    if (limit === null || limit.minus(standing.exemption.used).lt(least)) break;
    const next = gainOf(h, picked, standing, "combined");
    if (!next || next.pick.exemptionUsed.lt(least)) continue;
    picks.push(next.pick);
    picked = [...picked, ...next.lines];
    standing = settle(picked);
  }
  const total = (of: (p: GainHarvest) => Dec): Dec => picks.reduce((acc, p) => acc.plus(of(p)), ZERO);
  const used = year.exemption.used;
  const combination: HarvestReport["combination"] = {
    rule: "greedy_gain_per_rupee_sold",
    picks,
    proceeds: total((p) => p.proceeds),
    gain: total((p) => p.gain),
    exemptionUsed: standing.exemption.used.minus(used),
    unusedAfter: limit === null ? ZERO : Decimal.max(limit.minus(standing.exemption.used), ZERO),
    lossesUsedUp: total((p) => p.lossesUsedUp),
    futureTaxSaved: total((p) => p.futureTaxSaved),
    taxAdded: standing.estimate.total.minus(year.estimate.total),
  };

  // -- 2. losses --------------------------------------------------------------------------------------------------------------
  const carriedBefore = lossTotals(year);
  const losses: LossHarvest[] = [];
  let lossLines: TaxLine[] = [];
  let lossSetsOffNothing = 0;
  for (const h of holdings) {
    if (!h.lines[0]!.gainForTax.lt(0)) continue;
    // a gain the law exempts has a loss that sets off nothing
    if (h.lines.some((l) => l.charge === "exempt")) {
      lossSetsOffNothing++;
      continue;
    }
    // the smallest prefix that books the most loss
    let gain = ZERO;
    let lowest = ZERO;
    let units = ZERO;
    let upTo = ZERO;
    for (const l of h.lines) {
      gain = gain.plus(l.gainForTax);
      units = units.plus(l.units);
      if (gain.lt(lowest)) {
        lowest = gain;
        upTo = units;
      }
    }
    const made = prefix(h, upTo, "loss");
    const after = made.after([]);
    const change = taxChange(year, after);
    const carried = lossTotals(after);
    const exemptionGivenUp = Decimal.max(year.exemption.used.minus(after.exemption.used), ZERO);
    const caveats = new Set(made.common.caveats);
    if (made.lines.some((l) => l.gainForTax.gt(0))) caveats.add("gain_lots_in_front");
    if (!change.complete) caveats.add("slab_rate_needed");
    const reasons = reasonsOf(made.lines, after);
    lossLines = [...lossLines, ...made.lines];
    losses.push({
      ...made.common,
      caveats: [...caveats],
      sure: made.common.sure && reasons.length === 0,
      reasons,
      loss: sum(made.lines, (l) => l.gainForTax).neg(),
      shortTerm: sum(made.lines, (l) => (l.term === "long" ? ZERO : l.gainForTax)),
      longTerm: sum(made.lines, (l) => (l.term === "long" ? l.gainForTax : ZERO)),
      taxSaved: change.added.neg(),
      slabTaxableReduced: change.slabTaxableAdded.neg(),
      complete: change.complete,
      lossCarried: { shortTerm: carried.shortTerm.minus(carriedBefore.shortTerm), longTerm: carried.longTerm.minus(carriedBefore.longTerm) },
      exemptionGivenUp,
      // 3. the loss only eats gains the exemption had covered for nothing
      coveredByExemption: change.complete && change.added.isZero() && exemptionGivenUp.gt(0),
    });
  }
  losses.sort((x, y) => y.taxSaved.cmp(x.taxSaved) || y.loss.cmp(x.loss) || byKey(x, y));
  const together = settle(lossLines);
  const togetherChange = taxChange(year, together);
  const togetherCarried = lossTotals(together);

  return {
    day,
    fy,
    exemption: { limit, used, unused: limit === null ? ZERO : Decimal.max(limit.minus(used), ZERO), sure: year.exemption.sure },
    year,
    gains,
    combination,
    losses,
    lossesTogether: {
      count: losses.length,
      loss: sum(lossLines, (l) => l.gainForTax).neg(),
      taxSaved: togetherChange.added.neg(),
      complete: togetherChange.complete,
      lossCarried: { shortTerm: togetherCarried.shortTerm.minus(carriedBefore.shortTerm), longTerm: togetherCarried.longTerm.minus(carriedBefore.longTerm) },
      exemptionGivenUp: Decimal.max(year.exemption.used.minus(together.exemption.used), ZERO),
    },
    holdings: holdings.length,
    leftOut: { notCapital, lossSetsOffNothing, unpriced },
    notes: ["lists_worked_out_separately"],
    rowsAfterDay: ledger.rowsAfterDay,
  };
}
