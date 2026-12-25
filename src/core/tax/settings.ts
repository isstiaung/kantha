// The few things the owner tells the app about their tax, kept so they hold after everything is imported again: each
// change is one journalled decision (`tax.setting`, src/core/decisions/actions/tax.ts), stored under settings keys that name
// nothing by a row id. A fund is named by its `taxKey` (ISIN, else symbol, else name as printed), a year by its starting year.
//
//   slab rate        the owner's marginal slab rate, percent, or not set: without it slab-rate income gets an amount and no tax
//   surcharge        percent of tax, 0 unless set; capped where the rules cap it
//   one instalment   the owner pays advance tax in one instalment by 15 March (the presumptive scheme); off unless set
//   how a fund is taxed   the owner's answer per fund (equity, hybrid, debt, other); removed, the app reads the fund again
//   losses as filed  the losses brought forward into a financial year as the return carried them, in place of the app's own

import type { Db } from "@/core/db/drizzle";
import { D, type Dec } from "@/core/model/decimal";
import { getSetting, setSetting } from "@/core/repo/settings";
import { t } from "@/strings";
import { FUND_TAX_KINDS, type FundTaxKind } from "./classify";
import type { CapitalGainsOptions, CarriedLoss } from "./gains";

/** `{ slabRate: "30" | null, surchargeRate: "10" }`: percents as text. */
export const TAX_RATES_KEY = "tax.rates";
/** `{ oneInstalment: true }`. */
export const TAX_ADVANCE_KEY = "tax.advance";
/** `{ [taxKey]: FundTaxKind }`. */
export const TAX_FUND_KINDS_KEY = "tax.fundKinds";
/** `{ [financial year the losses open]: { fy, shortTerm, longTerm }[] }`: amounts as text. */
export const TAX_OPENING_LOSSES_KEY = "tax.openingLosses";

/** A loss of financial year `fy` as the journal and the settings keep it (a type, not an interface: it is part of a payload). */
export type FiledLoss = {
  fy: number;
  shortTerm: string;
  longTerm: string;
};

/** One change to the tax settings: what the decision's payload is, and what `applyTaxSetting` takes. */
export type TaxSettingChange =
  /** The marginal slab rate, percent; null: not set. */
  | { what: "slabRate"; percent: string | null }
  /** The surcharge, percent of tax; null: back to none. */
  | { what: "surchargeRate"; percent: string | null }
  /** Advance tax in one instalment (the presumptive scheme), or in four. */
  | { what: "oneInstalment"; on: boolean }
  /** How a fund is taxed, by its `taxKey`; null: as the app reads it. `name` is the fund's name, for the decision's line only. */
  | { what: "fundKind"; key: string; name: string; kind: FundTaxKind | null }
  /** The losses brought forward into financial year `fy` as filed; null: as the app works them out. */
  | { what: "openingLosses"; fy: number; losses: FiledLoss[] | null };

export interface TaxSettings {
  /** Percent; null: not set. */
  slabRate: Dec | null;
  /** Percent of tax; zero unless set. */
  surchargeRate: Dec;
  /** Advance tax in one instalment by 15 March (the presumptive scheme). */
  oneInstalment: boolean;
  /** By `taxKey`. */
  fundKinds: Record<string, FundTaxKind>;
  /** By the financial year the losses open, each naming the year the loss arose. */
  openingLosses: Record<number, CarriedLoss[]>;
}

export const DEFAULT_TAX_SETTINGS: TaxSettings = { slabRate: null, surchargeRate: D(0), oneInstalment: false, fundKinds: {}, openingLosses: {} };

const isFundTaxKind = (v: unknown): v is FundTaxKind => (FUND_TAX_KINDS as readonly unknown[]).includes(v);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A percent from 0 to 100 as the settings keep it, or null when the text is not one. */
function percentOf(v: unknown): Dec | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  if (typeof v === "string" && !/^\d+(?:\.\d+)?$/.test(v.trim())) return null;
  const d = D(typeof v === "string" ? v.trim() : v);
  return d.isFinite() && d.gte(0) && d.lte(100) ? d : null;
}

/** An amount of zero or more, or null when the text is not one. */
function amountOf(v: unknown): Dec | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  if (typeof v === "string" && !/^\d+(?:\.\d+)?$/.test(v.trim())) return null;
  const d = D(typeof v === "string" ? v.trim() : v);
  return d.isFinite() ? d : null;
}

const isYear = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1900 && v <= 2200;

/**
 * The change as it is kept, or an error that says what is wrong with it: a rate from 0 to 100, a fund kind the app knows, a
 * loss of zero or more from an earlier financial year, each year once. Numbers come back as plain text ("30", "12500.5").
 */
export function checkedTaxSetting(change: TaxSettingChange): TaxSettingChange {
  switch (change.what) {
    case "slabRate":
    case "surchargeRate": {
      if (change.percent === null) return { what: change.what, percent: null };
      const percent = percentOf(change.percent);
      if (percent === null) throw new Error(t(change.what === "slabRate" ? "core.errors.tax.slabRate" : "core.errors.tax.surchargeRate"));
      return { what: change.what, percent: percent.toFixed() };
    }
    case "oneInstalment":
      return { what: "oneInstalment", on: change.on === true };
    case "fundKind": {
      const key = typeof change.key === "string" ? change.key.trim() : "";
      if (key === "" || (change.kind !== null && !isFundTaxKind(change.kind))) throw new Error(t("core.errors.tax.fundKind"));
      return { what: "fundKind", key, name: typeof change.name === "string" ? change.name : key, kind: change.kind };
    }
    case "openingLosses": {
      if (!isYear(change.fy)) throw new Error(t("core.errors.tax.lossYear"));
      if (change.losses === null) return { what: "openingLosses", fy: change.fy, losses: null };
      const seen = new Set<number>();
      const losses: FiledLoss[] = [];
      for (const l of change.losses) {
        if (!isYear(l.fy) || l.fy >= change.fy || seen.has(l.fy)) throw new Error(t("core.errors.tax.lossYear"));
        seen.add(l.fy);
        const shortTerm = amountOf(l.shortTerm);
        const longTerm = amountOf(l.longTerm);
        if (shortTerm === null || longTerm === null) throw new Error(t("core.errors.tax.lossAmount"));
        losses.push({ fy: l.fy, shortTerm: shortTerm.toFixed(), longTerm: longTerm.toFixed() });
      }
      return { what: "openingLosses", fy: change.fy, losses: losses.sort((x, y) => x.fy - y.fy) };
    }
  }
}

