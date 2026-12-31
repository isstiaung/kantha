import { useMemo, type ReactNode } from "react";
import {
  BENCHMARKS,
  PERIOD_KINDS,
  cohortReport,
  periodRange,
  realisedPnl,
  returnsReport,
  type BenchmarkComparison,
  type BenchmarkId,
  type CohortReport,
  type CohortRow,
  type NotPriced,
  type PeriodKind,
  type ScopeReturns,
  type TwrResult,
  type XirrResult,
} from "@/core/analytics";
import type { Dec } from "@/core/model/decimal";
import { addDays, today } from "@/core/model/dates";
import { useAccounts, useDbMutation, useInstruments } from "@/app/queries";
import { benchmarkIds, resolveBenchmarks } from "@/core/analytics/benchmarks";
import { compareWith, stopComparing } from "@/core/analytics/benchmarkChoice";
import { useAutoPrices } from "@/features/market/hooks";
import { AutoPricesLine } from "@/features/market/AutoPricesLine";
import { Badge, Button, Card, EmptyState, ErrorText, Input, loadGate, PageHeader, Table, Td, Th, LongName } from "@/ui/primitives";
import { fmtInrCompact, fmtMoney, fmtPct } from "@/ui/format";
import { ASSET_CLASS_LABELS } from "@/ui/labels";
import { DEMO } from "@/demo/demo";
import { t, type StringKey } from "@/strings";
import { rupeesInWords } from "@/strings/format";
import { ASSET_CLASS_COLORS, BENCHMARK_COLORS, INK } from "@/features/dashboard/palette";
import { BenchmarkChart, type GrowthLine } from "./BenchmarkChart";
import { useAnalytics } from "./useAnalytics";
import { useViewState } from "@/app/viewState";
import { ToTransactions } from "@/features/accounts/ToTransactions";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";

/** The transactions behind a row of a table: its account's or its holding's; none for a row that is neither. */
const rowsOf = (accountId: string | null, instrumentId: string | null): TransactionsRowsState | null => (accountId ? { accountId } : instrumentId ? { instrumentId } : null);
const scopeRows = (s: ScopeReturns): TransactionsRowsState | null => rowsOf(s.scope.kind === "account" ? s.scope.accountId : null, s.scope.kind === "instrument" ? s.scope.instrumentId : null);

function pctOf(d: Dec | null | undefined): number | null {
  return d === null || d === undefined ? null : d.times(100).toNumber();
}

function xirrPct(x: XirrResult): number | null {
  return x.rate === null ? null : pctOf(x.rate);
}

/** Annualised when the return was earned over a year or more, cumulative below that (annualising a quarter is noise). */
function twrPct(r: TwrResult): { value: number | null; annualised: boolean } {
  if (r.measuredDays >= 365) return { value: pctOf(r.annualised), annualised: true };
  return { value: pctOf(r.cumulative), annualised: false };
}

/** What each period's button says. */
const PERIOD_KEY: Record<PeriodKind, StringKey> = {
  "1Y": "returns.period.oneYear",
  "3Y": "returns.period.threeYears",
  "5Y": "returns.period.fiveYears",
  YTD: "returns.period.thisYear",
  FY: "returns.period.thisFinancialYear",
  ALL: "returns.period.all",
};

/**
 * What the page measures: the whole portfolio over the period (its value at the start, the money in and out, its value at the
 * end), or what was bought in the period, each purchase from its day to today (analytics/cohort.ts).
 */
type View = "portfolio" | "bought";
type Kind = PeriodKind | "CUSTOM";

