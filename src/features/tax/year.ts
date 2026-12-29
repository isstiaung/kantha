// What the "By year" tab shows, worked out from the tax module's year: which years to offer, the words for a bucket, a class
// and a term, the set-off steps and the losses ledger without the paise left over by rounding, gains by holding, and the
// reasons and needs grouped. Pure: no DOM; texts come from the catalog.

import { indianFy } from "@/core/analytics/periods";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import {
  ACT_2025_FROM,
  CHARGE_SECTIONS,
  type BucketTotal,
  type Charge,
  type IncomeYear,
  type NeedKind,
  type NotCapitalKind,
  type RateSpec,
  type ReasonCode,
  type SetOffStep,
  type TaxClass,
  type TaxLine,
  type TaxNeed,
  type TaxYear,
  type Term,
} from "@/core/tax";
import { t, type StringKey } from "@/strings";
import { exactPercent, financialYear, money } from "@/strings/format";

/** Under one rupee: what rounding leaves over. Never listed as a loss, a set-off or a gain of its own. */
export const isDust = (d: Dec): boolean => d.abs().lt(1);

/** Every financial year either report has, newest first. */
export function yearsNewestFirst(...reports: readonly { years: readonly { fy: number }[] }[]): number[] {
  return [...new Set(reports.flatMap((r) => r.years.map((y) => y.fy)))].sort((x, y) => y - x);
}

/** The year a picker opens on: the financial year of `today` when it is listed, else the newest. */
export function defaultYear(years: readonly number[], today: string): number | null {
  const now = indianFy(today);
  return years.includes(now) ? now : (years[0] ?? null);
}

const ACT_2025_FY = indianFy(ACT_2025_FROM);

/** The section a charging provision goes by in a financial year: the 1961 Act's until FY 2025-26, the 2025 Act's after. */
export function sectionOf(charge: Charge, fy: number): string | null {
  const s = CHARGE_SECTIONS[charge];
  return fy >= ACT_2025_FY ? s.act2025 : s.act1961;
}

export const termText = (term: Term): string => t(`tax.year.term.${term}`);
export const classText = (taxClass: TaxClass): string => t(`tax.year.class.${taxClass}`);
export const notCapitalText = (kind: NotCapitalKind): string => t(`tax.year.notCapital.kind.${kind}`);

const rateText = (rate: RateSpec): string => (rate.type === "flat" ? exactPercent(D(rate.percent)) : "");

export const BUCKET_KEY: Readonly<Partial<Record<Charge, StringKey>>> = { "111A": "tax.year.bucket.short111A", "112A": "tax.year.bucket.long112A", "112": "tax.year.bucket.long112" };

/** A bucket in words: "Long-term, listed shares and equity funds (section 112A), 12.5%". */
export function bucketText(b: Pick<BucketTotal, "term" | "charge" | "rate">, fy: number): string {
  const section = sectionOf(b.charge, fy) ?? "";
  const rate = rateText(b.rate);
  if (b.rate.type === "exempt") return t("tax.year.bucket.exempt");
  if (b.rate.type === "slab") return t(b.term === "long" ? "tax.year.bucket.longSlab" : "tax.year.bucket.shortSlab");
  const key = BUCKET_KEY[b.charge];
  return key ? t(key, { section, rate }) : t("tax.year.bucket.other", { term: termText(b.term), rate });
}

/** A bucket's key (`term|charge|rate`) in words, for a set-off step or a part of the exemption. */
export function bucketKeyText(key: string, fy: number): string {
  const [term = "short", charge = "normal", rate = "slab"] = key.split("|");
  const spec: RateSpec = rate === "slab" ? { type: "slab" } : rate === "exempt" ? { type: "exempt" } : { type: "flat", percent: rate };
  return bucketText({ term: term as Term, charge: (charge in CHARGE_SECTIONS ? charge : "normal") as Charge, rate: spec }, fy);
}

