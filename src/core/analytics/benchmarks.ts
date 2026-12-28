// Benchmark comparison (Nifty 50, S&P 500). Pure TS.
//
// A benchmark is an ordinary instrument row whose `identifiers.benchmark` is one of the ids below, or
// (fallback) whose symbol / identifiers.yahoo is the conventional ticker. Its prices live in the prices
// table like any other instrument; USD benchmarks are converted to INR with the FX table on each date, so
// the comparison is what an Indian investor would actually have earned.
//
// Every lookup needs a *fresh* price (not older than `staleDays`) for the date in question. Where that is
// missing, the result is `{ kind: "gap", gap: { from, to } }` naming the dates we could not price, never
// a NaN or a silently stale number.

import type { Instrument } from "@/core/db/schema";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, type IsoDate } from "@/core/model/dates";
import { DEFAULT_STALE_DAYS } from "@/core/engine/market";
import type { ValuationContext } from "@/core/engine/valuation";
import { xirr, type CashFlow, type XirrResult } from "./xirr";

export type BenchmarkId = "nifty50" | "sp500";

export interface Benchmark {
  label: string;
  /** Symbols that mean it when no instrument is tagged as it. */
  fallbackSymbols: readonly string[];
  /** The index made for it when there is none: the ticker its feed knows, and how it is classed. */
  index: Pick<Instrument, "currency" | "assetClass" | "geography"> & { symbol: string };
}

/** In the order they are offered. */
export const BENCHMARKS: Readonly<Record<BenchmarkId, Benchmark>> = {
  nifty50: { label: "Nifty 50", fallbackSymbols: ["^NSEI", "NIFTY 50", "NIFTY50"], index: { symbol: "^NSEI", currency: "INR", assetClass: "equity", geography: "india" } },
  sp500: { label: "S&P 500", fallbackSymbols: ["^GSPC", "SPX"], index: { symbol: "^GSPC", currency: "USD", assetClass: "equity", geography: "us" } },
};
export const benchmarkIds = (): BenchmarkId[] => Object.keys(BENCHMARKS) as BenchmarkId[];

export function isBenchmarkId(s: string): s is BenchmarkId {
  return Object.hasOwn(BENCHMARKS, s);
}

/** The instrument standing for each benchmark, when one exists: explicit tag first, ticker fallback second. */
export function resolveBenchmarks(instruments: readonly Instrument[]): Partial<Record<BenchmarkId, Instrument>> {
  const out: Partial<Record<BenchmarkId, Instrument>> = {};
  for (const i of instruments) {
    const tag = i.identifiers["benchmark"];
    if (tag && isBenchmarkId(tag) && !out[tag]) out[tag] = i;
  }
  for (const id of benchmarkIds()) {
    if (out[id]) continue;
    const symbols = BENCHMARKS[id].fallbackSymbols;
    const match = instruments.find((i) => symbols.includes(i.symbol ?? "") || symbols.includes(i.identifiers["yahoo"] ?? ""));
    if (match) out[id] = match;
  }
  return out;
}

export interface PriceGap {
  from: IsoDate;
  to: IsoDate;
  /** What was missing: a fresh price, or an FX rate for the price currency. */
  missing: "price" | "fx";
}

export type Levelled<T> = ({ kind: "ok" } & T) | { kind: "gap"; gap: PriceGap };

/** Benchmark level in INR on `date` (latest fresh price x FX), or the reason it cannot be had. */
export function benchmarkLevelInr(
  ctx: ValuationContext,
  instrument: Instrument,
  date: IsoDate,
  staleDays: number = ctx.staleDays ?? DEFAULT_STALE_DAYS,
): Levelled<{ levelInr: Dec; priceDate: IsoDate }> {
  const p = ctx.prices.latest(instrument.id, date, staleDays);
  if (!p || p.stale) {
    return { kind: "gap", gap: { from: p ? addDays(p.date, 1) : date, to: date, missing: "price" } };
  }
  const rate = ctx.fx.rate(p.currency, ctx.baseCurrency, date);
  if (rate === null) return { kind: "gap", gap: { from: date, to: date, missing: "fx" } };
  return { kind: "ok", levelInr: p.price.times(rate), priceDate: p.date };
}