type StoredRates = { slabRate?: unknown; surchargeRate?: unknown };

async function storedObject(db: Db, key: string): Promise<Record<string, unknown>> {
  const v = await getSetting<unknown>(db, key);
  return isObject(v) ? v : {};
}

/** The settings as they stand; anything stored that the app does not know (a kind, a number that is not one) is left out. */
export async function loadTaxSettings(db: Db): Promise<TaxSettings> {
  const rates: StoredRates = await storedObject(db, TAX_RATES_KEY);
  const advance = await storedObject(db, TAX_ADVANCE_KEY);
  const fundKinds = Object.fromEntries(Object.entries(await storedObject(db, TAX_FUND_KINDS_KEY)).filter((e): e is [string, FundTaxKind] => isFundTaxKind(e[1])));
  const openingLosses: Record<number, CarriedLoss[]> = {};
  for (const [year, list] of Object.entries(await storedObject(db, TAX_OPENING_LOSSES_KEY))) {
    const fy = Number(year);
    if (!isYear(fy) || !Array.isArray(list)) continue;
    const losses: CarriedLoss[] = [];
    for (const l of list as unknown[]) {
      if (!isObject(l) || !isYear(l.fy)) continue;
      const shortTerm = amountOf(l.shortTerm);
      const longTerm = amountOf(l.longTerm);
      if (shortTerm !== null && longTerm !== null) losses.push({ fy: l.fy, shortTerm, longTerm });
    }
    openingLosses[fy] = losses;
  }
  return {
    slabRate: rates.slabRate === null || rates.slabRate === undefined ? null : percentOf(rates.slabRate),
    surchargeRate: percentOf(rates.surchargeRate) ?? D(0),
    oneInstalment: advance.oneInstalment === true,
    fundKinds,
    openingLosses,
  };
}

/** The settings in the shape `capitalGains`, `taxLines` and `settleYears` take; add `fmv2018` and the years to list. */
export function gainsOptions(s: TaxSettings): Required<Pick<CapitalGainsOptions, "slabRate" | "surchargeRate" | "fundKinds" | "openingLosses">> {
  return { slabRate: s.slabRate, surchargeRate: s.surchargeRate, fundKinds: s.fundKinds, openingLosses: s.openingLosses };
}

/** The marginal slab rate, percent; null: not set. */
export async function setSlabRate(db: Db, percent: string | null): Promise<void> {
  await applyTaxSetting(db, { what: "slabRate", percent });
}

/** The surcharge, percent of tax; null: none. */
export async function setSurchargeRate(db: Db, percent: string | null): Promise<void> {
  await applyTaxSetting(db, { what: "surchargeRate", percent });
}

/** Advance tax in one instalment by 15 March (the presumptive scheme), or in four. */
export async function setOneInstalment(db: Db, on: boolean): Promise<void> {
  await applyTaxSetting(db, { what: "oneInstalment", on });
}

/** How a fund is taxed, by its `taxKey`; null leaves it to the app's own reading again. */
export async function setFundTaxKind(db: Db, key: string, kind: FundTaxKind | null): Promise<void> {
  await applyTaxSetting(db, { what: "fundKind", key, name: key, kind });
}

/** The losses brought forward into financial year `fy` as filed; null leaves them to the app's own figures again. */
export async function setOpeningLosses(db: Db, fy: number, losses: readonly FiledLoss[] | null): Promise<void> {
  await applyTaxSetting(db, { what: "openingLosses", fy, losses: losses === null ? null : [...losses] });
}

/** Writes one change, checked first. What the click and the replay both run. */
export async function applyTaxSetting(db: Db, change: TaxSettingChange): Promise<void> {
  const c = checkedTaxSetting(change);
  switch (c.what) {
    case "slabRate":
    case "surchargeRate": {
      const rates = await storedObject(db, TAX_RATES_KEY);
      await setSetting(db, TAX_RATES_KEY, { ...rates, [c.what]: c.percent });
      return;
    }
    case "oneInstalment":
      await setSetting(db, TAX_ADVANCE_KEY, { ...(await storedObject(db, TAX_ADVANCE_KEY)), oneInstalment: c.on });
      return;
    case "fundKind": {
      const next = { ...(await storedObject(db, TAX_FUND_KINDS_KEY)) };
      if (c.kind === null) delete next[c.key];
      else next[c.key] = c.kind;
      await setSetting(db, TAX_FUND_KINDS_KEY, next);
      return;
    }
    case "openingLosses": {
      const next = { ...(await storedObject(db, TAX_OPENING_LOSSES_KEY)) };
      if (c.losses === null) delete next[String(c.fy)];
      else next[String(c.fy)] = c.losses;
      await setSetting(db, TAX_OPENING_LOSSES_KEY, next);
      return;
    }
  }
}