/** The rate and section a line was taxed under: "12.5% (section 112A)", "Your slab rate", "Tax-free (section 10(38))". */
export function lineRuleText(l: Pick<TaxLine, "rate" | "section">): string {
  const section = l.section ?? "";
  if (l.rate.type === "exempt") return l.section ? t("tax.year.rule.exemptSection", { section }) : t("tax.year.rule.exempt");
  if (l.rate.type === "slab") return l.section ? t("tax.year.rule.slabSection", { section }) : t("tax.year.rule.slab");
  const rate = rateText(l.rate);
  return l.section ? t("tax.year.rule.flatSection", { rate, section }) : t("tax.year.rule.flat", { rate });
}

/** What a line's sale brought in as the law counts it, so that sale value − cost for tax = gain for tax on every line. */
export const lineSaleValue = (l: Pick<TaxLine, "gainForTax" | "costForTax" | "cost">): Dec => l.gainForTax.plus(l.costForTax ?? l.cost);

/** The notes under the table of gains, in order: what is in none of its totals. */
export const GAIN_NOTES: readonly { id: string; text: (year: Pick<TaxYear, "exempt" | "unitFees" | "buckets">) => string | null }[] = [
  { id: "tax_free", text: (year) => (isDust(year.exempt) ? null : t("tax.year.gains.taxFree", { amount: money(year.exempt) })) },
  { id: "unit_fees", text: (year) => (year.unitFees.count === 0 ? null : t("tax.year.gains.unitFees", { count: year.unitFees.count, amount: money(year.unitFees.costInr) })) },
];

/** The buckets worth a row: those with a gain or a loss of a rupee or more. */
export function shownBuckets(year: Pick<TaxYear, "buckets">): BucketTotal[] {
  return year.buckets.filter((b) => !isDust(b.gains) || !isDust(b.losses));
}

// -- set-off and losses -------------------------------------------------------------------------------------------------------

/** The set-off steps worth saying: those of a rupee or more, in the order they were made. */
export function setOffSteps(year: Pick<TaxYear, "setOff">): SetOffStep[] {
  return year.setOff.filter((s) => !isDust(s.amount));
}

/** One set-off step as a sentence: which loss, how much, against which gains. */
export function setOffText(step: SetOffStep, fy: number): string {
  const values = { amount: money(step.amount), gains: bucketKeyText(step.bucket, fy), year: financialYear(step.lossFy) };
  if (step.from === "current") return t(step.lossTerm === "long" ? "tax.year.setOff.currentLong" : "tax.year.setOff.currentShort", values);
  return t(step.lossTerm === "long" ? "tax.year.setOff.carriedLong" : "tax.year.setOff.carriedShort", values);
}

/** One line of the losses ledger: a loss of one financial year and one term, and what became of it this year. */
export interface LossRow {
  /** The year the loss arose. */
  fy: number;
  term: "short" | "long";
  /** Brought forward into this year. */
  broughtIn: Dec;
  /** Of that, set off this year. */
  used: Dec;
  /** Of that, lapsed at the end of this year. */
  lapsed: Dec;
  /** This year's own loss left after set-off within the year. */
  arose: Dec;
  /** Carried forward to the next year. */
  carriedOut: Dec;
}

/** The losses ledger by the year and term of each loss, oldest first; a line of nothing but paise is left out. */
export function lossRows(year: Pick<TaxYear, "fy" | "losses">): LossRow[] {
  const rows = new Map<string, LossRow>();
  const row = (fy: number, term: "short" | "long"): LossRow => {
    const key = `${fy}|${term}`;
    let r = rows.get(key);
    if (!r) {
      r = { fy, term, broughtIn: ZERO, used: ZERO, lapsed: ZERO, arose: ZERO, carriedOut: ZERO };
      rows.set(key, r);
    }
    return r;
  };
  const { losses } = year;
  for (const [list, field] of [[losses.carriedIn, "broughtIn"], [losses.used, "used"], [losses.lapsed, "lapsed"], [losses.carriedOut, "carriedOut"]] as const) {
    for (const l of list) {
      row(l.fy, "short")[field] = row(l.fy, "short")[field].plus(l.shortTerm);
      row(l.fy, "long")[field] = row(l.fy, "long")[field].plus(l.longTerm);
    }
  }
  row(year.fy, "short").arose = losses.added.shortTerm;
  row(year.fy, "long").arose = losses.added.longTerm;
  return [...rows.values()]
    .filter((r) => ![r.broughtIn, r.used, r.lapsed, r.arose, r.carriedOut].every(isDust))
    .sort((x, y) => x.fy - y.fy || (x.term === y.term ? 0 : x.term === "short" ? -1 : 1));
}