/** Merge per-date gaps into one explicit range covering everything we could not price. */
function mergeGaps(gaps: readonly PriceGap[]): PriceGap {
  const first = gaps[0]!;
  let from = first.from;
  let to = first.to;
  let missing = first.missing;
  for (const g of gaps) {
    if (g.from < from) from = g.from;
    if (g.to > to) to = g.to;
    if (g.missing === "price") missing = "price";
  }
  return { from, to, missing };
}

export interface BenchmarkTwr {
  cumulative: Dec;
  /** Null when `from` = `to`. */
  annualised: Dec | null;
  startLevelInr: Dec;
  endLevelInr: Dec;
  days: number;
}

/** Buy-and-hold return of the benchmark in INR over (from, to]. No flows, so TWR is just the level ratio. */
export function benchmarkTwr(ctx: ValuationContext, instrument: Instrument, from: IsoDate, to: IsoDate): Levelled<BenchmarkTwr> {
  const start = benchmarkLevelInr(ctx, instrument, from);
  const end = benchmarkLevelInr(ctx, instrument, to);
  const gaps = [start, end].flatMap((x) => (x.kind === "gap" ? [x.gap] : []));
  if (start.kind === "gap" || end.kind === "gap") return { kind: "gap", gap: mergeGaps(gaps) };
  if (start.levelInr.lte(0)) return { kind: "gap", gap: { from, to: from, missing: "price" } };
  const ratio = end.levelInr.div(start.levelInr);
  const days = daysBetween(from, to);
  return {
    kind: "ok",
    cumulative: ratio.minus(1),
    annualised: days > 0 ? D(Math.pow(ratio.toNumber(), 365 / days) - 1) : null,
    startLevelInr: start.levelInr,
    endLevelInr: end.levelInr,
    days,
  };
}

export interface BenchmarkXirr {
  xirr: XirrResult;
  /** Units of the benchmark the same flows would have bought (negative if net sold). */
  units: Dec;
  /** What those units are worth on `to`. */
  terminalValueInr: Dec;
  /** The flows actually used, including the synthetic terminal flow. */
  cashFlows: CashFlow[];
}

/**
 * "Had every rupee that went into the scope gone into the benchmark instead": each investor flow buys
 * (contribution) or sells (receipt) benchmark units at that day's INR level; the units are marked to
 * market on `to`, and XIRR runs on the same dates. `flows` must EXCLUDE the scope's own terminal value
 * (use `FlowExtraction.flows` plus the opening value, not `toCashFlows`).
 */
export function benchmarkXirr(ctx: ValuationContext, instrument: Instrument, flows: readonly CashFlow[], to: IsoDate): Levelled<BenchmarkXirr> {
  const gaps: PriceGap[] = [];
  let units = ZERO;
  const used: CashFlow[] = [];
  for (const f of flows) {
    if (f.amount.isZero()) continue;
    const lvl = benchmarkLevelInr(ctx, instrument, f.date);
    if (lvl.kind === "gap") {
      gaps.push(lvl.gap);
      continue;
    }
    units = units.minus(f.amount.div(lvl.levelInr)); // contribution (negative) buys units
    used.push(f);
  }
  const end = benchmarkLevelInr(ctx, instrument, to);
  if (end.kind === "gap") gaps.push(end.gap);
  if (gaps.length > 0) return { kind: "gap", gap: mergeGaps(gaps) };
  const terminal = units.times((end as { levelInr: Dec }).levelInr);
  const cashFlows = [...used, { date: to, amount: terminal }];
  return { kind: "ok", xirr: xirr(cashFlows), units, terminalValueInr: terminal, cashFlows };
}

/** Benchmark level per date for charting; null where no fresh price/FX exists. */
export function benchmarkLevels(ctx: ValuationContext, instrument: Instrument, dates: readonly IsoDate[]): (Dec | null)[] {
  return dates.map((d) => {
    const l = benchmarkLevelInr(ctx, instrument, d);
    return l.kind === "ok" ? l.levelInr : null;
  });
}
