import { useMemo, type ReactNode } from "react";
import { Link } from "react-router";
import { netWorthAt, netWorthSeries, earliestDate, type NetWorthPoint } from "@/core/engine/networth";
import type { ValuedPosition } from "@/core/engine/valuation";
import type { Instrument } from "@/core/db/schema";
import { D, type Dec } from "@/core/model/decimal";
import { addDays, eachDay, eachMonthEnd, today, type IsoDate } from "@/core/model/dates";
import { useAccounts, useAppSettings, useEngineInput, useInstruments } from "@/app/queries";
import { Badge, Button, Card, EmptyState, loadGate, PageHeader, SortTh, Table, Td, Th, sortRows, type SortState, LongName } from "@/ui/primitives";
import { fmtDate, fmtInrCompact, fmtMoney, fmtPct, fmtQty, fmtPrice } from "@/ui/format";
import { outsidePartLabel, outsidePortfolio } from "@/core/analytics/networthSplit";
import { describeLedgerWarning } from "@/core/reconcile";
import { ACCOUNT_TYPE_LABELS, ASSET_CLASS_LABELS, GEO_LABELS, KIND_LABELS, LIQUIDITY_LABELS } from "@/ui/labels";
import { t, type StringKey } from "@/strings";
import { money } from "@/strings/format";
import { NetWorthChart } from "./NetWorthChart";
import { SettleTile } from "./SettleTile";
import { ASSET_CLASS_COLORS } from "./palette";
import { useViewState } from "@/app/viewState";
import { ToTransactions } from "@/features/accounts/ToTransactions";
import { leadOf, type Lead } from "./lead";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";

/** How a line that leads somewhere is told from one that does not: a quiet underline, full on hover. */
const LEADS = "underline decoration-neutral-300 underline-offset-2 hover:decoration-current dark:decoration-neutral-600";

type Range = "1Y" | "3Y" | "5Y" | "ALL";
type Dim = "byAssetClass" | "bySubClass" | "byAccount" | "byCurrency" | "byGeography" | "byLiquidity";

const RANGES: { key: Range; label: StringKey }[] = [
  { key: "1Y", label: "dashboard.range.oneYear" },
  { key: "3Y", label: "dashboard.range.threeYears" },
  { key: "5Y", label: "dashboard.range.fiveYears" },
  { key: "ALL", label: "dashboard.range.all" },
];

const DIMS: { key: Dim; label: StringKey }[] = [
  { key: "byAssetClass", label: "terms.assetClass" },
  { key: "bySubClass", label: "dashboard.breakdown.subClass" },
  { key: "byAccount", label: "terms.account" },
  { key: "byCurrency", label: "terms.currency" },
  { key: "byGeography", label: "dashboard.breakdown.geography" },
  { key: "byLiquidity", label: "dashboard.breakdown.liquidity" },
];

/** A stored value's label where the app has one; one it has none for, in plain words, never the stored code. */
const known = (labels: Readonly<Record<string, string>>, key: string): string => (Object.hasOwn(labels, key) ? labels[key]! : key.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()));

/**
 * A sub-class is the owner's own word ("India direct", "FD"), shown as written. A holding with none is grouped under what it is
 * (a mutual fund, a bank account, cash in a currency): that is shown by its label, never by the stored code.
 */
function subClassLabel(key: string): string {
  for (const labels of [KIND_LABELS, ACCOUNT_TYPE_LABELS, ASSET_CLASS_LABELS] as Readonly<Record<string, string>>[]) if (Object.hasOwn(labels, key)) return labels[key]!;
  return key;
}

/** What a row of the breakdown is called: the account, or the label of the value it groups by. */
function breakdownLabel(dim: Dim, key: string, accountName: ReadonlyMap<string, string>): string {
  switch (dim) {
    case "byAccount":
      return accountName.get(key) ?? t("dashboard.names.anAccount");
    case "byAssetClass":
      return key === "liability" ? t("dashboard.tiles.cardsOwe") : known(ASSET_CLASS_LABELS, key);
    case "byGeography":
      return known(GEO_LABELS, key);
    case "byLiquidity":
      return known(LIQUIDITY_LABELS, key);
    case "bySubClass":
      return subClassLabel(key);
    default:
      // a currency is its code
      return key;
  }
}

