// One-call returns report for the Returns page: portfolio, per-account and per-instrument XIRR/TWR over a
// period, with benchmark comparison, from a single ledger sweep per metric. Pure TS.

import type { Instrument } from "@/core/db/schema";
import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { PORTFOLIO_ACCOUNT_TYPES } from "@/core/model/enums";
import { scopeSeries, type AnalyticsContext, type SeriesPoint } from "./context";
import { extractFlows, flowsAsCashFlows, toCashFlows, type FlowExtraction } from "./flows";
import { sampleDates } from "./periods";
import { scopeKey, valuedInScope, type Scope } from "./scope";
import { twr, type TwrResult } from "./twr";
import { xirr, type CashFlow, type XirrResult } from "./xirr";
import { benchmarkLevels, benchmarkTwr, benchmarkXirr, resolveBenchmarks, type BenchmarkId, type BenchmarkTwr, type BenchmarkXirr, type Levelled } from "./benchmarks";

export interface ScopeReturns {
  scope: Scope;
  key: string;
  flows: FlowExtraction;
  startValueInr: Dec;
  endValueInr: Dec;
  /** Net money added over the window (portfolio perspective). */
  netContributionInr: Dec;
  gainInr: Dec;
  xirr: XirrResult;
  twr: TwrResult;
  series: SeriesPoint[];
}

export function scopeReturns(a: AnalyticsContext, scope: Scope, from: IsoDate, to: IsoDate, series?: SeriesPoint[]): ScopeReturns {
  const flows = extractFlows(a, scope, from, to);
  const s = series ?? scopeSeries(a, [scope], sampleDates(from, to))[0] ?? [];
  return {
    scope,
    key: scopeKey(scope),
    flows,
    startValueInr: flows.startValueInr,
    endValueInr: flows.endValueInr,
    netContributionInr: flows.netContributionInr,
    gainInr: flows.gainInr,
    xirr: xirr(toCashFlows(flows)),
    twr: twr(s, flowsAsCashFlows(flows.flows)),
    series: s,
  };
}

export interface BenchmarkComparison {
  id: BenchmarkId;
  instrument: Instrument;
  twr: Levelled<BenchmarkTwr>;
  /** The portfolio's own flows invested in the benchmark instead. */
  sameFlowsXirr: Levelled<BenchmarkXirr>;
  /** Growth-of-one index on the report dates; null where a price/FX is missing. */
  growth: (Dec | null)[];
}

export interface ReturnsReport {
  from: IsoDate;
  to: IsoDate;
  dates: IsoDate[];
  portfolio: ScopeReturns;
  accounts: ScopeReturns[];
  instruments: ScopeReturns[];
  benchmarks: BenchmarkComparison[];
}

/** Accounts and instruments that had any value or any flow inside the window, so empty rows do not appear. */
function activeScopes(a: AnalyticsContext, from: IsoDate, to: IsoDate): { accounts: Scope[]; instruments: Scope[] } {
  const accountIds = new Set<string>();
  const instrumentIds = new Set<string>();
  const portfolioAccount = (id: string) => PORTFOLIO_ACCOUNT_TYPES.has(a.ctx.accounts.get(id)?.type ?? "bank");
  for (const date of [from, to]) {
    for (const v of a.valuedAt(date)) {
      if (!valuedInScope(v, { kind: "portfolio" })) continue;
      accountIds.add(v.position.accountId);
      if (v.position.instrumentId) instrumentIds.add(v.position.instrumentId);
    }
  }
  for (const t of a.txns) {
    if (t.tradeDate <= from) continue;
    if (t.tradeDate > to) break;
    if (!portfolioAccount(t.accountId)) continue;
    accountIds.add(t.accountId);
    if (t.instrumentId) instrumentIds.add(t.instrumentId);
  }
  return {
    accounts: [...accountIds].map((accountId) => ({ kind: "account", accountId })),
    instruments: [...instrumentIds].map((instrumentId) => ({ kind: "instrument", instrumentId })),
  };
}

export function returnsReport(a: AnalyticsContext, from: IsoDate, to: IsoDate): ReturnsReport {
  const dates = sampleDates(from, to);
  const { accounts, instruments } = activeScopes(a, from, to);
  const portfolio: Scope = { kind: "portfolio" };
  const scopes: Scope[] = [portfolio, ...accounts, ...instruments];
  const series = scopeSeries(a, scopes, dates);
  const results = scopes.map((s, i) => scopeReturns(a, s, from, to, series[i] ?? []));

  const p = results[0]!;
  // Opening value plus flows, without the closing value: the benchmark supplies its own terminal value.
  const invested: CashFlow[] = [];
  if (!p.flows.startValueInr.isZero()) invested.push({ date: from, amount: p.flows.startValueInr.neg() });
  invested.push(...flowsAsCashFlows(p.flows.flows));

  const resolved = resolveBenchmarks(a.input.instruments);
  const benchmarks: BenchmarkComparison[] = [];
  for (const [id, instrument] of Object.entries(resolved) as [BenchmarkId, Instrument][]) {
    const levels = benchmarkLevels(a.ctx, instrument, dates);
    const base = levels[0] ?? null;
    benchmarks.push({
      id,
      instrument,
      twr: benchmarkTwr(a.ctx, instrument, from, to),
      sameFlowsXirr: benchmarkXirr(a.ctx, instrument, invested, to),
      growth: levels.map((l) => (l === null || base === null || base.isZero() ? null : l.div(base))),
    });
  }

  return {
    from,
    to,
    dates,
    portfolio: p,
    accounts: results.slice(1, 1 + accounts.length),
    instruments: results.slice(1 + accounts.length),
    benchmarks,
  };
}
