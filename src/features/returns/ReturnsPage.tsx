import { useMemo, useState, type ReactNode } from "react";
import {
  BENCHMARKS,
  PERIOD_KINDS,
  periodRange,
  realisedPnl,
  returnsReport,
  type BenchmarkComparison,
  type BenchmarkId,
  type NotPriced,
  type PeriodKind,
  type ScopeReturns,
  type TwrResult,
  type XirrResult,
} from "@/core/analytics";
import type { Dec } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import { useAccounts, useDbMutation, useInstruments } from "@/app/queries";
import { BENCHMARK_IDS, resolveBenchmarks } from "@/core/analytics/benchmarks";
import { compareWith, stopComparing } from "@/core/analytics/benchmarkChoice";
import { useAutoPrices } from "@/features/market/hooks";
import { AutoPricesLine } from "@/features/market/AutoPricesLine";
import { Badge, Button, Card, EmptyState, ErrorText, loadGate, PageHeader, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtInrCompact, fmtMoney, fmtPct } from "@/ui/format";
import { ASSET_CLASS_LABELS } from "@/ui/labels";
import { ASSET_CLASS_COLORS, INK } from "@/features/dashboard/palette";
import { BenchmarkChart, type GrowthLine } from "./BenchmarkChart";
import { useAnalytics } from "./useAnalytics";

const BENCHMARK_COLORS: Record<BenchmarkId, { light: string; dark: string }> = {
  nifty50: ASSET_CLASS_COLORS.equity,
  sp500: ASSET_CLASS_COLORS.projected,
};

function pctOf(d: Dec | null | undefined): number | null {
  return d === null || d === undefined ? null : d.times(100).toNumber();
}

function xirrPct(x: XirrResult): number | null {
  return x.rate === null ? null : pctOf(x.rate);
}

/** Annualised when the return was earned over a year or more, cumulative below that (annualising a quarter is noise). */
function twrPct(t: TwrResult): { value: number | null; annualised: boolean } {
  if (t.measuredDays >= 365) return { value: pctOf(t.annualised), annualised: true };
  return { value: pctOf(t.cumulative), annualised: false };
}

