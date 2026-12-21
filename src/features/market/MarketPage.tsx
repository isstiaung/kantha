import { useMemo, useState } from "react";
import { useAppSettings, useInstruments } from "@/app/queries";
import type { Instrument, Price } from "@/core/db/schema";
import { sourceIdsFor, type IncompleteHistory } from "@/core/market";
import { daysBetween, today } from "@/core/model/dates";
import { Badge, Button, Card, EmptyState, ErrorText, PageHeader, SortTh, Table, Td, Th, sortRows, type SortState } from "@/ui/primitives";
import { fmtDate, fmtMoney } from "@/ui/format";
import { KIND_LABELS } from "@/ui/labels";
import { useLatestFx, useLatestPrices, useMarketSettings, useNoFeed, useRefreshMarket } from "./hooks";
import { ManualPriceDialog } from "./ManualPriceDialog";

function fmtTimestamp(iso: string | null | undefined): string {
  if (!iso) return "never";
  return iso.replace("T", " ").slice(0, 16) + " UTC";
}

function fmtPrice(p: Price): string {
  // NAVs carry four decimals and small prices need more; big numbers read better with two.
  const digits = p.price.gte(1000) ? 2 : p.price.gte(1) ? 4 : 6;
  return fmtMoney(p.price, p.currency, digits);
}

function StatusBadge({ instr, price, staleDays, asOf, incomplete, noFeed }: { instr: Instrument; price: Price | undefined; staleDays: number; asOf: string; incomplete: boolean; noFeed: boolean }) {
  if (instr.manualValued) return <Badge tone="neutral">prices you add</Badge>;
  // no feed lists it and it is not held: a refresh after an import does not ask again; Refresh all and Refresh do
  if (noFeed) return <Badge tone="neutral">no price feed (not held)</Badge>;
  if (!price) return <Badge tone="red">no price</Badge>;
  if (incomplete) return <Badge tone="amber">history incomplete</Badge>;
  const age = daysBetween(price.date, asOf);
  if (age > staleDays) return <Badge tone="amber">stale {age}d</Badge>;
  return <Badge tone="green">fresh</Badge>;
}

/** Feeds that served only the latest price: what came before it is valued at cost until the history comes. */
function IncompleteHistoryNote({ items, className }: { items: IncompleteHistory[]; className: string }) {
  if (items.length === 0) return null;
  return (
    <div className={`${className} text-amber-700 dark:text-amber-400`}>
      Price history incomplete for <span className="num">{items.length}</span> fund{items.length === 1 ? "" : "s"}: {items.map((i) => `${i.name} (from ${fmtDate(i.from)})`).join("; ")}. Only the latest price came
      through, so earlier dates are valued at cost or at an older price. Click Refresh all again.
    </div>
  );
}