export function DashboardPage() {
  const input = useEngineInput();
  const settings = useAppSettings();
  const accounts = useAccounts();
  const instruments = useInstruments();
  const [range, setRange] = useViewState<Range>("range", "ALL");
  const [dim, setDim] = useViewState<Dim>("dim", "byAssetClass");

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
  const accountById = useMemo(() => new Map((accounts.data ?? []).map((a) => [a.id, a])), [accounts.data]);

  const gate = loadGate([input, settings, accounts, instruments], { failed: t("dashboard.loadName") });
  if (gate) return gate;
  if (!now || series.length === 0) {
    return (
      <>
        <PageHeader title={t("dashboard.title")} />
        <EmptyState title={t("dashboard.empty.title")} hint={t("dashboard.empty.hint")} />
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
        title={t("dashboard.title")}
        subtitle={t("dashboard.asOf", { date: asOf })}
        actions={
          <div className="flex gap-1">
            {RANGES.map((r) => (
              <Button key={r.key} size="sm" variant={range === r.key ? "primary" : "secondary"} onClick={() => setRange(r.key)}>
                {t(r.label)}
              </Button>
            ))}
          </div>
        }
      />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label={t("terms.netWorth")} value={point.totalInr}>
          <OutsideLine valued={now.valued} />
        </Tile>
        <Tile label={t("dashboard.tiles.portfolio")} value={point.portfolioInr} />
        <Tile label={t("dashboard.tiles.cardsOwe")} to="/accounts" value={point.liabilitiesInr} tone={point.liabilitiesInr.isZero() ? undefined : "red"} />
        <Card className="p-4">
          <div className="text-xs text-neutral-500">{t("terms.needsAttention")}</div>
          <div className="mt-1 flex flex-wrap gap-1">
            {/* each count leads to where it is put right: prices on Market data, the ledger's warnings in Reconcile's list */}
            {point.unpricedCount > 0 ? (
              <Link to="/market" className="hover:opacity-80">
                <Badge tone="amber">{t("dashboard.summary.noPrice", { count: point.unpricedCount })}</Badge>
              </Link>
            ) : (
              <Badge tone="green">{t("dashboard.summary.allPriced")}</Badge>
            )}
            {now.valued.some((v) => v.stale) && (
              <Link to="/market" className="hover:opacity-80">
                <Badge tone="amber">{t("dashboard.summary.oldPrice", { count: now.valued.filter((v) => v.stale).length })}</Badge>
              </Link>
            )}
            {now.warnings.length > 0 && (
              <Link to="/reconcile" className="hover:opacity-80">
                <Badge tone="red">{t("dashboard.summary.ledgerWarnings", { count: now.warnings.length })}</Badge>
              </Link>
            )}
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
                {t(d.label)}
              </Button>
            ))}
          </div>
          <table className="w-full text-sm">
            <tbody>
              {breakdown.map((r) => {
                const label = breakdownLabel(dim, r.key, accountName);
                const pct = r.value.gt(0) && positiveTotal.gt(0) ? r.value.div(positiveTotal).times(100).toNumber() : null;
                return (
                  <tr key={r.key} className="border-b border-neutral-100 last:border-0 dark:border-neutral-800/60">
                    <td className="py-1.5 pr-2">
                      {dim === "byAssetClass" && ASSET_CLASS_COLORS[r.key as keyof typeof ASSET_CLASS_COLORS] && (
                        <span className="mr-2 inline-block h-2.5 w-2.5 rounded-sm align-middle" style={{ background: ASSET_CLASS_COLORS[r.key as keyof typeof ASSET_CLASS_COLORS]?.light }} />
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
          <div className="mb-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("terms.needsAttention")}</div>
          <Attention instrumentById={instrumentById} valued={now.valued} warnings={now.warnings.map((w) => ({ ...describeLedgerWarning(w, instrumentById, accountById), txnId: w.txnId }))} accountName={accountName} instrumentName={(id) => instrumentById.get(id)?.name ?? t("dashboard.names.aHolding")} />
        </Card>
      </div>

      <Card className="mb-4 p-4">
        <div className="mb-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("dashboard.holdings.title")}</div>
        <HoldingsTable valued={now.valued} accountName={accountName} instrumentName={(id) => instrumentById.get(id)?.name ?? t("dashboard.names.aHolding")} />
      </Card>
    </>
  );
}

function Attention({
  valued,
  warnings,
  accountName,
  instrumentName,
  instrumentById,
}: {
  valued: ValuedPosition[];
  /** The ledger's warnings, in names (`describeLedgerWarning`), each with the transaction it was noticed in. */
  warnings: { title: string; detail: string; txnId: string }[];
  accountName: Map<string, string>;
  instrumentName: (id: string) => string;
  instrumentById: ReadonlyMap<string, Instrument>;
}) {
  const [showAll, setShowAll] = useViewState("attention.showAll", false);
  const day = today();
  const items: { label: string; detail: string; tone: "red" | "amber"; badge: string; lead: Lead }[] = [];
  for (const v of valued) {
    const name = v.position.instrumentId ? instrumentName(v.position.instrumentId) : t("dashboard.attention.cash", { currency: v.position.currency });
    const account = accountName.get(v.position.accountId) ?? t("dashboard.names.anAccount");
    const lead = leadOf(v, v.position.instrumentId ? instrumentById.get(v.position.instrumentId) : undefined, day);
    if (v.atCost) items.push({ label: name, detail: t("dashboard.attention.atCost", { account }), tone: "amber", badge: t("dashboard.attention.atCostBadge"), lead });
    else if (v.unpriced) items.push({ label: name, detail: t("dashboard.attention.noPrice", { account }), tone: "red", badge: t("dashboard.attention.noPriceBadge"), lead });
    else if (v.fxStale)
      items.push({
        label: name,
        detail: v.priceDate ? t("dashboard.attention.oldRateAndPrice", { account, date: fmtDate(v.fxDate), priceDate: fmtDate(v.priceDate) }) : t("dashboard.attention.oldRate", { account, date: fmtDate(v.fxDate) }),
        tone: "amber",
        badge: t("dashboard.attention.oldRateBadge"),
        lead,
      });
    else if (v.stale) items.push({ label: name, detail: t("dashboard.attention.oldPrice", { account, date: fmtDate(v.priceDate) }), tone: "amber", badge: t("dashboard.attention.oldPriceBadge"), lead });
  }
  // a warning leads to the transaction it was noticed in
  for (const w of warnings) items.push({ label: w.title, detail: w.detail, tone: "amber", badge: t("dashboard.attention.ledgerBadge"), lead: { to: "/transactions", state: { ids: [w.txnId], title: w.title } } });
  if (items.length === 0) return <div className="text-sm text-neutral-500">{t("dashboard.attention.nothing")}</div>;
  return (
    <ul className={`${showAll ? "max-h-96" : "max-h-56"} overflow-auto text-sm`}>
      {(showAll ? items : items.slice(0, 20)).map((it, i) => (
        <li key={i} className="flex items-start gap-2 border-b border-neutral-100 py-1.5 last:border-0 dark:border-neutral-800/60">
          <Badge tone={it.tone}>{it.badge}</Badge>
          <div className="min-w-0">
            <Link to={it.lead.to} state={it.lead.state} className={`block truncate font-medium ${LEADS}`} title={it.label}>
              {it.label}
            </Link>
            <div className="truncate text-xs text-neutral-500" title={it.detail}>{it.detail}</div>
          </div>
        </li>
      ))}
      {items.length > 20 && (
        <li className="py-1">
          <Button size="sm" variant="ghost" onClick={() => setShowAll((x) => !x)}>
            {showAll ? t("dashboard.attention.showFirst", { count: 20 }) : t("terms.actions.showAll", { count: items.length })}
          </Button>
        </li>
      )}
    </ul>
  );
}

/** `to`: the page the figure is made up on, where there is one; the label then leads there. */
function Tile({ label, value, tone, to, children }: { label: string; value: Dec; tone?: "red"; to?: string; children?: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-neutral-500">
        {to ? (
          <Link to={to} className={LEADS}>
            {label}
          </Link>
        ) : (
          label
        )}
      </div>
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
  // a list of parts, each a text of its own; the list is joined, never a sentence built from words
  const text = out.parts.map((p) => t("dashboard.tiles.outsidePart", { part: outsidePartLabel(p.part), amount: fmtInrCompact(p.valueInr) })).join(" · ");
  const full = out.parts.map((p) => t("dashboard.tiles.outsidePart", { part: outsidePartLabel(p.part), amount: money(p.valueInr, "INR") })).join(", ");
  return (
    <div className="num mt-0.5 text-[11px] text-neutral-500" title={t("dashboard.tiles.outsideHint", { total: money(out.totalInr, "INR"), parts: full })}>
      {t("dashboard.tiles.outside", { parts: text })}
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
  const [sort, setSort] = useViewState<SortState<Col>>("holdings.sort", { by: "valueInr", dir: "desc" });
  const rows = sortRows(valued, sort, (v, by) => {
    switch (by) {
      case "account":
        return accountName.get(v.position.accountId) ?? t("dashboard.names.anAccount");
      case "holding":
        return v.position.instrumentId ? instrumentName(v.position.instrumentId) : t("dashboard.attention.cash", { currency: v.position.currency });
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
          <SortTh col="account" sort={sort} onSort={setSort}>{t("terms.account")}</SortTh>
          <SortTh col="holding" sort={sort} onSort={setSort} className="w-full">{t("terms.holding")}</SortTh>
          <SortTh col="qty" sort={sort} onSort={setSort} right defaultDir="desc">{t("terms.quantity")}</SortTh>
          <SortTh col="price" sort={sort} onSort={setSort} right defaultDir="desc">{t("terms.price")}</SortTh>
          <SortTh col="value" sort={sort} onSort={setSort} right defaultDir="desc">{t("terms.value")}</SortTh>
          <SortTh col="valueInr" sort={sort} onSort={setSort} right defaultDir="desc">{t("dashboard.holdings.valueInr")}</SortTh>
          <Th />
        </tr>
      </thead>
      <tbody>
        {rows.map((v) => {
          const p = v.position;
          const name = v.accountLevel ? t("dashboard.holdings.wholeAccount") : p.instrumentId ? instrumentName(p.instrumentId) : t("dashboard.attention.cash", { currency: p.currency });
          const account = accountName.get(p.accountId) ?? t("dashboard.names.anAccount");
          // a holding's transactions are its instrument's; an account's cash, or an account valued as a whole, has its account's
          const behind: TransactionsRowsState = p.instrumentId && !v.accountLevel ? { instrumentId: p.instrumentId } : { accountId: p.accountId };
          return (
            <tr key={p.key}>
              <Td className="text-xs text-neutral-600 dark:text-neutral-400">
                <LongName text={account} />
              </Td>
              <Td className="w-full">
                <ToTransactions rows={behind} name={behind.instrumentId ? name : account} long className="max-w-none font-medium">
                  {name}
                </ToTransactions>
              </Td>
              <Td right className="whitespace-nowrap">{p.instrumentId && !v.accountLevel ? fmtQty(p.quantity, 4) : t("terms.format.none")}</Td>
              <Td right className="whitespace-nowrap">{fmtPrice(v.priceNative, v.currency)}</Td>
              <Td right className="whitespace-nowrap">{fmtMoney(v.valueNative, v.currency)}</Td>
              <Td right className="whitespace-nowrap font-medium">{fmtMoney(v.valueInr, "INR", 0)}</Td>
              <Td className="whitespace-nowrap">
                {v.unpriced && <Badge tone="red">{t("dashboard.holdings.noPrice")}</Badge>}
                {!v.unpriced && v.fxStale && <Badge tone="amber">{t("dashboard.holdings.oldRate", { date: fmtDate(v.fxDate) })}</Badge>}
                {!v.unpriced && v.stale && !v.fxStale && <Badge tone="amber">{t("dashboard.holdings.oldPrice", { date: fmtDate(v.priceDate) })}</Badge>}
              </Td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}
