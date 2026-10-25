// Contracts between the refresh orchestrator and the individual data sources.

import type { Instrument } from "@/core/db/schema";
import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { HttpGet } from "./http";

/** `prices.source` value for user-entered prices. A manual row is never overwritten by a refresh. */
export const MANUAL_SOURCE = "manual";

export interface DailyPoint {
  date: IsoDate;
  price: Dec;
  currency: string;
}

/** Splits and dividends reported by a feed. Stored nowhere yet; later phases turn them into CORP_ACTION suggestions. */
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
}

export interface PriceSource {
  /** Written to `prices.source`, so keep it stable. */
  id: string;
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
