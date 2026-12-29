// Capital gains per financial year by the class the law uses, every figure traceable to a lot, and an estimate of the tax on
// them. Pure TS: no DB, no Tauri, no DOM. Built ON realisedPnl (analytics/realised.ts): the lots are its lots, no second replay.
//
// NOT a tax engine: no slab computation, no regime, no deductions, no business income. The law is the dated table in rules.ts;
// which class a holding is comes from classify.ts. Three steps:
//
//   taxLines      one line per sale per consumed lot: class, days, units, proceeds, cost, the cost the law takes when it
//                 differs (31 Jan 2018 step-up, indexation before 23 Jul 2024), short or long term, rate, section, sure or not.
//   settleYears   per financial year: totals per bucket (term + charging provision + rate), set-off within the year, losses
//                 brought forward, the yearly exemption, losses carried on, an estimate of tax, surcharge and cess.
//   capitalGains  both, per year, with the reconciliation to realisedPnl.
//
// CHOICES where the Act leaves room or the rule is not certain (each also a reason code on the year or the line):
//   - Set-off order (not prescribed): a bucket's own gains and losses are netted first; then this year's
//     long-term loss goes against long-term gains and this year's short-term loss against any gain; then losses brought
//     forward, oldest year first, long-term part before short-term part. Among the gains a loss may go against, the
//     HIGHEST-TAXED first (a slab-rate gain ranks by the owner's rate, above every flat rate when none is given); at the same
//     rate, gains outside the yearly exemption first.
//   - The yearly exemption applies to what is left of s.112A gains after every set-off (losses first). In FY 2024-25
//     the one limit goes to the 12.5% gains before the 10% gains, and that year's split is not sure.
//   - Units paid as fees (a pension scheme's charge taken by cancelling units) are kept apart, outside income.
//   - A gain the law exempts (long-term on shares sold before 1 Apr 2018, a Sovereign Gold Bond's redemption) stays out of
//     set-off altogether, and so does a loss of the same kind (the rules have no entry for such a loss: the line is not sure).
//   - Split or consolidated shares keep the first purchase day; the line is not sure when the split's day would change the term.