export function ReturnsPage() {
  const { analytics, isLoading, error: analyticsError } = useAnalytics();
  const accounts = useAccounts();
  const instruments = useInstruments();
  const [kind, setKind] = useState<PeriodKind>("1Y");
  const asOf = today();

  const range = useMemo(() => (analytics ? periodRange(kind, asOf, analytics.earliest) : null), [analytics, kind, asOf]);
  const report = useMemo(() => (analytics && range ? returnsReport(analytics, range.from, range.to) : null), [analytics, range]);
  const realised = useMemo(() => (analytics ? realisedPnl(analytics) : null), [analytics]);

  const accountName = useMemo(() => new Map((accounts.data ?? []).map((a) => [a.id, `${a.institution} · ${a.name}`])), [accounts.data]);
  const instrumentName = useMemo(() => new Map((instruments.data ?? []).map((i) => [i.id, i.name])), [instruments.data]);

  if (analyticsError) return loadGate([{ isPending: false, error: analyticsError }], "the returns");
  if (isLoading) return <div className="text-sm text-neutral-500">Loading…</div>;
  if (!analytics || !report || !range || analytics.earliest === null) {
    return (
      <>
        <PageHeader title="Returns" />
        <EmptyState title="No ledger yet" hint="Returns need transactions in investment accounts (brokers, MF, retirement). Import a statement or add transactions first." />
      </>
    );
  }

  const p = report.portfolio;
  const twrP = twrPct(p.twr);
  // The TWR also has points on flow days between report dates; the chart shows the report dates.
  const growthOn = new Map(p.twr.growth.map((g) => [g.date, g.index.toNumber()]));
  const chartLines: GrowthLine[] = [
    { name: "Portfolio", color: { light: INK.light.primary, dark: INK.dark.primary }, values: report.dates.map((d) => growthOn.get(d) ?? null) },
    ...report.benchmarks.map((b) => ({ name: BENCHMARKS[b.id].label, color: BENCHMARK_COLORS[b.id], values: b.growth.map((g) => (g === null ? null : g.toNumber())), dashed: true })),
  ];
  const hasFlowsOrValue = p.flows.flows.length > 0 || !p.endValueInr.isZero() || !p.startValueInr.isZero();

  return (
    <>
      <PageHeader
        title="Returns"
        subtitle={`${fmtDate(range.from)} to ${fmtDate(range.to)}${range.clamped ? " (from inception)" : ""} · portfolio accounts only`}
        actions={
          <div className="flex gap-1">
            {PERIOD_KINDS.map((k) => (
              <Button key={k} size="sm" variant={kind === k ? "primary" : "secondary"} onClick={() => setKind(k)}>
                {k}
              </Button>
            ))}
          </div>
        }
      />

      {!hasFlowsOrValue ? (
        <EmptyState title="Nothing in the portfolio for this period" hint="Pick a longer period, or check that your investment accounts have transactions." />
      ) : (
        <>
          <div className="mb-4 grid grid-cols-4 gap-3">
            <Tile label="Portfolio XIRR" hint="money-weighted, annualised">
              <Pct value={xirrPct(p.xirr)} reason={p.xirr.rate === null ? p.xirr.reason : undefined} />
            </Tile>
            <Tile label={twrP.annualised ? "Portfolio TWR (annualised)" : "Portfolio TWR (cumulative)"} hint={`chain-linked at every flow day · ${p.twr.subPeriods} sub-periods${p.twr.skipped ? `, ${p.twr.skipped} not measurable` : ""}`}>
              <Pct value={twrP.value} reason={p.twr.reason ?? undefined} />
            </Tile>
            <Tile label="Gain" hint={`${fmtInrCompact(p.startValueInr)} → ${fmtInrCompact(p.endValueInr)}`}>
              <Money value={p.gainInr} signed />
            </Tile>
            <Tile label="Net contributions" hint={`${p.flows.flows.length} external flows`}>
              <Money value={p.netContributionInr} signed />
            </Tile>
          </div>

          <NotPricedNote from={p.flows.from} to={p.flows.to} start={p.flows.startNotPriced} end={p.flows.endNotPriced} />
          {(p.flows.startUnpriced > 0 || p.flows.endUnpriced > 0 || p.flows.unconverted.length > 0) && (
            <div className="mb-4 flex flex-wrap gap-1">
              {p.flows.startUnpriced > 0 && <Badge tone="amber">{p.flows.startUnpriced} unpriced at start</Badge>}
              {p.flows.endUnpriced > 0 && <Badge tone="amber">{p.flows.endUnpriced} unpriced at end</Badge>}
              {p.flows.unconverted.length > 0 && <Badge tone="red">{p.flows.unconverted.length} flows without FX</Badge>}
            </div>
          )}

          <Card className="mb-4 p-4">
            <div className="mb-2 flex items-start justify-between gap-4">
              <div className="text-xs font-medium text-neutral-600 dark:text-neutral-400">Growth of 100 vs benchmarks</div>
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
            <div className="mb-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">By account</div>
            <ScopeTable rows={report.accounts} name={(s) => (s.scope.kind === "account" ? (accountName.get(s.scope.accountId) ?? s.scope.accountId) : s.key)} />
          </Card>

          <Card className="mb-4 p-4">
            <div className="mb-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">By holding</div>
            <ScopeTable rows={report.instruments} name={(s) => (s.scope.kind === "instrument" ? (instrumentName.get(s.scope.instrumentId) ?? s.scope.instrumentId) : s.key)} />
          </Card>
        </>
      )}

      <Card className="mb-4 p-4">
        <div className="mb-2 flex items-baseline justify-between">
          <div className="text-xs font-medium text-neutral-600 dark:text-neutral-400">Realised P&amp;L by financial year</div>
          <div className="text-[11px] text-neutral-500">FIFO, tracking-grade: not a tax computation. Equity long-term after 12 months, everything else after 36.</div>
        </div>
        {realised && realised.byFy.length > 0 ? (
          <Table>
            <thead>
              <tr>
                <Th>Year</Th>
                <Th right>Sales</Th>
                <Th right>Short-term</Th>
                <Th right>Long-term</Th>
                <Th right>Total</Th>
                <Th right>Unit fees</Th>
                <Th>By asset class</Th>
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
                  <Td right>{fy.unitFees.length > 0 ? <Money value={fy.unitFeesInr.neg()} signed /> : null}</Td>
                  <Td>
                    <div className="flex flex-wrap gap-1">
                      {Object.entries(fy.byAssetClass).map(([cls, b]) => (
                        <Badge key={cls} tone={b.totalInr.lt(0) ? "red" : "neutral"}>
                          {ASSET_CLASS_LABELS[cls as keyof typeof ASSET_CLASS_LABELS] ?? cls} {fmtInrCompact(b.totalInr)}
                        </Badge>
                      ))}
                    </div>
                  </Td>
                  <Td>{fy.unconverted + fy.unitFeesUnconverted > 0 && <Badge tone="amber">{fy.unconverted + fy.unitFeesUnconverted} without FX</Badge>}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : (
          <div className="text-sm text-neutral-500">No disposals in portfolio accounts yet.</div>
        )}
        {realised && realised.warnings.length > 0 && (
          <ul className="mt-2 text-xs text-amber-700 dark:text-amber-400">
            {realised.warnings.slice(0, 5).map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

// -- pieces ---------------------------------------------------------------------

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
        <span>Compare with</span>
        {BENCHMARK_IDS.map((id) => {
          const on = resolved[id];
          const fixed = on !== undefined && on.kind !== "index";
          return (
            <Button
              key={id}
              size="sm"
              variant={on ? "primary" : "secondary"}
              disabled={busy || fixed}
              aria-pressed={on !== undefined}
              title={fixed ? `${on.name} is a holding of yours and stands for ${BENCHMARKS[id].label}` : on ? `Stop comparing with ${BENCHMARKS[id].label}` : `Compare with ${BENCHMARKS[id].label}: its prices are fetched now`}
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
      {hint && <div className="mt-0.5 truncate text-[11px] text-neutral-500">{hint}</div>}
    </Card>
  );
}

function Pct({ value, reason, digits = 2 }: { value: number | null; reason?: string; digits?: number }) {
  if (value === null) {
    return (
      <span className="text-base font-normal text-neutral-500" title={reason}>
        n/a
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
        {label}: no prices {fmtDate(b.twr.gap.from)} to {fmtDate(b.twr.gap.to)}{b.twr.gap.missing === "fx" ? " (FX)" : ""}
      </Badge>
    );
  }
  // the index has a price every day of the window, so its measured days are the window's: annualised over them when the
  // portfolio's figure is annualised, cumulative when the portfolio's is, so the two are read in the same unit
  const twrV = annualised && b.twr.days >= 365 ? pctOf(b.twr.annualised) : pctOf(b.twr.cumulative);
  const cumulative = !(annualised && b.twr.days >= 365);
  const same = b.sameFlowsXirr.kind === "ok" ? xirrPct(b.sameFlowsXirr.xirr) : null;
  return (
    <Badge tone="blue">
      {label} {fmtPct(twrV)}
      {cumulative && twrV !== null && <span className="ml-1 text-[10px] opacity-75">cum</span>}
      {same !== null && <span className="ml-1 opacity-75">· same flows {fmtPct(same)}</span>}
      {b.sameFlowsXirr.kind === "gap" && <span className="ml-1 opacity-75">· flows gap {fmtDate(b.sameFlowsXirr.gap.from)}</span>}
    </Badge>
  );
}

type SortKey = "name" | "start" | "end" | "contrib" | "gain" | "xirr" | "twr";

function ScopeTable({ rows, name }: { rows: ScopeReturns[]; name: (s: ScopeReturns) => string }) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "end", dir: -1 });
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
  if (rows.length === 0) return <div className="text-sm text-neutral-500">Nothing active in this period.</div>;
  return (
    <Table>
      <thead>
        <tr>
          <H k="name">Name</H>
          <H k="start" right>Start</H>
          <H k="end" right>End</H>
          <H k="contrib" right>Net in</H>
          <H k="gain" right>Gain</H>
          <H k="xirr" right>XIRR</H>
          <H k="twr" right>TWR</H>
          <Th />
        </tr>
      </thead>
      <tbody>
        {sorted.map((s) => {
          const t = twrPct(s.twr);
          return (
            <tr key={s.key}>
              <Td className="w-full max-w-0">
                <div className="truncate font-medium">{name(s)}</div>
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
                <span title={t.annualised ? "annualised" : "cumulative"}>
                  <Pct value={t.value} reason={s.twr.reason ?? undefined} />
                  {!t.annualised && t.value !== null && <span className="ml-1 text-[10px] text-neutral-500">cum</span>}
                </span>
              </Td>
              <Td className="whitespace-nowrap">
                {s.flows.warnings.length > 0 && <Badge tone="amber">{s.flows.warnings.length} notes</Badge>}
                {(s.flows.startUnpriced > 0 || s.flows.endUnpriced > 0) && <Badge tone="red">unpriced</Badge>}
                {(s.flows.startNotPriced.atCost > 0 || s.flows.endNotPriced.atCost > 0) && (
                  <span title="A holding had no price yet on the first or last day and is counted at what was paid for it, so this return is not reliable">
                    <Badge tone="amber">at cost</Badge>
                  </span>
                )}
                {(s.flows.startNotPriced.oldPrice > 0 || s.flows.endNotPriced.oldPrice > 0) && (
                  <span title="A holding was valued at an old price or an old exchange rate on the first or last day, so this return is not reliable">
                    <Badge tone="amber">old price or exchange rate</Badge>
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


/** Says when a period's opening or closing value is not all prices of that day, since the gain then is not all the period's own. */
function NotPricedNote({ from, to, start, end }: { from: string; to: string; start: NotPriced; end: NotPriced }) {
  const line = (day: string, which: "opening" | "closing", n: NotPriced): string | null => {
    const parts: string[] = [];
    if (n.atCost > 0) parts.push(`${fmtInrCompact(n.atCostInr)} (${n.atCost} holding${n.atCost === 1 ? "" : "s"}) counted at what was paid, with no price yet on that day`);
    if (n.oldPrice > 0) parts.push(`${fmtInrCompact(n.oldPriceInr)} (${n.oldPrice} holding${n.oldPrice === 1 ? "" : "s"}) at an old price or exchange rate`);
    return parts.length === 0 ? null : `The ${which} value on ${fmtDate(day)} includes ${parts.join(" and ")}.`;
  };
  const lines = [line(from, "opening", start), line(to, "closing", end)].filter((l): l is string => l !== null);
  if (lines.length === 0) return null;
  return (
    <div className="mb-4 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
      {lines.map((l) => (
        <div key={l}>{l}</div>
      ))}
      <div className="mt-1">Whatever those holdings gained before their first real price, or since their last price or exchange rate, is not measured on its own day, so the gain and return here are not reliable for them.</div>
    </div>
  );
}