export function ReturnsPage() {
  const { analytics, queries } = useAnalytics();
  const accounts = useAccounts();
  const instruments = useInstruments();
  const [kind, setKind] = useViewState<Kind>("kind", "1Y");
  const [view, setView] = useViewState<View>("view", "portfolio");
  const asOf = today();
  // a custom period: its first and last day, both included
  // a last day left at today is kept as "today" (null), so that it is today again on another day
  const [customKept, setCustomKept] = useViewState<{ first: string; last: string | null }>("custom", { first: "", last: null });
  const custom = useMemo(() => ({ first: customKept.first, last: customKept.last ?? asOf }), [customKept, asOf]);
  const setCustom = (next: { first: string; last: string } | ((c: { first: string; last: string }) => { first: string; last: string })) =>
    setCustomKept((kept) => {
      const now = typeof next === "function" ? next({ first: kept.first, last: kept.last ?? asOf }) : next;
      return { first: now.first, last: now.last === asOf ? null : now.last };
    });

  // (from, to]: values at the end of `from` and of `to`, flows in between (periods.ts)
  const range = useMemo(() => {
    if (!analytics) return null;
    if (kind !== "CUSTOM") return periodRange(kind, asOf, analytics.earliest);
    if (custom.first === "" || custom.last === "" || custom.first > custom.last) return null;
    const to = custom.last > asOf ? asOf : custom.last;
    const inception = analytics.earliest ? addDays(analytics.earliest, -1) : asOf;
    const wanted = addDays(custom.first, -1);
    const from = wanted < inception ? inception : wanted > to ? to : wanted;
    return { from, to, clamped: wanted < inception };
  }, [analytics, kind, asOf, custom]);
  const report = useMemo(() => (analytics && range && view === "portfolio" ? returnsReport(analytics, range.from, range.to) : null), [analytics, range, view]);
  const cohort = useMemo(() => (analytics && range && view === "bought" ? cohortReport(analytics, addDays(range.from, 1), range.to, asOf) : null), [analytics, range, view, asOf]);
  const realised = useMemo(() => (analytics ? realisedPnl(analytics) : null), [analytics]);

  const accountName = useMemo(() => new Map((accounts.data ?? []).map((a) => [a.id, `${a.institution} · ${a.name}`])), [accounts.data]);
  const instrumentName = useMemo(() => new Map((instruments.data ?? []).map((i) => [i.id, i.name])), [instruments.data]);

  const waiting = loadGate([...queries, accounts, instruments], { failed: t("returns.loadWhat") });
  if (waiting) return waiting;
  if (!analytics || analytics.earliest === null) {
    return (
      <>
        <PageHeader title={t("returns.title")} />
        <EmptyState title={t("returns.empty.title")} hint={t("returns.empty.hint")} />
      </>
    );
  }

  const header = (
    <PageHeader
      title={t("returns.title")}
      subtitle={
        range === null
          ? t("returns.subtitle.choose")
          : view === "portfolio"
            ? range.clamped
              ? t("returns.subtitle.portfolioFromFirst", { from: range.from, to: range.to })
              : t("returns.subtitle.portfolio", { from: range.from, to: range.to })
            : range.clamped
              ? t("returns.subtitle.boughtFromFirst", { from: addDays(range.from, 1), to: range.to, today: asOf })
              : t("returns.subtitle.bought", { from: addDays(range.from, 1), to: range.to, today: asOf })
      }
      actions={
        <div className="flex flex-col items-end gap-1">
          <div className="flex gap-1">
            <Button size="sm" variant={view === "portfolio" ? "primary" : "secondary"} aria-pressed={view === "portfolio"} title={t("returns.view.portfolioHint")} onClick={() => setView("portfolio")}>
              {t("returns.view.portfolio")}
            </Button>
            <Button size="sm" variant={view === "bought" ? "primary" : "secondary"} aria-pressed={view === "bought"} title={t("returns.view.boughtHint")} onClick={() => setView("bought")}>
              {t("returns.view.bought")}
            </Button>
          </div>
          <div className="flex gap-1">
            {PERIOD_KINDS.map((k) => (
              <Button key={k} size="sm" variant={kind === k ? "primary" : "secondary"} onClick={() => setKind(k)}>
                {t(PERIOD_KEY[k])}
              </Button>
            ))}
            <Button
              size="sm"
              variant={kind === "CUSTOM" ? "primary" : "secondary"}
              onClick={() => {
                // start from the period on screen
                if (kind !== "CUSTOM" && range) setCustom({ first: addDays(range.from, 1), last: range.to });
                setKind("CUSTOM");
              }}
            >
              {t("returns.period.custom")}
            </Button>
          </div>
          {kind === "CUSTOM" && (
            <div className="flex items-center gap-1 text-[11px] text-neutral-500">
              <Input aria-label={t("returns.period.firstDay")} type="date" value={custom.first} max={asOf} onChange={(e) => setCustom((c) => ({ ...c, first: e.target.value }))} className="w-36" />
              <span>{t("returns.period.to")}</span>
              <Input aria-label={t("returns.period.lastDay")} type="date" value={custom.last} max={asOf} onChange={(e) => setCustom((c) => ({ ...c, last: e.target.value }))} className="w-36" />
            </div>
          )}
        </div>
      }
    />
  );

  const realisedCard = <RealisedCard realised={realised} />;

  if (range === null) {
    return (
      <>
        {header}
        <EmptyState title={t("returns.period.chooseTitle")} hint={t("returns.period.chooseHint")} />
        {realisedCard}
      </>
    );
  }

  if (view === "bought") {
    return (
      <>
        {header}
        {cohort && <CohortView r={cohort} accountName={(id) => accountName.get(id) ?? id} instrumentName={(id) => instrumentName.get(id) ?? id} />}
        {realisedCard}
      </>
    );
  }

  if (!report) return null;
  const p = report.portfolio;
  const twrP = twrPct(p.twr);
  // The TWR also has points on flow days between report dates; the chart shows the report dates.
  const growthOn = new Map(p.twr.growth.map((g) => [g.date, g.index.toNumber()]));
  const chartLines: GrowthLine[] = [
    { name: t("terms.portfolio"), color: { light: INK.light.primary, dark: INK.dark.primary }, values: report.dates.map((d) => growthOn.get(d) ?? null) },
    ...report.benchmarks.map((b) => ({ name: BENCHMARKS[b.id].label, color: BENCHMARK_COLORS[b.id] ?? ASSET_CLASS_COLORS.projected, values: b.growth.map((g) => (g === null ? null : g.toNumber())), dashed: true })),
  ];
  const hasFlowsOrValue = p.flows.flows.length > 0 || !p.endValueInr.isZero() || !p.startValueInr.isZero();

  return (
    <>
      {header}

      {!hasFlowsOrValue ? (
        <EmptyState title={t("returns.portfolio.nothingTitle")} hint={t("returns.portfolio.nothingHint")} />
      ) : (
        <>
          <div className="mb-4 grid grid-cols-4 gap-3">
            <Tile label={t("returns.portfolio.xirr")} hint={t("returns.portfolio.xirrHint")}>
              <Pct value={xirrPct(p.xirr)} reason={p.xirr.rate === null ? p.xirr.reason : undefined} />
            </Tile>
            <Tile
              label={twrP.annualised ? t("returns.portfolio.twrAnnualised") : t("returns.portfolio.twrCumulative")}
              hint={[t("returns.portfolio.twrStretches", { count: p.twr.subPeriods }), ...(p.twr.skipped ? [t("returns.portfolio.twrSkipped", { count: p.twr.skipped })] : [])].join(" · ")}
            >
              <Pct value={twrP.value} reason={p.twr.reason ?? undefined} />
            </Tile>
            <Tile label={t("terms.gain")} hint={t("returns.portfolio.valueRange", { start: fmtInrCompact(p.startValueInr), end: fmtInrCompact(p.endValueInr) })}>
              <Money value={p.gainInr} signed />
            </Tile>
            <Tile label={t("terms.netInvested")} hint={t("returns.portfolio.transactions", { count: p.flows.flows.length })}>
              <Money value={p.netContributionInr} signed />
            </Tile>
          </div>

          <NotPricedNote from={p.flows.from} to={p.flows.to} start={p.flows.startNotPriced} end={p.flows.endNotPriced} />
          {(p.flows.startUnpriced > 0 || p.flows.endUnpriced > 0 || p.flows.unconverted.length > 0) && (
            <div className="mb-4 flex flex-wrap gap-1">
              {p.flows.startUnpriced > 0 && <Badge tone="amber">{t("returns.portfolio.noPriceAtStart", { count: p.flows.startUnpriced })}</Badge>}
              {p.flows.endUnpriced > 0 && <Badge tone="amber">{t("returns.portfolio.noPriceAtEnd", { count: p.flows.endUnpriced })}</Badge>}
              {p.flows.unconverted.length > 0 && <Badge tone="red">{t("returns.badges.noRate", { count: p.flows.unconverted.length })}</Badge>}
            </div>
          )}

          <Card className="mb-4 p-4">
            <div className="mb-2 flex items-start justify-between gap-4">
              <div className="text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("returns.portfolio.growthTitle")}</div>
              <div className="flex flex-col items-end gap-1">
                <CompareWith />
                <div className="flex flex-wrap justify-end gap-1">
                  {report.benchmarks.map((b) => (
                    <BenchmarkBadge key={b.id} b={b} annualised={twrP.annualised} />
                  ))}
                </div>
              </div>
            </div>
            <BenchmarkChart dates={report.dates} lines={chartLines} />
          </Card>

          <Card className="mb-4 p-4">
            <div className="mb-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("returns.portfolio.byAccount")}</div>
            <ScopeTable id="accounts" rows={report.accounts} transactions={scopeRows} name={(s) => (s.scope.kind === "account" ? (accountName.get(s.scope.accountId) ?? s.scope.accountId) : s.key)} />
          </Card>

          <Card className="mb-4 p-4">
            <div className="mb-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("returns.portfolio.byHolding")}</div>
            <ScopeTable id="holdings" rows={report.instruments} transactions={scopeRows} name={(s) => (s.scope.kind === "instrument" ? (instrumentName.get(s.scope.instrumentId) ?? s.scope.instrumentId) : s.key)} />
          </Card>
        </>
      )}

      {realisedCard}
    </>
  );
}