import type { Transaction } from "@/core/db/schema";
import { Decimal, D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { exchangeTradeDay } from "@/core/engine/positions";
import type { AnalyticsContext } from "@/core/analytics/context";
import { addMonths, indianFy } from "@/core/analytics/periods";
import { allDisposals, realisedPnl, type ConsumedLot, type RealisedSale } from "@/core/analytics/realised";
import { classify, type FundTaxKind, type NotCapitalKind } from "./classify";
import {
  ACT_2025_FROM,
  CARRY_FORWARD_YEARS,
  CII_BASE_FY,
  COST_INFLATION_INDEX,
  GRANDFATHER_DAY,
  RULES_FROM,
  SURCHARGE_CAP_SURE_FROM_FY,
  cessFor,
  exemptionFor,
  ruleFor,
  sectionOn,
  surchargeCapFor,
  type Charge,
  type GainRule,
  type RateSpec,
  type ReasonCode,
  type TaxClass,
  type TermRule,
} from "./rules";

export type Term = "short" | "long";

export interface TaxLine {
  saleTxnId: string;
  /** Null for units sold that the ledger has no purchase for. */
  acquiredTxnId: string | null;
  accountId: string;
  instrumentId: string;
  /** `taxKey` of the instrument: the key of the owner's answers and of the 31 Jan 2018 values. */
  instrumentKey: string;
  /** Financial year of the sale, by its starting year. */
  fy: number;
  taxClass: TaxClass;
  listed: boolean;
  /** As realisedPnl: a sale, a maturity or redemption, or the cost of a purchase that covered units sold before they were held. */
  event: RealisedSale["event"];
  acquired: IsoDate | null;
  sold: IsoDate;
  units: Dec;
  /** The lot's share of the sale's amount before fees and taxes (the full value of consideration), INR. */
  consideration: Dec;
  /** The lot's share of amount − fees − taxes, INR. */
  proceeds: Dec;
  /** What the lot cost, INR. */
  cost: Dec;
  /** The cost the law takes when it is not `cost`: stepped up to the 31 Jan 2018 value, or indexed. */
  costForTax: Dec | null;
  costBasis: "actual" | "fmv_2018" | "indexed";
  /** A long-term lot of a s.112A asset bought on or before 31 Jan 2018 (Schedule 112A lists these one by one). */
  grandfathered: boolean;
  /** The 31 Jan 2018 value used: per unit as given, and for the lot's units as they were that day. Null when not used or missing. */
  fmv2018: { perUnit: Dec; total: Dec } | null;
  /** proceeds − cost: what realisedPnl reports for the lot. */
  gain: Dec;
  /** The gain as the law computes it: after step-up or indexation. */
  gainForTax: Dec;
  term: Term;
  rate: RateSpec;
  charge: Charge;
  /** `term|charge|rate`: the lines that are netted together. */
  bucket: string;
  /** The section in force on the sale date (1961 Act until 31 Mar 2026, 2025 Act after); null: slab rates, no special section. */
  section: string | null;
  /** The name (`row`) of the entry in rules.ts the line follows. */
  row: string;
  sure: boolean;
  reasons: ReasonCode[];
  /** Sold in a currency other than INR: the figures are at the app's exchange rates. */
  foreignCurrency: boolean;
}

/** A sale that is not a capital gain under these rules, and what its gain is instead (an FD's or RD's is interest). */
export interface NotCapitalLine {
  saleTxnId: string;
  accountId: string;
  instrumentId: string;
  instrumentKey: string;
  fy: number;
  date: IsoDate;
  instead: NotCapitalKind;
  proceeds: Dec;
  cost: Dec;
  /** proceeds − cost, as realisedPnl reports it. */
  amount: Dec;
}

export type NeedKind =
  | "fmv_2018" // the 31 Jan 2018 value per unit is not in `fmv2018`
  | "fmv_2018_restructured" // the units came out of another holding after 31 Jan 2018 (demerger, merger, side pocket): no rule for their value
  | "cost_inflation_index" // the index of the year the lot was first held, or of the year of sale, is not in the table
  | "exchange_rate"; // the sale or a lot has no INR figure: left out of every total, as realisedPnl leaves it out

/** Something missing that made a line fall back to the actual cost (or left a sale out). */
export interface TaxNeed {
  kind: NeedKind;
  fy: number;
  saleTxnId: string;
  acquiredTxnId: string | null;
  instrumentId: string;
  instrumentKey: string;
  /** fmv_2018: the units as they were on 31 Jan 2018. */
  units: Dec | null;
  /** cost_inflation_index: the financial year whose index is missing. */
  indexFy: number | null;
}

/** A loss of financial year `fy` that is carried between years. */
export interface CarriedLoss {
  fy: number;
  shortTerm: Dec;
  longTerm: Dec;
}

export interface CapitalGainsOptions {
  /** The owner's answer on how a fund is taxed, by `taxKey`. */
  fundKinds?: Readonly<Record<string, FundTaxKind>>;
  /** Fair market value PER UNIT on 31 Jan 2018 (units as they were that day), INR, by `taxKey`. */
  fmv2018?: Readonly<Record<string, Decimal.Value>>;
  /**
   * The owner's own value per unit, by `taxKey`, for units that came out of another holding after 31 Jan 2018 (a demerger, a
   * merger of schemes, a side pocket) or whose cost was apportioned since: per unit as first held in this holding. No public
   * file gives it, so without it such a lot is listed as needed and keeps its actual cost.
   */
  fmv2018Owner?: Readonly<Record<string, Decimal.Value>>;
  /** The owner's marginal slab rate, percent. Absent: slab-rate gains get a taxable amount and no tax. */
  slabRate?: Decimal.Value | null;
  /** Surcharge, percent of tax (default 0); capped where the table caps it. */
  surchargeRate?: Decimal.Value | null;
  /**
   * Losses brought forward "as filed", by the financial year they OPEN: `openingLosses[2025]` replaces what the app worked out
   * as carried into FY 2025-26. Each entry names the year the loss arose.
   */
  openingLosses?: Readonly<Record<number, readonly CarriedLoss[]>>;
  /** Years are listed from / through these, with or without sales (a carried loss lapses in a year with none). */
  fromFy?: number;
  throughFy?: number;
}

export interface BucketTotal {
  key: string;
  term: Term;
  charge: Charge;
  rate: RateSpec;
  /** The lines' gains for tax, and their losses (a positive figure). */
  gains: Dec;
  losses: Dec;
  /** gains − losses. */
  net: Dec;
  /** This year's losses of other buckets set against this one, and losses brought forward set against it. */
  setOffCurrent: Dec;
  setOffCarried: Dec;
  /** The yearly exemption used here. */
  exemption: Dec;
  /** What is taxed: never negative. */
  taxable: Dec;
  /** Null: a slab-rate gain and no slab rate was given. */
  tax: Dec | null;
  surcharge: Dec | null;
}

export interface SetOffStep {
  /** A loss of this year, or one brought forward from `lossFy`. */
  from: "current" | "carried";
  lossFy: number;
  lossTerm: "short" | "long";
  /** The bucket whose gain it reduced. */
  bucket: string;
  amount: Dec;
}

export interface LossLedger {
  /** The opening figure came from `openingLosses`, not from the app's own history. */
  asFiled: boolean;
  carriedIn: CarriedLoss[];
  /** Of what was carried in: set off this year, and lapsed at the end of it (the eighth year after the loss). */
  used: CarriedLoss[];
  lapsed: CarriedLoss[];
  /** This year's own loss left after set-off within the year. */
  added: { shortTerm: Dec; longTerm: Dec };
  carriedOut: CarriedLoss[];
}

export interface TaxEstimate {
  /** Tax before surcharge and cess: flat-rate gains at their rates, slab-rate gains at `slabRate` when it was given. */
  tax: Dec;
  /** Gains taxed at slab rates, after set-off. */
  slabTaxable: Dec;
  slabRate: Dec | null;
  surcharge: Dec;
  /** Null: the table has no cess for the year (none is added). */
  cessPercent: Dec | null;
  cess: Dec;
  total: Dec;
  /** False when slab-rate gains have no rate: `total` leaves their tax out. */
  complete: boolean;
}

export interface YearSettlement {
  fy: number;
  buckets: BucketTotal[];
  setOff: SetOffStep[];
  /** The yearly exemption on s.112A gains: the limit (null before FY 2018-19), what was used and where. */
  exemption: { limit: Dec | null; used: Dec; split: { bucket: string; amount: Dec }[]; sure: boolean };
  losses: LossLedger;
  /** Net of the lines the law exempts; in no set-off, and in no bucket. */
  exempt: Dec;
  estimate: TaxEstimate;
  /** What makes the year's settlement not sure, apart from its lines. */
  reasons: ReasonCode[];
}

export interface ClassTotal {
  taxClass: TaxClass;
  term: Term;
  lines: number;
  proceeds: Dec;
  cost: Dec;
  gain: Dec;
  gainForTax: Dec;
}

export interface TaxYear extends YearSettlement {
  lines: TaxLine[];
  byClass: ClassTotal[];
  notCapital: NotCapitalLine[];
  /** What FDs and RDs paid over what was put in: interest, not a gain. */
  interest: Dec;
  /** Units paid as fees (realisedPnl's unitFees): their cost, apart from every income figure. */
  unitFees: { count: number; costInr: Dec; unconverted: number };
  needs: TaxNeed[];
  /** Lines that are not sure, and how many lines carry each reason. */
  unsureLines: number;
  lineReasons: Partial<Record<ReasonCode, number>>;
  /**
   * Lines' plain gain + the amounts that are not capital gains = realisedPnl's total for the year; `difference` is zero. FD and
   * RD interest and NPS are in `TaxYear.notCapital`, not in `notCapital` here: realisedPnl keeps both out of its total.
   */
  reconciliation: { lines: Dec; notCapital: Dec; realised: Dec; difference: Dec };
}

/** What the figures take for granted, for the page to say once. */
export const TAX_ASSUMPTIONS = [
  "resident_individual", // the rules are a resident individual's
  "stt_paid_assumed", // a listed share or equity fund unit is taken as sold with STT paid, and bought with it where the law asks
  "charges_in_cost", // brokerage, STT and other charges are in cost and off proceeds as the ledger has them; the law leaves STT out
  "buybacks_not_told_apart", // a share buyback is taken as a sale: the ledger does not mark one
  "bonus_stripping_not_applied", // s.94(8) is not applied
  "loss_return_filed_on_time", // a loss is carried forward as if every return was filed by its due date
  "no_basic_exemption_shortfall", // the unused basic exemption is not taken off these gains
  "no_rebate", // the s.87A rebate is not worked out
  "esop_cost_as_recorded", // an employer's share costs what the ledger says; the law takes the value used for the perquisite
] as const;
export type TaxAssumption = (typeof TAX_ASSUMPTIONS)[number];

export interface TaxLinesReport {
  lines: TaxLine[];
  notCapital: NotCapitalLine[];
  needs: TaxNeed[];
}

export interface CapitalGainsReport extends TaxLinesReport {
  /** Ascending, every year from the first with anything through the last (or `throughFy`). */
  years: TaxYear[];
  assumptions: readonly TaxAssumption[];
}

// -- lines ------------------------------------------------------------------------------------------------------------------

/** Gains the law exempts, by the charge of their entry in rules.ts: out of set-off, and a loss of their kind with them. */
export interface ExemptGains {
  /** A line of theirs, given the purchase it came from: whether a gain is exempt can turn on how the holding was bought. */
  line: (l: TaxLine, boughtBy: Transaction | undefined) => TaxLine;
  /** The totals of one bucket of theirs in a year. */
  year: (lines: readonly TaxLine[]) => Pick<BucketTotal, "gains" | "losses" | "taxable">;
}

export const EXEMPT_GAINS: ReadonlyMap<Charge, ExemptGains> = new Map<Charge, ExemptGains>([
  [
    "exempt",
    {
      // no source says that a loss is left out where a gain would be exempt
      line: (l) => (l.gainForTax.lt(0) ? notSure(l, "outside_rules_sheet") : l),
      year: (lines) => ({ ...gainsAndLosses(lines.map((l) => l.gainForTax)), taxable: ZERO }),
    },
  ],
]);

export const notSure = (l: TaxLine, reason: ReasonCode): TaxLine => ({ ...l, sure: false, reasons: [...new Set([...l.reasons, reason])] });

export function gainsAndLosses(amounts: readonly Dec[]): { gains: Dec; losses: Dec } {
  let gains = ZERO;
  let losses = ZERO;
  for (const a of amounts) {
    if (a.gt(0)) gains = gains.plus(a);
    else losses = losses.minus(a);
  }
  return { gains, losses };
}

const HUNDRED = D(100);

export function bucketKey(term: Term, t: Pick<TermRule, "charge" | "rate">): string {
  return `${term}|${t.charge}|${t.rate.type === "flat" ? t.rate.percent : t.rate.type}`;
}

/** No entry in the table (a class and date it does not cover): slab rates, never sure. */
const NO_RULE: GainRule = { row: "none", classes: [], longTermMonths: null, short: { rate: { type: "slab" }, charge: "normal", act1961: null, act2025: null }, long: null, sure: false, reason: "outside_rules_sheet" };

function taxOn(t: TermRule, gain: Dec): Dec {
  return t.rate.type === "flat" && gain.gt(0) ? gain.times(t.rate.percent).div(HUNDRED) : ZERO;
}

/** One line per consumed lot of every sale realisedPnl reports, by the rule in force on the sale date; FDs and RDs come out as interest. */
export function taxLines(a: AnalyticsContext, options: CapitalGainsOptions = {}): TaxLinesReport {
  return linesOf(a, allDisposals(realisedPnl(a)), options);
}

function linesOf(a: AnalyticsContext, sales: readonly RealisedSale[], options: CapitalGainsOptions): TaxLinesReport {
  const txnById = new Map<string, Transaction>(a.txns.map((t) => [t.id, t]));
  const lines: TaxLine[] = [];
  const notCapital: NotCapitalLine[] = [];
  const needs: TaxNeed[] = [];

  for (const s of sales) {
    const instrument = a.ctx.instruments.get(s.instrumentId);
    const accountType = a.ctx.accounts.get(s.accountId)?.type ?? null;
    const cls = instrument ? classify(instrument, accountType, options.fundKinds) : null;
    const key = cls?.key ?? `id:${s.instrumentId}`;
    if (s.proceedsInr === null || s.grossInr === null || s.costInr === null || s.gainInr === null) {
      needs.push({ kind: "exchange_rate", fy: s.fy, saleTxnId: s.txnId, acquiredTxnId: null, instrumentId: s.instrumentId, instrumentKey: key, units: null, indexFy: null });
      continue;
    }
    if (!cls || !cls.capital) {
      notCapital.push({ saleTxnId: s.txnId, accountId: s.accountId, instrumentId: s.instrumentId, instrumentKey: key, fy: s.fy, date: s.date, instead: cls?.instead ?? "none", proceeds: s.proceedsInr, cost: s.costInr, amount: s.gainInr });
      continue;
    }

    // the lots, and after them the units the ledger has no purchase for (no cost, no purchase day)
    const pieces: { lot: ConsumedLot | null; units: Dec; cost: Dec }[] = s.lots.map((lot) => ({ lot, units: lot.quantity, cost: lot.costInr ?? ZERO }));
    const uncovered = s.quantity.minus(pieces.reduce((acc, p) => acc.plus(p.units), ZERO));
    if (uncovered.gt(0) || pieces.length === 0) pieces.push({ lot: null, units: Decimal.max(uncovered, ZERO), cost: ZERO });
    const foreignCurrency = s.currency !== a.ctx.baseCurrency;

    let proceedsLeft = s.proceedsInr;
    let grossLeft = s.grossInr;
    pieces.forEach((piece, n) => {
      // pro-rata by units; the last piece takes what is left, so the lines add up to the sale exactly
      const last = n === pieces.length - 1;
      const proceeds = last ? proceedsLeft : s.proceedsInr!.times(piece.units).div(s.quantity);
      const consideration = last ? grossLeft : s.grossInr!.times(piece.units).div(s.quantity);
      proceedsLeft = proceedsLeft.minus(proceeds);
      grossLeft = grossLeft.minus(consideration);
      const { lot, units, cost } = piece;
      const acquired = lot?.acquiredDate ?? null;
      const boughtBy = lot ? txnById.get(lot.acquiredTxnId) : undefined;
      const reasons = new Set<ReasonCode>();
      if (cls.reason) reasons.add(cls.reason);
      if (!lot || s.event === "cover" || s.oversold) reasons.add("sold_more_than_held");
      if (s.date < RULES_FROM) reasons.add("outside_rules_sheet");
      const need = (kind: NeedKind, extra: Partial<TaxNeed> = {}): void => {
        needs.push({ kind, fy: s.fy, saleTxnId: s.txnId, acquiredTxnId: lot?.acquiredTxnId ?? null, instrumentId: s.instrumentId, instrumentKey: key, units: null, indexFy: null, ...extra });
      };

      // -- the entry in force ---------------------------------------------------------------------------------------------
      const redemption = cls.taxClass === "sgb" && s.event === "maturity";
      let heldFromIssue = false;
      if (redemption && s.date >= ACT_2025_FROM && lot) {
        // exempt only when held from the original issue to maturity. A lot bought on an exchange is not; for any other the
        // ledger does not say it was subscribed at issue, nor that this is the maturity and not an early redemption: taken
        // as exempt, not sure
        heldFromIssue = !(boughtBy && exchangeTradeDay(boughtBy) !== null);
        if (heldFromIssue) reasons.add("sgb_issue_not_known");
      }
      const rule = ruleFor({ taxClass: cls.taxClass, listed: cls.listed, sold: s.date, acquired: acquired ?? s.date, event: redemption ? "redemption" : "sale", heldFromIssue }) ?? NO_RULE;
      if (rule.reason) reasons.add(rule.reason);

      // -- short or long term: held for MORE than the months --------------------------------------------------------------
      const longAfter = (from: IsoDate): boolean => rule.longTermMonths !== null && rule.long !== null && addMonths(from, rule.longTermMonths) < s.date;
      let term: Term = "short";
      if (acquired !== null && longAfter(acquired)) term = "long";
      if (lot && rule.longTermMonths !== null) {
        const lastSplit = lot.changes.filter((c) => c.kind === "units").map((c) => c.date).sort().at(-1);
        if (lastSplit !== undefined && longAfter(lastSplit) !== (term === "long")) reasons.add("split_holding_period");
      }

      // -- the cost the law takes -----------------------------------------------------------------------------------------
      let termRule: TermRule = term === "long" ? rule.long! : rule.short;
      let costForTax: Dec | null = null;
      let costBasis: TaxLine["costBasis"] = "actual";
      let fmv2018: TaxLine["fmv2018"] = null;
      const grandfathered = term === "long" && rule.stepUp2018 === true && acquired !== null && acquired <= GRANDFATHER_DAY;
      if (grandfathered && lot) {
        // units that came out of another holding after 31 Jan 2018 (their row is dated later than the day they count as
        // bought), or whose cost was apportioned since: the rules here have none for the value they take
        const restructured = (boughtBy !== undefined && boughtBy.tradeDate > GRANDFATHER_DAY) || lot.changes.some((c) => c.kind === "cost" && c.date > GRANDFATHER_DAY);
        // such units take a value only from the owner, per unit as first held in this holding
        const perUnit = restructured ? options.fmv2018Owner?.[key] : options.fmv2018?.[key];
        // a split or consolidation after 31 Jan 2018 changed the units: the value is per unit AS HELD THAT DAY
        const since = lot.changes.filter((c) => c.kind === "units" && c.date > GRANDFATHER_DAY).reduce((f, c) => f.times(c.factor), ONE);
        const unitsThen = since.isZero() ? units : units.div(since);
        if (perUnit === undefined || perUnit === null || perUnit === "") need(restructured ? "fmv_2018_restructured" : "fmv_2018", { units: unitsThen });
        else {
          // s.55(2)(ac): the higher of the actual cost, and the lower of the 31 Jan 2018 value and the full consideration
          const total = D(perUnit).times(unitsThen);
          fmv2018 = { perUnit: D(perUnit), total };
          const stepped = Decimal.max(cost, Decimal.min(total, consideration));
          if (!stepped.eq(cost)) {
            costForTax = stepped;
            costBasis = "fmv_2018";
          }
        }
      }
      if (term === "long" && (rule.long?.indexed || rule.longAlt?.indexed)) {
        // indexed cost = cost × index of the year of sale ÷ index of the first year held (2001-02 when held from before it)
        const heldFy = Math.max(indianFy(acquired ?? s.date), CII_BASE_FY);
        if (acquired !== null && indianFy(acquired) < CII_BASE_FY) reasons.add("held_before_2001");
        const soldIndex = COST_INFLATION_INDEX[s.fy];
        const heldIndex = COST_INFLATION_INDEX[heldFy];
        const indexed = soldIndex !== undefined && heldIndex !== undefined ? cost.times(soldIndex).div(heldIndex) : null;
        if (indexed === null && !cost.isZero()) need("cost_inflation_index", { indexFy: heldIndex === undefined ? heldFy : s.fy });
        const way = (t: TermRule): { t: TermRule; cost: Dec; indexed: boolean } => (t.indexed && indexed !== null ? { t, cost: indexed, indexed: true } : { t, cost, indexed: false });
        let chosen = way(rule.long!);
        // where the law gives two ways for a GAIN, the one with less tax; a loss stays with the first
        if (rule.longAlt && proceeds.minus(chosen.cost).gt(0)) {
          const alt = way(rule.longAlt);
          if (taxOn(alt.t, proceeds.minus(alt.cost)).lt(taxOn(chosen.t, proceeds.minus(chosen.cost)))) chosen = alt;
        }
        termRule = chosen.t;
        if (chosen.indexed && !chosen.cost.eq(cost)) {
          costForTax = chosen.cost;
          costBasis = "indexed";
        }
      }

      const line: TaxLine = {
        saleTxnId: s.txnId,
        acquiredTxnId: lot?.acquiredTxnId ?? null,
        accountId: s.accountId,
        instrumentId: s.instrumentId,
        instrumentKey: key,
        fy: s.fy,
        taxClass: cls.taxClass,
        listed: cls.listed,
        event: s.event,
        acquired,
        sold: s.date,
        units,
        consideration,
        proceeds,
        cost,
        costForTax,
        costBasis,
        grandfathered,
        fmv2018,
        gain: proceeds.minus(cost),
        gainForTax: proceeds.minus(costForTax ?? cost),
        term,
        rate: termRule.rate,
        charge: termRule.charge,
        bucket: bucketKey(term, termRule),
        section: sectionOn(termRule, s.date),
        row: rule.row,
        sure: reasons.size === 0,
        reasons: [...reasons],
        foreignCurrency,
      };
      lines.push(EXEMPT_GAINS.get(line.charge)?.line(line, boughtBy) ?? line);
    });
  }
  return { lines, notCapital, needs };
}

// -- years ------------------------------------------------------------------------------------------------------------------

interface Bucket extends BucketTotal {
  /** What is left of the bucket's net gain as losses and the exemption are taken off. */
  left: Dec;
  pool: boolean;
}

function percentOf(rate: RateSpec, slabRate: Dec | null): Dec | null {
  return rate.type === "flat" ? D(rate.percent) : rate.type === "slab" ? slabRate : ZERO;
}

const clean = (l: CarriedLoss): CarriedLoss => ({ fy: l.fy, shortTerm: D(l.shortTerm), longTerm: D(l.longTerm) });
const some = (l: { shortTerm: Dec; longTerm: Dec }): boolean => l.shortTerm.gt(0) || l.longTerm.gt(0);

function settleYear(fy: number, lines: readonly TaxLine[], opening: readonly CarriedLoss[], asFiled: boolean, options: CapitalGainsOptions): YearSettlement {
  const slabRate = options.slabRate === undefined || options.slabRate === null || options.slabRate === "" ? null : D(options.slabRate);
  const surchargeRate = D(options.surchargeRate ?? 0);
  const reasons = new Set<ReasonCode>();
  const buckets = new Map<string, Bucket>();
  const bucketOf = (l: TaxLine): Bucket => {
    let b = buckets.get(l.bucket);
    if (!b) {
      b = { key: l.bucket, term: l.term, charge: l.charge, rate: l.rate, gains: ZERO, losses: ZERO, net: ZERO, setOffCurrent: ZERO, setOffCarried: ZERO, exemption: ZERO, taxable: ZERO, tax: ZERO, surcharge: ZERO, left: ZERO, pool: l.charge === "112A" };
      buckets.set(l.bucket, b);
    }
    return b;
  };
  let shortLoss = ZERO;
  let longLoss = ZERO;
  const byBucket = new Map<Bucket, TaxLine[]>();
  for (const l of lines) {
    const b = bucketOf(l);
    const own = byBucket.get(b);
    if (own) own.push(l);
    else byBucket.set(b, [l]);
  }
  for (const [b, own] of byBucket) {
    const exempt = EXEMPT_GAINS.get(b.charge)?.year(own);
    ({ gains: b.gains, losses: b.losses } = exempt ?? gainsAndLosses(own.map((l) => l.gainForTax)));
    b.net = b.gains.minus(b.losses);
    b.left = exempt?.taxable ?? Decimal.max(b.net, ZERO);
    if (exempt) continue;
    if (b.net.lt(0)) {
      if (b.term === "long") longLoss = longLoss.minus(b.net);
      else shortLoss = shortLoss.minus(b.net);
    }
  }

  // highest-taxed first; a slab-rate gain ranks by the owner's rate, above every flat rate when none is given; at the same
  // rate the gains outside the yearly exemption first; the part of the s.112A gains the exemption will cover, last of all
  const rank = (b: Bucket): Dec => percentOf(b.rate, slabRate) ?? D(1000);
  const setOff: SetOffStep[] = [];
  // What a loss is set against, a slice at a time. The yearly exemption takes the first of what is left of the s.112A gains
  // (the higher rate first), so that part bears no tax whatever happens: it is the last thing a loss uses up. A loss the law
  // lets go against a taxed gain is not spent on one that was free anyway; it still must be set off there before it is carried.
  const yearly = exemptionFor(fy);
  const slicesFor = (lossTerm: "short" | "long"): { b: Bucket; amount: Dec; rank: Dec }[] => {
    const open = [...buckets.values()].filter((b) => !EXEMPT_GAINS.has(b.charge) && b.left.gt(0) && (lossTerm === "short" || b.term === "long"));
    let room = yearly ? D(yearly.limit) : ZERO;
    const out: { b: Bucket; amount: Dec; rank: Dec }[] = [];
    for (const b of [...open].sort((x, y) => rank(y).cmp(rank(x)) || x.key.localeCompare(y.key))) {
      const free = b.pool && b.term === "long" ? Decimal.min(room, b.left) : ZERO;
      room = room.minus(free);
      if (b.left.gt(free)) out.push({ b, amount: b.left.minus(free), rank: rank(b) });
      if (free.gt(0)) out.push({ b, amount: free, rank: D(-1) });
    }
    return out.sort((x, y) => y.rank.cmp(x.rank) || Number(x.b.pool) - Number(y.b.pool) || x.b.key.localeCompare(y.b.key));
  };
  const apply = (amount: Dec, lossTerm: "short" | "long", from: SetOffStep["from"], lossFy: number): Dec => {
    if (!amount.gt(0)) return ZERO;
    const slices = slicesFor(lossTerm);
    // the order only matters when the loss does not clear every gain it may go against
    if (new Set(slices.map((x) => x.b.key)).size > 1 && amount.lt(slices.reduce((acc, x) => acc.plus(x.amount), ZERO))) reasons.add("set_off_order");
    let left = amount;
    const steps = new Map<string, SetOffStep>();
    for (const { b, amount: open } of slices) {
      if (!left.gt(0)) break;
      const take = Decimal.min(left, open);
      b.left = b.left.minus(take);
      left = left.minus(take);
      if (from === "current") b.setOffCurrent = b.setOffCurrent.plus(take);
      else b.setOffCarried = b.setOffCarried.plus(take);
      const step = steps.get(b.key);
      if (step) step.amount = step.amount.plus(take);
      else steps.set(b.key, { from, lossFy, lossTerm, bucket: b.key, amount: take });
    }
    setOff.push(...steps.values());
    return left;
  };

  // this year's losses: long-term against long-term gains, then short-term against any gain
  const added = { longTerm: apply(longLoss, "long", "current", fy), shortTerm: ZERO };
  added.shortTerm = apply(shortLoss, "short", "current", fy);

  // losses brought forward, oldest first; one of year L may be used up to year L + 8
  const carriedIn = opening.map(clean).filter(some).sort((x, y) => x.fy - y.fy);
  const used: CarriedLoss[] = [];
  const lapsed: CarriedLoss[] = [];
  const carriedOut: CarriedLoss[] = [];
  for (const c of carriedIn) {
    const age = fy - c.fy;
    const usable = age >= 1 && age <= CARRY_FORWARD_YEARS;
    const rest: CarriedLoss = usable ? { fy: c.fy, longTerm: apply(c.longTerm, "long", "carried", c.fy), shortTerm: ZERO } : { ...c };
    if (usable) rest.shortTerm = apply(c.shortTerm, "short", "carried", c.fy);
    const taken: CarriedLoss = { fy: c.fy, shortTerm: c.shortTerm.minus(rest.shortTerm), longTerm: c.longTerm.minus(rest.longTerm) };
    if (some(taken)) used.push(taken);
    if (!some(rest)) continue;
    if (age >= CARRY_FORWARD_YEARS) lapsed.push(rest);
    else carriedOut.push(rest);
  }
  if (some(added)) carriedOut.push({ fy, ...added });

  // the yearly exemption, on what is left of the s.112A gains; where one limit covers two rates, the higher rate first
  const rule = exemptionFor(fy);
  const exemption: YearSettlement["exemption"] = { limit: rule ? D(rule.limit) : null, used: ZERO, split: [], sure: true };
  if (rule) {
    const pool = [...buckets.values()].filter((b) => b.pool && b.term === "long" && b.left.gt(0)).sort((x, y) => rank(y).cmp(rank(x)));
    let left = D(rule.limit);
    if (rule.sharedAcrossRates && pool.length > 1 && left.lt(pool.reduce((acc, b) => acc.plus(b.left), ZERO))) {
      exemption.sure = false;
      reasons.add("exemption_split_2024");
    }
    for (const b of pool) {
      const take = Decimal.min(left, b.left);
      if (!take.gt(0)) continue;
      b.left = b.left.minus(take);
      b.exemption = take;
      left = left.minus(take);
      exemption.used = exemption.used.plus(take);
      exemption.split.push({ bucket: b.key, amount: take });
    }
  }

  // estimated tax: flat rates as they are, slab-rate gains at the owner's rate; surcharge capped where the table caps it
  let tax = ZERO;
  let surcharge = ZERO;
  let slabTaxable = ZERO;
  let complete = true;
  for (const b of buckets.values()) {
    b.taxable = b.left;
    const percent = percentOf(b.rate, slabRate);
    if (b.rate.type === "slab") slabTaxable = slabTaxable.plus(b.taxable);
    if (percent === null) {
      b.tax = null;
      b.surcharge = null;
      if (b.taxable.gt(0)) complete = false;
      continue;
    }
    b.tax = b.taxable.times(percent).div(HUNDRED);
    const cap = surchargeCapFor(b.charge, fy);
    const capped = cap !== null && surchargeRate.gt(cap);
    b.surcharge = b.tax.times(capped ? cap : surchargeRate).div(HUNDRED);
    // the years the cap began are not sure: said where it would change the figure
    if (b.tax.gt(0) && surchargeRate.gt(15) && fy < SURCHARGE_CAP_SURE_FROM_FY && (b.charge === "111A" || b.charge === "112A" || b.charge === "112")) reasons.add("surcharge_cap_start");
    tax = tax.plus(b.tax);
    surcharge = surcharge.plus(b.surcharge);
  }
  const cessPercent = cessFor(fy);
  if (cessPercent === null && tax.gt(0)) reasons.add("outside_rules_sheet");
  const cess = cessPercent === null ? ZERO : tax.plus(surcharge).times(cessPercent).div(HUNDRED);

  return {
    fy,
    buckets: [...buckets.values()].filter((b) => b.rate.type !== "exempt").sort((x, y) => x.key.localeCompare(y.key)).map(({ left: _left, pool: _pool, ...b }) => b),
    setOff,
    exemption,
    losses: { asFiled, carriedIn, used, lapsed, added, carriedOut },
    exempt: [...buckets.values()].filter((b) => b.rate.type === "exempt").reduce((acc, b) => acc.plus(b.net), ZERO),
    estimate: { tax, slabTaxable, slabRate, surcharge, cessPercent: cessPercent === null ? null : D(cessPercent), cess, total: tax.plus(surcharge).plus(cess), complete },
    reasons: [...reasons],
  };
}

/**
 * Set-off, exemption, losses carried and estimated tax for every financial year the lines span (and `fromFy` to `throughFy`),
 * ascending. Lines may be any subset or carry lines of sales not made yet: what a sale would cost is the difference between
 * two calls.
 */
export function settleYears(lines: readonly TaxLine[], options: CapitalGainsOptions = {}): YearSettlement[] {
  const byFy = new Map<number, TaxLine[]>();
  for (const l of lines) {
    const list = byFy.get(l.fy);
    if (list) list.push(l);
    else byFy.set(l.fy, [l]);
  }
  const filed = options.openingLosses ?? {};
  const marks = [...byFy.keys(), ...Object.keys(filed).map(Number), ...(options.fromFy !== undefined ? [options.fromFy] : []), ...(options.throughFy !== undefined ? [options.throughFy] : [])];
  if (marks.length === 0) return [];
  const years: YearSettlement[] = [];
  let carried: readonly CarriedLoss[] = [];
  for (let fy = Math.min(...marks); fy <= Math.max(...marks); fy++) {
    const asFiled = filed[fy] !== undefined;
    const year = settleYear(fy, byFy.get(fy) ?? [], filed[fy] ?? carried, asFiled, options);
    years.push(year);
    carried = year.losses.carriedOut;
  }
  return years;
}

/** Capital gains per financial year by the class the law uses, with the estimate of tax and the reconciliation to realisedPnl. */
export function capitalGains(a: AnalyticsContext, options: CapitalGainsOptions = {}): CapitalGainsReport {
  const realised = realisedPnl(a);
  const { lines, notCapital, needs } = linesOf(a, allDisposals(realised), options);
  const inTotal = new Set(realised.sales.map((s) => s.txnId));
  const span = [...realised.byFy, ...realised.deposits].map((y) => y.fy).sort((x, y) => x - y);
  const settled = settleYears(lines, {
    ...options,
    ...(span.length > 0 ? { fromFy: Math.min(span[0]!, options.fromFy ?? span[0]!), throughFy: Math.max(span[span.length - 1]!, options.throughFy ?? span[span.length - 1]!) } : {}),
  });
  const years: TaxYear[] = settled.map((year) => {
    const own = lines.filter((l) => l.fy === year.fy);
    const other = notCapital.filter((l) => l.fy === year.fy);
    const fyRealised = realised.byFy.find((y) => y.fy === year.fy);
    const classes = new Map<string, ClassTotal>();
    const lineReasons: Partial<Record<ReasonCode, number>> = {};
    let plain = ZERO;
    for (const l of own) {
      const k = `${l.taxClass}|${l.term}`;
      const c = classes.get(k) ?? { taxClass: l.taxClass, term: l.term, lines: 0, proceeds: ZERO, cost: ZERO, gain: ZERO, gainForTax: ZERO };
      c.lines++;
      c.proceeds = c.proceeds.plus(l.proceeds);
      c.cost = c.cost.plus(l.cost);
      c.gain = c.gain.plus(l.gain);
      c.gainForTax = c.gainForTax.plus(l.gainForTax);
      classes.set(k, c);
      plain = plain.plus(l.gain);
      for (const r of l.reasons) lineReasons[r] = (lineReasons[r] ?? 0) + 1;
    }
    const outside = other.filter((l) => inTotal.has(l.saleTxnId)).reduce((acc, l) => acc.plus(l.amount), ZERO);
    const total = fyRealised?.totalInr ?? ZERO;
    const reasons = new Set(year.reasons);
    // the return converts a foreign-currency gain by its own rule; these figures are at the app's exchange rates
    if (own.some((l) => l.foreignCurrency)) reasons.add("fx_conversion_rule");
    return {
      ...year,
      reasons: [...reasons],
      lines: own,
      byClass: [...classes.values()].sort((x, y) => x.taxClass.localeCompare(y.taxClass) || x.term.localeCompare(y.term)),
      notCapital: other,
      interest: other.filter((l) => l.instead === "interest").reduce((acc, l) => acc.plus(l.amount), ZERO),
      unitFees: { count: fyRealised?.unitFees.length ?? 0, costInr: fyRealised?.unitFeesInr ?? ZERO, unconverted: fyRealised?.unitFeesUnconverted ?? 0 },
      needs: needs.filter((n) => n.fy === year.fy),
      unsureLines: own.filter((l) => !l.sure).length,
      lineReasons,
      reconciliation: { lines: plain, notCapital: outside, realised: total, difference: plain.plus(outside).minus(total) },
    };
  });
  return { lines, notCapital, needs, years, assumptions: TAX_ASSUMPTIONS };
}