// -- the estimate -------------------------------------------------------------------------------------------------------------

/** The estimate's tax split the way the page says it: at the flat rates, and on the part taxed at the slab rate. */
export function estimateParts(year: Pick<TaxYear, "buckets" | "estimate">): { flatTax: Dec; slabTaxable: Dec; slabTax: Dec | null } {
  let flatTax = ZERO;
  let slabTax: Dec | null = year.estimate.slabRate === null ? null : ZERO;
  for (const b of year.buckets) {
    if (b.rate.type === "slab") slabTax = slabTax === null || b.tax === null ? slabTax : slabTax.plus(b.tax);
    else if (b.tax !== null) flatTax = flatTax.plus(b.tax);
  }
  return { flatTax, slabTaxable: year.estimate.slabTaxable, slabTax };
}

// -- gains by holding ---------------------------------------------------------------------------------------------------------

export interface HoldingGains {
  /** Instrument and class: a row's key. */
  id: string;
  instrumentId: string;
  instrumentKey: string;
  taxClass: TaxClass;
  /** By sale day, then purchase day. */
  lines: TaxLine[];
  /** Gain for tax of the short-term lines, and of the long-term lines. */
  short: Dec;
  long: Dec;
  /** Of the above: on lines the law does not tax. */
  taxFree: Dec;
  gainForTax: Dec;
  /** proceeds − cost, as Returns has it. */
  gain: Dec;
  unsure: number;
  reasons: ReasonCode[];
}

/** The year's lines by instrument, largest gain or loss for tax first. */
export function gainsByHolding(lines: readonly TaxLine[]): HoldingGains[] {
  const out = new Map<string, HoldingGains>();
  for (const l of lines) {
    const id = `${l.instrumentId}|${l.taxClass}`;
    let h = out.get(id);
    if (!h) {
      h = { id, instrumentId: l.instrumentId, instrumentKey: l.instrumentKey, taxClass: l.taxClass, lines: [], short: ZERO, long: ZERO, taxFree: ZERO, gainForTax: ZERO, gain: ZERO, unsure: 0, reasons: [] };
      out.set(id, h);
    }
    h.lines.push(l);
    if (l.term === "short") h.short = h.short.plus(l.gainForTax);
    else if (l.term === "long") h.long = h.long.plus(l.gainForTax);
    if (l.charge === "exempt") h.taxFree = h.taxFree.plus(l.gainForTax);
    h.gainForTax = h.gainForTax.plus(l.gainForTax);
    h.gain = h.gain.plus(l.gain);
    if (!l.sure) h.unsure++;
    for (const r of l.reasons) if (!h.reasons.includes(r)) h.reasons.push(r);
  }
  for (const h of out.values()) h.lines.sort((x, y) => x.sold.localeCompare(y.sold) || (x.acquired ?? "").localeCompare(y.acquired ?? ""));
  return [...out.values()].sort((x, y) => y.gainForTax.abs().cmp(x.gainForTax.abs()) || x.id.localeCompare(y.id));
}

// -- not capital gains --------------------------------------------------------------------------------------------------------

const NOT_CAPITAL_ORDER: readonly NotCapitalKind[] = ["interest", "retirement", "salary", "cash", "none"];

/** The sales that are not capital gains, by what they are instead. */
export function notCapitalGroups(lines: TaxYear["notCapital"]): { kind: NotCapitalKind; sales: number; amount: Dec }[] {
  return NOT_CAPITAL_ORDER.map((kind) => {
    const own = lines.filter((l) => l.instead === kind);
    return { kind, sales: own.length, amount: own.reduce((acc, l) => acc.plus(l.amount), ZERO) };
  }).filter((g) => g.sales > 0);
}

