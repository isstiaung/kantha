import { useMemo, useState, type ReactNode } from "react";
import { netWorthAt, netWorthSeries, earliestDate, type NetWorthPoint } from "@/core/engine/networth";
import type { ValuedPosition } from "@/core/engine/valuation";
import { D, type Dec } from "@/core/model/decimal";
import { addDays, eachDay, eachMonthEnd, today, type IsoDate } from "@/core/model/dates";
import { useAccounts, useAppSettings, useEngineInput, useInstruments } from "@/app/queries";
import { Badge, Button, Card, EmptyState, loadGate, PageHeader, SortTh, Table, Td, Th, sortRows, type SortState } from "@/ui/primitives";
import { fmtDate, fmtInrCompact, fmtMoney, fmtPct, fmtQty, titleCase } from "@/ui/format";
import { OUTSIDE_PART_LABELS, outsidePortfolio } from "@/core/analytics/networthSplit";
import { NetWorthChart } from "./NetWorthChart";
import { SettleTile } from "./SettleTile";
import { ASSET_CLASS_COLORS } from "./palette";

type Range = "1Y" | "3Y" | "5Y" | "ALL";
type Dim = "byAssetClass" | "bySubClass" | "byAccount" | "byCurrency" | "byGeography" | "byLiquidity";

const DIMS: { key: Dim; label: string }[] = [
  { key: "byAssetClass", label: "Asset class" },
  { key: "bySubClass", label: "Sub-class" },
  { key: "byAccount", label: "Account" },
  { key: "byCurrency", label: "Currency" },
  { key: "byGeography", label: "Geography" },
  { key: "byLiquidity", label: "Liquidity" },
];