// -- pieces ---------------------------------------------------------------------

function RealisedCard({ realised }: { realised: ReturnType<typeof realisedPnl> | null }) {
  const anyNps = realised !== null && realised.nps.length > 0;
  const anyUnitFees = realised !== null && realised.unitFees.length > 0;
  return (
    <Card className="mb-4 p-4">
      <div className="mb-2 flex items-baseline justify-between">
        <div className="text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("returns.realised.title")}</div>
        <div className="text-[11px] text-neutral-500">
          {t("returns.realised.note")}
          {anyNps && <> {t("returns.realised.npsNote")}</>}
        </div>
      </div>
      {realised && realised.byFy.length > 0 ? (
        <Table>
          <thead>
            <tr>
              <Th>{t("returns.realised.year")}</Th>
              <Th right>{t("returns.realised.sales")}</Th>
              <Th right>{t("returns.realised.shortTerm")}</Th>
              <Th right>{t("returns.realised.longTerm")}</Th>
              <Th right>{t("terms.total")}</Th>
              {anyUnitFees && <Th right>{t("returns.realised.unitFees")}</Th>}
              {anyNps && <Th right>{t("returns.realised.nps")}</Th>}
              <Th>{t("returns.realised.byAssetClass")}</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {[...realised.byFy].reverse().map((fy) => (
              <tr key={fy.fy}>
                <Td className="font-medium">{fy.label}</Td>
                <Td right>{fy.sales.length}</Td>
                <Td right>
                  <Money value={fy.shortTermInr} signed />
                </Td>
                <Td right>
                  <Money value={fy.longTermInr} signed />
                </Td>
                <Td right className="font-medium">
                  <Money value={fy.totalInr} signed />
                </Td>
                {/* units paid as fees in kind: their cost, a loss kept apart from the sales */}
                {anyUnitFees && <Td right>{fy.unitFees.length > 0 ? <Money value={fy.unitFeesInr.neg()} signed /> : null}</Td>}
                {anyNps && <Td right>{fy.nps.length > 0 ? <Money value={fy.npsInr} signed /> : null}</Td>}
                <Td>
                  <div className="flex flex-wrap gap-1">
                    {Object.entries(fy.byAssetClass).map(([cls, b]) => (
                      <Badge key={cls} tone={b.totalInr.lt(0) ? "red" : "neutral"}>
                        {ASSET_CLASS_LABELS[cls as keyof typeof ASSET_CLASS_LABELS] ?? cls} {fmtInrCompact(b.totalInr)}
                      </Badge>
                    ))}
                  </div>
                </Td>
                <Td>{fy.unconverted + fy.unitFeesUnconverted + fy.npsUnconverted > 0 && <Badge tone="amber">{t("returns.realised.noRate", { count: fy.unconverted + fy.unitFeesUnconverted + fy.npsUnconverted })}</Badge>}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      ) : (
        <div className="text-sm text-neutral-500">{t("returns.realised.empty")}</div>
      )}
      {realised && realised.warnings.length > 0 && (
        <ul className="mt-2 text-xs text-amber-700 dark:text-amber-400">
          {realised.warnings.slice(0, 5).map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/**
 * "Compare with": each index on or off. Turning one on makes its index when there is none (a recorded decision) and fetches
 * its prices; turning it off deletes the index it made. A holding that stands for a benchmark (an index fund, say) stays on.
 */
function CompareWith() {
  const instruments = useInstruments();
  const autoPrices = useAutoPrices();
  const add = useDbMutation((db, id: BenchmarkId) => compareWith(db, id));
  const remove = useDbMutation((db, id: BenchmarkId) => stopComparing(db, id));
  const resolved = resolveBenchmarks(instruments.data ?? []);
  const busy = add.isPending || remove.isPending;
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap items-center justify-end gap-1 text-[11px] text-neutral-500">
        <span>{t("returns.compare.label")}</span>
        {/* the demo has prices for the Nifty alone, so it offers nothing else */}
        {(DEMO ? benchmarkIds().filter((id) => resolved[id]) : benchmarkIds()).map((id) => {
          const on = resolved[id];
          const fixed = on !== undefined && on.kind !== "index";
          return (
            <Button
              key={id}
              size="sm"
              variant={on ? "primary" : "secondary"}
              disabled={DEMO || busy || fixed}
              aria-pressed={on !== undefined}
              title={
                DEMO ? t("demo.prices") : fixed
                  ? t("returns.compare.isYourHolding", { name: on.name, benchmark: BENCHMARKS[id].label })
                  : on
                    ? t("returns.compare.stop", { benchmark: BENCHMARKS[id].label })
                    : t("returns.compare.start", { benchmark: BENCHMARKS[id].label })
              }
              onClick={() => (on ? remove.mutate(id) : add.mutate(id, { onSuccess: (made) => autoPrices.fetchNew([made.id]) }))}
            >
              {BENCHMARKS[id].label}
            </Button>
          );
        })}
      </div>
      <AutoPricesLine status={autoPrices.status} />
      <ErrorText error={add.error ?? remove.error} />
    </div>
  );
}

function Tile({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-neutral-500">{label}</div>
      <div className="num mt-1 text-2xl font-semibold">{children}</div>
      {hint && <div className="mt-0.5 text-[11px] text-neutral-500">{hint}</div>}
    </Card>
  );
}

function Pct({ value, reason, digits = 2 }: { value: number | null; reason?: string; digits?: number }) {
  if (value === null) {
    return (
      <span className="text-base font-normal text-neutral-500" title={reason}>
        {t("returns.notAvailable")}
      </span>
    );
  }
  const tone = value > 0 ? "text-emerald-700 dark:text-emerald-400" : value < 0 ? "text-red-700 dark:text-red-400" : "";
  return <span className={tone}>{value > 0 ? "+" : ""}{fmtPct(value, digits)}</span>;
}

function Money({ value, signed = false }: { value: Dec | null; signed?: boolean }) {
  if (value === null) return <span className="text-neutral-500">—</span>;
  const tone = signed ? (value.gt(0) ? "text-emerald-700 dark:text-emerald-400" : value.lt(0) ? "text-red-700 dark:text-red-400" : "") : "";
  return (
    <span className={tone} title={fmtMoney(value, "INR")}>
      {signed && value.gt(0) ? "+" : ""}
      {fmtInrCompact(value)}
    </span>
  );
}

/** `annualised`: whether the portfolio's TWR beside it is shown annualised (a year or more measured): the index is shown alike. */
function BenchmarkBadge({ b, annualised }: { b: BenchmarkComparison; annualised: boolean }) {
  const label = BENCHMARKS[b.id].label;
  if (b.twr.kind === "gap") {
    return (
      <Badge tone="amber">
        {b.twr.gap.missing === "fx"
          ? t("returns.benchmark.noRates", { benchmark: label, from: b.twr.gap.from, to: b.twr.gap.to })
          : t("returns.benchmark.noPrices", { benchmark: label, from: b.twr.gap.from, to: b.twr.gap.to })}
      </Badge>
    );
  }
  // the index has a price every day of the period, so its measured days are the period's: annualised over them when the
  // portfolio's figure is annualised, cumulative when the portfolio's is, so the two are read in the same unit
  const twrV = annualised && b.twr.days >= 365 ? pctOf(b.twr.annualised) : pctOf(b.twr.cumulative);
  const cumulative = !(annualised && b.twr.days >= 365);
  const same = b.sameFlowsXirr.kind === "ok" ? xirrPct(b.sameFlowsXirr.xirr) : null;
  return (
    <Badge tone="blue">
      {t("returns.benchmark.return", { benchmark: label, rate: fmtPct(twrV) })}
      {cumulative && twrV !== null && <span className="ml-1 text-[10px] opacity-75">{t("returns.cumulativeMark")}</span>}
      {same !== null && <span className="ml-1 opacity-75">{t("returns.benchmark.sameMoney", { rate: fmtPct(same) })}</span>}
      {b.sameFlowsXirr.kind === "gap" && <span className="ml-1 opacity-75">{t("returns.benchmark.sameMoneyNoPrice", { date: b.sameFlowsXirr.gap.from })}</span>}
    </Badge>
  );
}

type SortKey = "name" | "start" | "end" | "contrib" | "gain" | "xirr" | "twr";

function ScopeTable({ id, rows, name, transactions }: { id: string; rows: ScopeReturns[]; name: (s: ScopeReturns) => string; transactions: (s: ScopeReturns) => TransactionsRowsState | null }) {
  const [sort, setSort] = useViewState<{ key: SortKey; dir: 1 | -1 }>(`sort ${id}`, { key: "end", dir: -1 });
  const num = (s: ScopeReturns, k: SortKey): number => {
    switch (k) {
      case "start":
        return s.startValueInr.toNumber();
      case "end":
        return s.endValueInr.toNumber();
      case "contrib":
        return s.netContributionInr.toNumber();
      case "gain":
        return s.gainInr.toNumber();
      case "xirr":
        return s.xirr.rate?.toNumber() ?? -Infinity;
      case "twr":
        return twrPct(s.twr).value ?? -Infinity;
      default:
        return 0;
    }
  };
  const sorted = [...rows].sort((a, b) => {
    if (sort.key === "name") return name(a).localeCompare(name(b)) * sort.dir;
    return (num(a, sort.key) - num(b, sort.key)) * sort.dir;
  });
  const toggle = (key: SortKey) => setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === "name" ? 1 : -1 }));
  const H = ({ k, children, right = false }: { k: SortKey; children: ReactNode; right?: boolean }) => (
    <Th right={right} className="cursor-pointer select-none hover:text-neutral-900 dark:hover:text-neutral-100">
      <button type="button" className="inline-flex items-center gap-1" onClick={() => toggle(k)}>
        {children}
        {sort.key === k && <span className="text-[10px]">{sort.dir === 1 ? "▲" : "▼"}</span>}
      </button>
    </Th>
  );
  if (rows.length === 0) return <div className="text-sm text-neutral-500">{t("returns.table.nothingInPeriod")}</div>;
  return (
    <Table>
      <thead>
        <tr>
          <H k="name">{t("returns.table.name")}</H>
          <H k="start" right>{t("returns.table.valueAtStart")}</H>
          <H k="end" right>{t("returns.table.valueAtEnd")}</H>
          <H k="contrib" right>{t("terms.netInvested")}</H>
          <H k="gain" right>{t("terms.gain")}</H>
          <H k="xirr" right>{t("returns.table.xirr")}</H>
          <H k="twr" right>{t("returns.table.twr")}</H>
          <Th />
        </tr>
      </thead>
      <tbody>
        {sorted.map((s) => {
          const shown = twrPct(s.twr);
          const behind = transactions(s);
          return (
            <tr key={s.key}>
              <Td className="w-full">
                {behind ? <ToTransactions rows={behind} name={name(s)} long className="max-w-none font-medium" /> : <LongName text={name(s)} className="max-w-none font-medium" />}
              </Td>
              <Td right className="whitespace-nowrap">{fmtMoney(s.startValueInr, "INR", 0)}</Td>
              <Td right className="whitespace-nowrap">{fmtMoney(s.endValueInr, "INR", 0)}</Td>
              <Td right className="whitespace-nowrap">
                <Money value={s.netContributionInr} signed />
              </Td>
              <Td right className="whitespace-nowrap">
                <Money value={s.gainInr} signed />
              </Td>
              <Td right className="whitespace-nowrap">
                <Pct value={xirrPct(s.xirr)} reason={s.xirr.rate === null ? s.xirr.reason : undefined} />
              </Td>
              <Td right className="whitespace-nowrap">
                <span title={shown.annualised ? t("returns.annualised") : t("returns.cumulative")}>
                  <Pct value={shown.value} reason={s.twr.reason ?? undefined} />
                  {!shown.annualised && shown.value !== null && <span className="ml-1 text-[10px] text-neutral-500">{t("returns.cumulativeMark")}</span>}
                </span>
              </Td>
              <Td className="whitespace-nowrap">
                {s.flows.warnings.length > 0 && <Badge tone="amber">{t("returns.badges.notes", { count: s.flows.warnings.length })}</Badge>}
                {(s.flows.startUnpriced > 0 || s.flows.endUnpriced > 0) && <Badge tone="red">{t("returns.badges.noPrice")}</Badge>}
                {(s.flows.startNotPriced.atCost > 0 || s.flows.endNotPriced.atCost > 0) && (
                  <span title={t("returns.badges.atCostInPeriodHint")}>
                    <Badge tone="amber">{t("returns.badges.atCost")}</Badge>
                  </span>
                )}
                {(s.flows.startNotPriced.oldPrice > 0 || s.flows.endNotPriced.oldPrice > 0) && (
                  <span title={t("returns.badges.oldPriceInPeriodHint")}>
                    <Badge tone="amber">{t("returns.badges.oldPrice")}</Badge>
                  </span>
                )}
              </Td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}


/** Says when a period's value at the start or at the end is not all prices of that day, since the gain then is not all the period's own. */
function NotPricedNote({ from, to, start, end }: { from: string; to: string; start: NotPriced; end: NotPriced }) {
  const lines: string[] = [];
  if (start.atCost > 0) lines.push(t("returns.notPriced.startAtCost", { count: start.atCost, date: from, amount: rupeesInWords(start.atCostInr) }));
  if (start.oldPrice > 0) lines.push(t("returns.notPriced.startOldPrice", { count: start.oldPrice, date: from, amount: rupeesInWords(start.oldPriceInr) }));
  if (end.atCost > 0) lines.push(t("returns.notPriced.endAtCost", { count: end.atCost, date: to, amount: rupeesInWords(end.atCostInr) }));
  if (end.oldPrice > 0) lines.push(t("returns.notPriced.endOldPrice", { count: end.oldPrice, date: to, amount: rupeesInWords(end.oldPriceInr) }));
  if (lines.length === 0) return null;
  return (
    <div className="mb-4 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
      {lines.map((l) => (
        <div key={l}>{l}</div>
      ))}
      <div className="mt-1">{t("returns.notPriced.notReliable")}</div>
    </div>
  );
}

/** Gain as a share of what was put in, in percent: not annualised. */
function gainPct(r: CohortRow): number | null {
  return r.investedInr.gt(0) ? r.gainInr.div(r.investedInr).times(100).toNumber() : null;
}

/** "Bought in the period": what the purchases of the period cost, what they paid back and are worth today, and their XIRR. */
function CohortView({ r, accountName, instrumentName }: { r: CohortReport; accountName: (id: string) => string; instrumentName: (id: string) => string }) {
  const c = r.total;
  if (c.purchases === 0 && c.valueInr.isZero() && c.flows.length === 0) {
    return <EmptyState title={t("returns.bought.nothingTitle")} hint={t("returns.bought.nothingHint")} />;
  }
  const none: NotPriced = { atCost: 0, atCostInr: c.valueInr.times(0), oldPrice: 0, oldPriceInr: c.valueInr.times(0) };
  return (
    <>
      <div className="mb-4 grid grid-cols-4 gap-3">
        <Tile label={t("returns.bought.xirr")} hint={t("returns.bought.xirrHint")}>
          <Pct value={xirrPct(c.xirr)} reason={c.xirr.rate === null ? c.xirr.reason : undefined} />
        </Tile>
        <Tile label={t("terms.putIn")} hint={t("returns.bought.purchases", { count: c.purchases })}>
          <Money value={c.investedInr} />
        </Tile>
        <Tile label={t("returns.bought.valueAndReceived")} hint={t("returns.bought.valueAndReceivedHint", { held: fmtInrCompact(c.valueInr), received: fmtInrCompact(c.receivedInr) })}>
          <Money value={c.valueInr.plus(c.receivedInr)} />
        </Tile>
        <Tile label={t("terms.gain")} hint={gainPct(c) === null ? undefined : t("returns.bought.gainHint", { share: fmtPct(gainPct(c), 2) })}>
          <Money value={c.gainInr} signed />
        </Tile>
      </div>
      <div className="mb-4 text-[11px] text-neutral-500">
        {t("returns.bought.explain")}
      </div>

      <NotPricedNote from={r.asOf} to={r.asOf} start={none} end={r.notPriced} />
      {(r.unpriced > 0 || r.unconverted > 0 || r.notSeparable > 0) && (
        <div className="mb-4 flex flex-wrap gap-1">
          {r.unpriced > 0 && <Badge tone="amber">{t("returns.bought.noPriceToday", { count: r.unpriced })}</Badge>}
          {r.unconverted > 0 && <Badge tone="red">{t("returns.badges.noRate", { count: r.unconverted })}</Badge>}
          {r.notSeparable > 0 && (
            <span title={t("returns.bought.wholeAccountHint")}>
              <Badge tone="amber">{t("returns.bought.wholeAccount", { count: r.notSeparable })}</Badge>
            </span>
          )}
        </div>
      )}

      <Card className="mb-4 p-4">
        <div className="mb-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("returns.bought.byAccount")}</div>
        <CohortTable id="cohort accounts" rows={r.accounts} transactions={(x) => rowsOf(x.accountId, null)} name={(x) => accountName(x.accountId ?? "")} />
      </Card>
      <Card className="mb-4 p-4">
        <div className="mb-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("returns.bought.byHolding")}</div>
        <CohortTable id="cohort holdings" rows={r.instruments} transactions={(x) => rowsOf(null, x.instrumentId)} name={(x) => instrumentName(x.instrumentId ?? "")} />
      </Card>
    </>
  );
}

type CohortSortKey = "name" | "invested" | "received" | "value" | "gain" | "gainPct" | "xirr";

function CohortTable({ id, rows, name, transactions }: { id: string; rows: CohortRow[]; name: (r: CohortRow) => string; transactions: (r: CohortRow) => TransactionsRowsState | null }) {
  const [sort, setSort] = useViewState<{ key: CohortSortKey; dir: 1 | -1 }>(`sort ${id}`, { key: "invested", dir: -1 });
  const num = (r: CohortRow, k: CohortSortKey): number => {
    switch (k) {
      case "invested":
        return r.investedInr.toNumber();
      case "received":
        return r.receivedInr.toNumber();
      case "value":
        return r.valueInr.toNumber();
      case "gain":
        return r.gainInr.toNumber();
      case "gainPct":
        return gainPct(r) ?? -Infinity;
      case "xirr":
        return r.xirr.rate?.toNumber() ?? -Infinity;
      default:
        return 0;
    }
  };
  const sorted = [...rows].sort((a, b) => (sort.key === "name" ? name(a).localeCompare(name(b)) * sort.dir : (num(a, sort.key) - num(b, sort.key)) * sort.dir));
  const toggle = (key: CohortSortKey) => setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === "name" ? 1 : -1 }));
  const H = ({ k, children, right = false }: { k: CohortSortKey; children: ReactNode; right?: boolean }) => (
    <Th right={right} className="cursor-pointer select-none hover:text-neutral-900 dark:hover:text-neutral-100">
      <button type="button" className="inline-flex items-center gap-1" onClick={() => toggle(k)}>
        {children}
        {sort.key === k && <span className="text-[10px]">{sort.dir === 1 ? "▲" : "▼"}</span>}
      </button>
    </Th>
  );
  if (rows.length === 0) return <div className="text-sm text-neutral-500">{t("returns.table.nothingBought")}</div>;
  return (
    <Table>
      <thead>
        <tr>
          <H k="name">{t("returns.table.name")}</H>
          <H k="invested" right>{t("terms.putIn")}</H>
          <H k="received" right>{t("returns.table.received")}</H>
          <H k="value" right>{t("terms.valueToday")}</H>
          <H k="gain" right>{t("terms.gain")}</H>
          <H k="gainPct" right>{t("returns.table.gainPct")}</H>
          <H k="xirr" right>{t("returns.table.xirr")}</H>
          <Th />
        </tr>
      </thead>
      <tbody>
        {sorted.map((r) => (
          <tr key={r.key}>
            <Td className="w-full">
              {transactions(r) ? <ToTransactions rows={transactions(r)!} name={name(r)} long className="max-w-none font-medium" /> : <LongName text={name(r)} className="max-w-none font-medium" />}
            </Td>
            <Td right className="whitespace-nowrap">{fmtMoney(r.investedInr, "INR", 0)}</Td>
            <Td right className="whitespace-nowrap">{fmtMoney(r.receivedInr, "INR", 0)}</Td>
            <Td right className="whitespace-nowrap">{fmtMoney(r.valueInr, "INR", 0)}</Td>
            <Td right className="whitespace-nowrap">
              <Money value={r.gainInr} signed />
            </Td>
            <Td right className="whitespace-nowrap">
              <Pct value={gainPct(r)} />
            </Td>
            <Td right className="whitespace-nowrap">
              <Pct value={xirrPct(r.xirr)} reason={r.xirr.rate === null ? r.xirr.reason : undefined} />
            </Td>
            <Td className="whitespace-nowrap">
              {r.unpriced > 0 && <Badge tone="red">{t("returns.badges.noPrice")}</Badge>}
              {r.atCost > 0 && (
                <span title={t("returns.badges.atCostTodayHint")}>
                  <Badge tone="amber">{t("returns.badges.atCost")}</Badge>
                </span>
              )}
              {r.oldPrice > 0 && (
                <span title={t("returns.badges.oldPriceTodayHint")}>
                  <Badge tone="amber">{t("returns.badges.oldPrice")}</Badge>
                </span>
              )}
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
