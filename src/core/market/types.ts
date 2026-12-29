// Contracts between the refresh orchestrator and the individual data sources.

import type { Instrument } from "@/core/db/schema";
import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { HttpGet } from "./http";
import { t, type StringKey } from "@/strings";

/** `prices.source` value for user-entered prices. A manual row is never overwritten by a refresh. */
export const MANUAL_SOURCE = "manual";
/** `prices.source` (and `instruments.price_source`) of a deposit or bond valued from its own terms, not a feed. */
export const ACCRUAL_SOURCE = "accrual";

/** Each source's name; an add-on puts its own here. */
export const PRICE_SOURCE_KEY: Readonly<Record<string, StringKey>> = {
  manual: "market.source.manual",
  accrual: "market.source.accrual",
  statement: "market.source.statement",
  yahoo: "market.source.yahoo",
  mfapi: "market.source.mfapi",
  amfi: "market.source.amfi",
  "gold:india": "market.source.gold",
  frankfurter: "market.source.frankfurter",
};

/** A price or exchange-rate source as a page names it (`prices.source`, `fx_rates.source`); one with no name here shows as it is stored. */
export const priceSourceLabel = (id: string): string => (Object.hasOwn(PRICE_SOURCE_KEY, id) ? t(PRICE_SOURCE_KEY[id]!) : id);

export interface DailyPoint {
  date: IsoDate;
  price: Dec;
  currency: string;
  /** A provisional price (IBJA's opening rate): stored only for a day with no stored price from the same source. */
  keepStored?: true;
}

/** Splits and dividends reported by a feed. Splits are stored (`corporate_actions`) and applied by holdings reconstruction. */
export interface CorporateAction {
  date: IsoDate;
  kind: "split" | "dividend";
  /** Split ratio as published, e.g. "2:1" (two new for one old). */
  ratio?: string;
  /** Dividend per unit, in the feed's currency. */
  amount?: Dec;
}

export interface FetchResult {
  points: DailyPoint[];
  corporateActions?: CorporateAction[];
  /** Only the latest point could be fetched (the history stalled); the refresh does not count the range as back-filled. */
  partial?: boolean;
  /** Identifiers the source settled on the way (a Yahoo symbol found from the ISIN); the refresh stores them on the instrument. */
  resolved?: Record<string, string>;
  /** What the source wants said about this fetch (a day it could not read); the refresh lists each once. */
  notes?: string[];
}

export interface PriceSource {
  /** Written to `prices.source`, so keep it stable. */
  id: string;
  /**
   * Whether `fetchDaily` returns the splits in its range and serves closes adjusted for every split up to the time of the fetch,
   * as Yahoo does (`close` is split-adjusted; only `adjclose` also takes dividends out). Such a source is asked for the whole
   * history once, so no split is missed, and the refresh multiplies each close by the splits after its date, so the stored price
   * is what traded that day and values the units the ledger held that day.
   */
  reportsCorporateActions?: boolean;
  /**
   * When a source before it in the order served closes that begin after the range asked (a listing that starts later than
   * the history the ledger needs), this one is asked for the days before that first close; it never replaces a day the leading
   * source served or stored. For a source whose history starts earlier than the leading one's; an add-on may bring one.
   */
  fillsEarlierDays?: boolean;
  supports(instr: Instrument): boolean;
  /** Daily closes in [from, to] inclusive. An empty `points` means "no data", letting the caller fall through to the next source. */
  fetchDaily(instr: Instrument, from: IsoDate, to: IsoDate, http: HttpGet): Promise<FetchResult>;
}

export interface FxPoint {
  date: IsoDate;
  /** 1 base = rate quote. */
  rate: Dec;
}

export interface FxSource {
  id: string;
  supports(base: string, quote: string): boolean;
  fetchRange(base: string, quote: string, from: IsoDate, to: IsoDate, http: HttpGet): Promise<FxPoint[]>;
}