export function DashboardPage() {
  const input = useEngineInput();
  const settings = useAppSettings();
  const accounts = useAccounts();
  const instruments = useInstruments();
  const [range, setRange] = useState<Range>("ALL");
  const [dim, setDim] = useState<Dim>("byAssetClass");

  const asOf = today();
  const engineInput = useMemo(
    () => (input.data ? { ...input.data, staleDays: settings.data?.staleDays } : null),
    [input.data, settings.data?.staleDays],
  );

  const series = useMemo<NetWorthPoint[]>(() => {
    if (!engineInput) return [];
    const first = earliestDate(engineInput.transactions);
    if (!first) return [];
    const back: Record<Range, number | null> = { "1Y": 365, "3Y": 365 * 3, "5Y": 365 * 5, ALL: null };
    const days = back[range];
    const from: IsoDate = days === null ? first : addDays(asOf, -days) > first ? addDays(asOf, -days) : first;
    const span = (new Date(asOf).getTime() - new Date(from).getTime()) / 86_400_000;
    const dates = span <= 365 * 3 ? eachDay(from, asOf) : eachMonthEnd(from, asOf);
    return netWorthSeries(engineInput, dates);
  }, [engineInput, range, asOf]);

  const now = useMemo(() => (engineInput ? netWorthAt(engineInput, asOf) : null), [engineInput, asOf]);

  const accountName = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of accounts.data ?? []) m.set(a.id, `${a.institution} · ${a.name}`);
    return m;
  }, [accounts.data]);
  const instrumentById = useMemo(() => new Map((instruments.data ?? []).map((i) => [i.id, i])), [instruments.data]);

  const gate = loadGate([input, settings], "the dashboard");
  if (gate) return gate;
  if (!now || series.length === 0) {
    return (
      <>
        <PageHeader title="Dashboard" />
        <EmptyState title="No data yet" hint="Add accounts and import a statement (or enter transactions by hand) and the net-worth history appears here." />
      </>
    );
  }

  const point = now.point;
  const breakdown = Object.entries(point[dim])
    .map(([k, v]) => ({ key: k, value: v }))
    .sort((a, b) => b.value.abs().comparedTo(a.value.abs()));
  const positiveTotal = breakdown.reduce((acc, r) => (r.value.gt(0) ? acc.plus(r.value) : acc), D(0));

  return (
    <>
      <PageHeader
        title="Dashboard"
        subtitle={`As of ${fmtDate(asOf)} · ${series.length} points`}
        actions={
          <div className="flex gap-1">
            {(["1Y", "3Y", "5Y", "ALL"] as Range[]).map((r) => (
              <Button key={r} size="sm" variant={range === r ? "primary" : "secondary"} onClick={() => setRange(r)}>
                {r}
              </Button>
            ))}
          </div>
        }
      />

      <div className="mb-4 grid grid-cols-4 gap-3">
        <Tile label="Net worth" value={point.totalInr}>
          <OutsideLine valued={now.valued} />
        </Tile>
        <Tile label="Portfolio (investments)" value={point.portfolioInr} />
        <Tile label="Liabilities" value={point.liabilitiesInr} tone={point.liabilitiesInr.isZero() ? undefined : "red"} />
        <Card className="p-4">
          <div className="text-xs text-neutral-500">Data health</div>
          <div className="mt-1 flex flex-wrap gap-1">
            {point.unpricedCount > 0 ? <Badge tone="amber">{point.unpricedCount} unpriced</Badge> : <Badge tone="green">all priced</Badge>}
            {now.valued.some((v) => v.stale) && <Badge tone="amber">{now.valued.filter((v) => v.stale).length} stale</Badge>}
            {now.warnings.length > 0 && <Badge tone="red">{now.warnings.length} ledger warnings</Badge>}
          </div>
          <SettleTile />
        </Card>
      </div>

      <Card className="mb-4 p-4">
        <NetWorthChart points={series} />
      </Card>

      <div className="mb-4 grid grid-cols-2 gap-4">
        <Card className="p-4">
          <div className="mb-2 flex flex-wrap gap-1">
            {DIMS.map((d) => (
              <Button key={d.key} size="sm" variant={dim === d.key ? "primary" : "ghost"} onClick={() => setDim(d.key)}>
                {d.label}
              </Button>
            ))}
          </div>
          <table className="w-full text-sm">
            <tbody>
              {breakdown.map((r) => {
                const label = dim === "byAccount" ? (accountName.get(r.key) ?? r.key) : dim === "byAssetClass" ? (ASSET_CLASS_COLORS[r.key as keyof typeof ASSET_CLASS_COLORS]?.label ?? titleCase(r.key)) : titleCase(r.key);
                const pct = r.value.gt(0) && positiveTotal.gt(0) ? r.value.div(positiveTotal).times(100).toNumber() : null;
                return (
                  <tr key={r.key} className="border-b border-neutral-100 last:border-0 dark:border-neutral-800/60">
                    <td className="py-1.5 pr-2">
                      {dim === "byAssetClass" && ASSET_CLASS_COLORS[r.key as keyof typeof ASSET_CLASS_COLORS] && (
                        <span className="mr-2 inline-block h-2.5 w-2.5 rounded-sm align-middle" style={{ background: ASSET_CLASS_COLORS[r.key as keyof typeof ASSET_CLASS_COLORS].light }} />
                      )}
                      {label}
                    </td>
                    <td className="num py-1.5 text-right">{fmtMoney(r.value, "INR", 0)}</td>
                    <td className="num w-14 py-1.5 text-right text-neutral-500">{fmtPct(pct)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>

        <Card className="p-4">
          <div className="mb-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">Needs attention</div>
          <Attention valued={now.valued} warnings={now.warnings} accountName={accountName} instrumentName={(id) => instrumentById.get(id)?.name ?? id} />
        </Card>
      </div>

      <Card className="mb-4 p-4">
        <div className="mb-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">Holdings</div>
        <HoldingsTable valued={now.valued} accountName={accountName} instrumentName={(id) => instrumentById.get(id)?.name ?? id} />
      </Card>
    </>
  );
}

function Attention({
  valued,
  warnings,
  accountName,
  instrumentName,
}: {
  valued: ValuedPosition[];
  warnings: string[];
  accountName: Map<string, string>;
  instrumentName: (id: string) => string;
}) {
  const [showAll, setShowAll] = useState(false);
  const items: { label: string; detail: string; tone: "red" | "amber"; badge: string }[] = [];
  for (const v of valued) {
    const name = v.position.instrumentId ? instrumentName(v.position.instrumentId) : `Cash ${v.position.currency}`;
    const where = accountName.get(v.position.accountId) ?? v.position.accountId;
    if (v.atCost) items.push({ label: name, detail: `${where} — no price yet; counted at cost`, tone: "amber", badge: "at cost" });
    else if (v.unpriced) items.push({ label: name, detail: `${where} — no price, valuation or FX rate`, tone: "red", badge: "unpriced" });
    else if (v.fxStale) items.push({ label: name, detail: `${where} — exchange rate from ${fmtDate(v.fxDate)}${v.priceDate ? `; price from ${fmtDate(v.priceDate)}` : ""}`, tone: "amber", badge: "stale" });
    else if (v.stale) items.push({ label: name, detail: `${where} — last price ${fmtDate(v.priceDate)}`, tone: "amber", badge: "stale" });
  }
  for (const w of warnings) items.push({ label: "Ledger", detail: w, tone: "amber", badge: "ledger" });
  if (items.length === 0) return <div className="text-sm text-neutral-500">Everything is priced and the ledger has no warnings.</div>;
  return (
    <ul className={`${showAll ? "max-h-96" : "max-h-56"} overflow-auto text-sm`}>
      {(showAll ? items : items.slice(0, 20)).map((it, i) => (
        <li key={i} className="flex items-start gap-2 border-b border-neutral-100 py-1.5 last:border-0 dark:border-neutral-800/60">
          <Badge tone={it.tone}>{it.badge}</Badge>
          <div className="min-w-0">
            <div className="truncate font-medium">{it.label}</div>
            <div className="truncate text-xs text-neutral-500">{it.detail}</div>
          </div>
        </li>
      ))}
      {items.length > 20 && (
        <li className="py-1">
          <Button size="sm" variant="ghost" onClick={() => setShowAll((x) => !x)}>
            {showAll ? "Show the first 20" : `Show all ${items.length}`}
          </Button>
        </li>
      )}
    </ul>
  );
}

function Tile({ label, value, tone, children }: { label: string; value: Dec; tone?: "red"; children?: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-neutral-500">{label}</div>
      <div className={`num mt-1 text-2xl font-semibold ${tone === "red" ? "text-red-700 dark:text-red-400" : ""}`} title={fmtMoney(value, "INR")}>
        {fmtInrCompact(value)}
      </div>
      {children}
    </Card>
  );
}

/** Under Net worth: what it holds beyond the portfolio, worked out in core, so the two tiles' difference is explained. */
function OutsideLine({ valued }: { valued: ValuedPosition[] }) {
  const out = outsidePortfolio(valued);
  if (out.parts.length === 0) return null;
  const text = out.parts.map((p) => `${OUTSIDE_PART_LABELS[p.part]} ${fmtInrCompact(p.valueInr)}`).join(" · ");
  const full = out.parts.map((p) => `${OUTSIDE_PART_LABELS[p.part]} ${fmtMoney(p.valueInr, "INR")}`).join(", ");
  return (
    <div className="num mt-0.5 text-[11px] text-neutral-500" title={`Net worth less Portfolio: ${fmtMoney(out.totalInr, "INR")} = ${full}`}>
      Beyond the portfolio: {text}
    </div>
  );
}

function HoldingsTable({
  valued,
  accountName,
  instrumentName,
}: {
  valued: ValuedPosition[];
  accountName: Map<string, string>;
  instrumentName: (id: string) => string;
}) {
  type Col = "account" | "holding" | "qty" | "price" | "value" | "valueInr";
  const [sort, setSort] = useState<SortState<Col>>({ by: "valueInr", dir: "desc" });
  const rows = sortRows(valued, sort, (v, by) => {
    switch (by) {
      case "account":
        return accountName.get(v.position.accountId) ?? v.position.accountId;
      case "holding":
        return v.position.instrumentId ? instrumentName(v.position.instrumentId) : `Cash ${v.position.currency}`;
      case "qty":
        return v.position.quantity;
      case "price":
        return v.priceNative ?? null;
      case "value":
        return v.valueNative ?? null;
      case "valueInr":
        return v.valueInr ?? D(0);
    }
  });
  return (
    <Table>
      <thead>
        <tr>
          <SortTh col="account" sort={sort} onSort={setSort}>Account</SortTh>
          <SortTh col="holding" sort={sort} onSort={setSort} className="w-full">Holding</SortTh>
          <SortTh col="qty" sort={sort} onSort={setSort} right defaultDir="desc">Qty</SortTh>
          <SortTh col="price" sort={sort} onSort={setSort} right defaultDir="desc">Price</SortTh>
          <SortTh col="value" sort={sort} onSort={setSort} right defaultDir="desc">Value</SortTh>
          <SortTh col="valueInr" sort={sort} onSort={setSort} right defaultDir="desc">Value (INR)</SortTh>
          <Th />
        </tr>
      </thead>
      <tbody>
        {rows.map((v) => {
          const p = v.position;
          const name = v.accountLevel ? "Account balance" : p.instrumentId ? instrumentName(p.instrumentId) : `Cash ${p.currency}`;
          return (
            <tr key={p.key}>
              <Td className="whitespace-nowrap text-xs text-neutral-600 dark:text-neutral-400">{accountName.get(p.accountId) ?? p.accountId}</Td>
              <Td className="w-full max-w-0">
                <div className="truncate font-medium">{name}</div>
              </Td>
              <Td right className="whitespace-nowrap">{p.instrumentId && !v.accountLevel ? fmtQty(p.quantity, 4) : "—"}</Td>
              <Td right className="whitespace-nowrap">{v.priceNative ? fmtMoney(v.priceNative, v.currency, 2) : "—"}</Td>
              <Td right className="whitespace-nowrap">{fmtMoney(v.valueNative, v.currency)}</Td>
              <Td right className="whitespace-nowrap font-medium">{fmtMoney(v.valueInr, "INR", 0)}</Td>
              <Td className="whitespace-nowrap">
                {v.unpriced && <Badge tone="red">unpriced</Badge>}
                {!v.unpriced && v.fxStale && <Badge tone="amber">rate from {fmtDate(v.fxDate)}</Badge>}
                {!v.unpriced && v.stale && !v.fxStale && <Badge tone="amber">stale {fmtDate(v.priceDate)}</Badge>}
              </Td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}