// -- not sure, and needed -----------------------------------------------------------------------------------------------------

export interface UnsureItem {
  code: string;
  /** How many lines carry the reason; 0 when it is about the year as a whole. */
  lines: number;
}

type GainsYear = Pick<TaxYear, "reasons" | "lineReasons" | "unitFees">;
type YearIncome = Pick<IncomeYear, "reasons">;

/** Where the reasons come from, in the order they are listed: the lines (the most lines first), the year, its income. */
export const UNSURE_FROM: readonly { id: string; items: (year: GainsYear | null, income: YearIncome | null) => UnsureItem[] }[] = [
  { id: "lines", items: (year) => Object.entries(year?.lineReasons ?? {}).map(([code, n]) => ({ code, lines: n ?? 0 })).filter((x) => x.lines > 0).sort((x, y) => y.lines - x.lines) },
  { id: "year", items: (year) => (year?.reasons ?? []).map((code) => ({ code, lines: 0 })) },
  { id: "income", items: (_, income) => (income?.reasons ?? []).map((code) => ({ code, lines: 0 })) },
];

/** Every reason on the year, its lines and its income, once each. */
export function unsureItems(year: GainsYear | null, income: YearIncome | null): UnsureItem[] {
  const items = new Map<string, UnsureItem>();
  for (const { code, lines } of UNSURE_FROM.flatMap((from) => from.items(year, income))) {
    const had = items.get(code);
    if (had) had.lines = Math.max(had.lines, lines);
    else items.set(code, { code, lines });
  }
  return [...items.values()];
}

/** Which tab puts a need right, if one does. */
export type NeedFix = "schedule" | null;

export interface NeedItem {
  kind: NeedKind;
  instrumentId: string;
  instrumentKey: string;
  /** How many lots (a sale's part bought in one purchase) lack it. */
  lots: number;
  /** The financial years whose cost inflation index is missing. */
  indexYears: number[];
  fix: NeedFix;
}

/** The year's needs by kind and instrument. */
export function needItems(needs: readonly TaxNeed[]): NeedItem[] {
  const out = new Map<string, NeedItem>();
  for (const n of needs) {
    const key = `${n.kind}|${n.instrumentId}`;
    let item = out.get(key);
    if (!item) {
      item = { kind: n.kind, instrumentId: n.instrumentId, instrumentKey: n.instrumentKey, lots: 0, indexYears: [], fix: n.kind === "fmv_2018" || n.kind === "fmv_2018_restructured" ? "schedule" : null };
      out.set(key, item);
    }
    item.lots++;
    if (n.indexFy !== null && !item.indexYears.includes(n.indexFy)) item.indexYears.push(n.indexFy);
  }
  for (const item of out.values()) item.indexYears.sort((x, y) => x - y);
  return [...out.values()].sort((x, y) => x.kind.localeCompare(y.kind) || x.instrumentKey.localeCompare(y.instrumentKey));
}

/** The reasons that mean the app could not tell how a fund is taxed: the owner's answer under Settings settles each. */
export const FUND_NOT_CLASSED: readonly ReasonCode[] = ["fund_mix_not_known", "fund_of_funds"];

/** The funds among the lines that the app could not class for sure, once each. */
export function fundsToClass(lines: readonly TaxLine[]): { instrumentId: string; instrumentKey: string; code: ReasonCode; lines: number }[] {
  const out = new Map<string, { instrumentId: string; instrumentKey: string; code: ReasonCode; lines: number }>();
  for (const l of lines) {
    const code = l.reasons.find((r) => FUND_NOT_CLASSED.includes(r));
    if (!code) continue;
    const had = out.get(l.instrumentId);
    if (had) had.lines++;
    else out.set(l.instrumentId, { instrumentId: l.instrumentId, instrumentKey: l.instrumentKey, code, lines: 1 });
  }
  return [...out.values()].sort((x, y) => x.instrumentKey.localeCompare(y.instrumentKey));
}