export function MarketPage() {
  const instruments = useInstruments();
  const prices = useLatestPrices();
  const fx = useLatestFx();
  const settings = useAppSettings();
  const market = useMarketSettings();
  const refresh = useRefreshMarket();
  const noFeed = useNoFeed();
  const [manualFor, setManualFor] = useState<string | null | "any">(null);

  const asOf = today();
  const staleDays = settings.data?.staleDays ?? 7;
  const priceById = useMemo(() => new Map((prices.data ?? []).map((p) => [p.instrumentId, p])), [prices.data]);
  type Col = "name" | "kind" | "source" | "price" | "date";
  const [sort, setSort] = useState<SortState<Col>>({ by: "name", dir: "asc" });
  const rows = useMemo(() => {
    const all = (instruments.data ?? []).map((instr) => ({ instr, price: priceById.get(instr.id), sources: instr.manualValued ? [] : sourceIdsFor(instr) }));
    return sortRows(all, sort, (r, by) => {
      switch (by) {
        case "name":
          return r.instr.name;
        case "kind":
          return r.instr.kind;
        case "source":
          return r.price?.source ?? r.sources[0] ?? null;
        case "price":
          return r.price?.price ?? null;
        case "date":
          return r.price?.date ?? null;
      }
    });
  }, [instruments.data, priceById, sort]);
  const refreshable = rows.filter((r) => r.sources.length > 0).length;
  const report = refresh.report;
  // what the last run left incomplete, for when this session has no report of its own
  const incomplete = market.data?.incompleteHistory ?? {};
  const incompleteSaved = useMemo(() => {
    const byId = new Map((instruments.data ?? []).map((i) => [i.id, i]));
    return Object.entries(market.data?.incompleteHistory ?? {})
      .flatMap(([instrumentId, from]) => {
        const i = byId.get(instrumentId);
        return i && !i.manualValued ? [{ instrumentId, name: i.name, from }] : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [instruments.data, market.data]);

  return (
    <>
      <PageHeader
        title="Market data"
        subtitle="Daily prices and FX from free sources, cached locally. Manual prices always win."
        actions={
          <>
            <Button onClick={() => setManualFor("any")} disabled={(instruments.data?.length ?? 0) === 0}>
              Add manual price
            </Button>
            <Button disabled={refresh.isPending} onClick={() => refresh.mutate({ force: true })} title="Fetch every instrument's whole price history again, from a week before its first transaction">
              Re-fetch full history
            </Button>
            <Button variant="primary" disabled={refresh.isPending} onClick={() => refresh.mutate({})} title={refreshable === 0 ? "No instrument has a price feed yet; this fetches the FX rates (USD, SGD to INR)" : "Fetch prices for every instrument with a feed, and the FX rates"}>
              {refresh.isPending ? "Refreshing..." : refreshable === 0 ? "Refresh all (FX only)" : "Refresh all"}
            </Button>
          </>
        }
      />

      <Card className="mb-4 px-4 py-3 text-xs">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-neutral-600 dark:text-neutral-400">
          <span>
            Last full refresh: <span className="num">{fmtTimestamp(market.data?.lastFullRefreshAt)}</span>
          </span>
          <span>
            Stale after <span className="num">{staleDays}</span> days (Settings)
          </span>
          <span>
            <span className="num">{refreshable}</span> of <span className="num">{rows.length}</span> instruments have a source
          </span>
          {refresh.progress && <span className="text-neutral-900 dark:text-neutral-100">{refresh.progress}</span>}
        </div>
        {refresh.error && (
          <div className="mt-2">
            <ErrorText error={refresh.error} />
          </div>
        )}
        {report && (
          <div className="mt-2">
            <div>
              Updated <span className="num">{report.instruments.filter((r) => r.fetched > 0).length}</span> instruments and{" "}
              <span className="num">{report.fx.filter((r) => r.fetched > 0).length}</span> FX pairs
              {report.errors.length > 0 && (
                <>
                  , <span className="text-red-700 dark:text-red-300">{report.errors.length} failed</span>
                </>
              )}
              .
            </div>
            {report.errors.length > 0 && (
              <ul className="mt-1 list-disc pl-5 text-red-700 dark:text-red-300">
                {report.errors.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            )}
            <IncompleteHistoryNote items={report.incompleteHistory} className="mt-1" />
            {report.notes.length > 0 && (
              <ul className="mt-1 list-disc pl-5 text-neutral-600 dark:text-neutral-400">
                {report.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {!report && <IncompleteHistoryNote items={incompleteSaved} className="mt-2" />}
        {!report && (market.data?.lastErrors.length ?? 0) > 0 && (
          <details className="mt-2">
            <summary className="cursor-pointer text-red-700 dark:text-red-300">{market.data!.lastErrors.length} errors in the last refresh</summary>
            <ul className="mt-1 list-disc pl-5 text-red-700 dark:text-red-300">
              {market.data!.lastErrors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          </details>
        )}
      </Card>

      <h2 className="mb-2 text-sm font-semibold">Prices</h2>
      {rows.length === 0 ? (
        <EmptyState title="No instruments yet" hint="Add instruments (with a Yahoo symbol or AMFI code) and refresh to pull prices." />
      ) : (
        <Table>
          <thead>
            <tr>
              <SortTh col="name" sort={sort} onSort={setSort}>Instrument</SortTh>
              <SortTh col="kind" sort={sort} onSort={setSort}>Kind</SortTh>
              <SortTh col="source" sort={sort} onSort={setSort}>Source</SortTh>
              <SortTh col="price" sort={sort} onSort={setSort} right defaultDir="desc">Last price</SortTh>
              <SortTh col="date" sort={sort} onSort={setSort} defaultDir="desc">Date</SortTh>
              <Th>Status</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map(({ instr, price, sources }) => (
              <tr key={instr.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td className="font-medium">
                  {instr.name}
                  {instr.symbol && <span className="num ml-1 text-neutral-500">{instr.symbol}</span>}
                </Td>
                <Td className="whitespace-nowrap">{KIND_LABELS[instr.kind]}</Td>
                <Td className="whitespace-nowrap text-xs">
                  {price?.source === "manual" && <Badge tone="blue">manual</Badge>}
                  {price?.source !== "manual" && price?.source && <span className="mono">{price.source}</span>}
                  {!price && sources.length > 0 && <span className="mono text-neutral-500">{sources.join(" / ")}</span>}
                  {!price && sources.length === 0 && !instr.manualValued && (
                    <span className="text-neutral-500">none (set a symbol or identifier)</span>
                  )}
                </Td>
                <Td right>{price ? fmtPrice(price) : fmtMoney(null)}</Td>
                <Td className="num whitespace-nowrap">{fmtDate(price?.date)}</Td>
                <Td>
                  <StatusBadge instr={instr} price={price} staleDays={staleDays} asOf={asOf} incomplete={incomplete[instr.id] !== undefined} noFeed={noFeed.data?.has(instr.id) ?? false} />
                </Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setManualFor(instr.id)}>
                      Price
                    </Button>
                    {sources.length > 0 && (
                      <Button size="sm" variant="ghost" disabled={refresh.isPending} onClick={() => refresh.mutate({ instrumentIds: [instr.id] })}>
                        Refresh
                      </Button>
                    )}
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}

      <h2 className="mb-2 mt-6 text-sm font-semibold">FX rates</h2>
      {(fx.data?.length ?? 0) === 0 ? (
        <div className="text-xs text-neutral-500">No FX rates yet. Refresh all fetches USD/INR, SGD/INR and USD/SGD plus any currency in your ledger.</div>
      ) : (
        <Table className="max-w-xl">
          <thead>
            <tr>
              <Th>Pair</Th>
              <Th right>Rate</Th>
              <Th>Date</Th>
              <Th>Source</Th>
              <Th>Status</Th>
            </tr>
          </thead>
          <tbody>
            {(fx.data ?? []).map((r) => {
              const age = daysBetween(r.date, asOf);
              return (
                <tr key={`${r.base}/${r.quote}`}>
                  <Td className="num font-medium">
                    {r.base}/{r.quote}
                  </Td>
                  <Td right>{r.rate.toDecimalPlaces(4).toFixed()}</Td>
                  <Td className="num whitespace-nowrap">{fmtDate(r.date)}</Td>
                  <Td className="mono">{r.source}</Td>
                  <Td>{age > staleDays ? <Badge tone="amber">stale {age}d</Badge> : <Badge tone="green">fresh</Badge>}</Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}

      {manualFor !== null && (
        <ManualPriceDialog
          key={manualFor}
          open
          onClose={() => setManualFor(null)}
          instruments={instruments.data ?? []}
          {...(manualFor !== "any" ? { initialInstrumentId: manualFor } : {})}
        />
      )}
    </>
  );
}

export default MarketPage;
