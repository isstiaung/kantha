import { useMemo } from "react";
import { useAppSettings, useInstruments } from "@/app/queries";
import { priceSourceLabel, sourceIdsFor, type IncompleteHistory } from "@/core/market";
import { daysBetween, today } from "@/core/model/dates";
import { Badge, Button, Card, EmptyState, ErrorText, loadGate, PageHeader, SortTh, Table, Td, Th, sortRows, type SortState, ProgressBar } from "@/ui/primitives";
import { fmtDate, fmtDateTime, fmtMoney, fmtPrice } from "@/ui/format";
import { KIND_LABELS } from "@/ui/labels";
import { useLatestFx, useLatestPrices, useMarketSettings, useNoFeed, useHeldValuedBy, useRefreshMarket } from "./hooks";
import { priceBadge, type PriceBadge } from "./badge";
import { ManualPriceDialog } from "./ManualPriceDialog";
import { useSavingDialog } from "@/ui/savingDialog";
import { DEMO } from "@/demo/demo";
import { t } from "@/strings";
import { quantity } from "@/strings/format";
import { useViewState } from "@/app/viewState";
import { useFocusRow } from "@/app/focusRow";
import { ToTransactions } from "@/features/accounts/ToTransactions";
import { fxPair } from "./fxPair";

/** When a refresh last ran, in this computer's own time; "never" before the first one. */
function fmtTimestamp(iso: string | null | undefined): string {
  return iso ? fmtDateTime(iso) : t("market.status.never");
}

/** How old a price is, once it is older than the setting allows. */
const OldBadge = ({ days }: { days: number }) => <Badge tone="amber">{t("market.badge.old", { count: days })}</Badge>;

function StatusBadge({ badge }: { badge: PriceBadge }) {
  if (badge.key === "old") return <OldBadge days={badge.days} />;
  return <Badge tone={badge.tone}>{t(`market.badge.${badge.key}`)}</Badge>;
}

/** Feeds that served only the latest price: what came before it is valued at cost until the history comes. */
function IncompleteHistoryNote({ items, className }: { items: IncompleteHistory[]; className: string }) {
  if (items.length === 0) return null;
  return (
    <div className={`${className} num text-amber-700 dark:text-amber-400`}>
      {t("market.report.incomplete", { count: items.length, list: items.map((i) => t("market.report.incompleteItem", { name: i.name, date: i.from })).join("; ") })}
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
  const valuedBy = useHeldValuedBy();
  const byHand = useSavingDialog<string>();
  const manualFor = byHand.target;
  // the holding, or the pair of currencies, another page's item is about (the dashboard's "No price", Reconcile's "Needs attention")
  const focus = useFocusRow();

  const asOf = today();
  const staleDays = settings.data?.staleDays ?? 7;
  const priceById = useMemo(() => new Map((prices.data ?? []).map((p) => [p.instrumentId, p])), [prices.data]);
  type Col = "name" | "kind" | "source" | "price" | "date";
  const [sort, setSort] = useViewState<SortState<Col>>("sort", { by: "name", dir: "asc" });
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
  // what a row says of its price stands on all of these: none of it is said before they are there
  const pricesWaiting = loadGate([instruments, prices, settings, market, noFeed, valuedBy], { failed: t("market.prices.loadFailed") });
  const refreshable = rows.filter((r) => r.sources.length > 0).length;
  const ratesOnly = instruments.data !== undefined && refreshable === 0;
  const { status } = refresh;
  const report = status.state === "settled" ? status.report : null;
  const progress = status.state === "queued" ? t("market.status.waiting") : status.state === "running" ? status.progress : null;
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
        title={t("market.page.title")}
        subtitle={t("market.page.subtitle")}
        actions={
          <>
            <Button onClick={() => byHand.open("any")} disabled={(instruments.data?.length ?? 0) === 0}>
              {t("market.page.addByHand")}
            </Button>
            <Button disabled={DEMO || refresh.underWay} onClick={() => refresh.start({ force: true })} title={t("market.page.refreshHistoryHint")}>
              {t("market.page.refreshHistory")}
            </Button>
            <Button variant="primary" disabled={DEMO || refresh.underWay} onClick={() => refresh.start({})} title={ratesOnly ? t("market.page.refreshAllRatesOnlyHint") : t("market.page.refreshAllHint")}>
              {refresh.underWay ? t("market.page.refreshing") : ratesOnly ? t("market.page.refreshAllRatesOnly") : t("market.page.refreshAll")}
            </Button>
          </>
        }
      />

      {DEMO && <p className="mb-4 text-xs text-neutral-500">{t("demo.prices")}</p>}
      <Card className="mb-4 px-4 py-3 text-xs">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-neutral-600 dark:text-neutral-400">
          {!pricesWaiting && (
            <>
              <span className="num">{t("market.status.lastFullRefresh", { when: fmtTimestamp(market.data?.lastFullRefreshAt) })}</span>
              <span className="num">{t("market.status.oldAfter", { count: staleDays })}</span>
              <span className="num">{t("market.status.withSource", { priced: refreshable, count: rows.length })}</span>
            </>
          )}
          {progress && (
            <span role="status" className="text-neutral-900 dark:text-neutral-100">
              {progress}
            </span>
          )}
        </div>
        {status.state === "running" && status.at && <ProgressBar done={status.at.done} total={status.at.total} className="mt-2" />}
        {status.state === "settled" && status.error !== null && (
          <div className="mt-2">
            <ErrorText error={status.error} />
          </div>
        )}
        {report && (
          <div className="mt-2">
            <div className="num">
              {t("market.report.instruments", { count: report.instruments.filter((r) => r.fetched > 0).length })} {t("market.report.pairs", { count: report.fx.filter((r) => r.fetched > 0).length })}
              {report.errors.length > 0 && (
                <>
                  {" "}
                  <span className="text-red-700 dark:text-red-300">{t("market.report.failed", { count: report.errors.length })}</span>
                </>
              )}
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
            <summary className="cursor-pointer text-red-700 dark:text-red-300">{t("market.report.lastErrors", { count: market.data!.lastErrors.length })}</summary>
            <ul className="mt-1 list-disc pl-5 text-red-700 dark:text-red-300">
              {market.data!.lastErrors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          </details>
        )}
      </Card>

      <h2 className="mb-2 text-sm font-semibold">{t("market.prices.title")}</h2>
      {pricesWaiting ?? (rows.length === 0 ? (
        <EmptyState title={t("market.prices.empty")} hint={t("market.prices.emptyHint")} />
      ) : (
        <Table pinned>
          <thead>
            <tr>
              <SortTh col="name" sort={sort} onSort={setSort}>{t("terms.instrument")}</SortTh>
              <SortTh col="kind" sort={sort} onSort={setSort}>{t("market.prices.kind")}</SortTh>
              <SortTh col="source" sort={sort} onSort={setSort}>{t("market.prices.priceSource")}</SortTh>
              <SortTh col="price" sort={sort} onSort={setSort} right defaultDir="desc">{t("market.prices.latestPrice")}</SortTh>
              <SortTh col="date" sort={sort} onSort={setSort} defaultDir="desc">{t("terms.date")}</SortTh>
              <Th>{t("market.prices.status")}</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map(({ instr, price, sources }) => (
              <tr key={instr.id} {...focus.row(instr.id, "hover:bg-neutral-50 dark:hover:bg-neutral-900/60")}>
                <Td className="font-medium">
                  <ToTransactions rows={{ instrumentId: instr.id }} name={instr.name} />
                  {instr.symbol && <span className="num ml-1 text-neutral-500">{instr.symbol}</span>}
                </Td>
                <Td className="whitespace-nowrap">{KIND_LABELS[instr.kind]}</Td>
                <Td className="whitespace-nowrap text-xs">
                  {price?.source === "manual" && <Badge tone="blue">{priceSourceLabel(price.source)}</Badge>}
                  {price?.source !== "manual" && price?.source && <span>{priceSourceLabel(price.source)}</span>}
                  {!price && sources.length > 0 && <span className="text-neutral-500">{sources.map(priceSourceLabel).join(" / ")}</span>}
                  {!price && sources.length === 0 && !instr.manualValued && (
                    <span className="text-neutral-500">{t("market.prices.noSource")}</span>
                  )}
                </Td>
                <Td right>{price ? fmtPrice(price.price, price.currency) : fmtMoney(null)}</Td>
                <Td className="num whitespace-nowrap">{fmtDate(price?.date)}</Td>
                <Td>
                  <StatusBadge
                    badge={priceBadge({ instrument: instr, priceDate: price?.date ?? null, valuedBy: valuedBy.data?.get(instr.id) ?? null, noFeed: noFeed.data?.has(instr.id) ?? false, incomplete: incomplete[instr.id] !== undefined, staleDays, asOf })}
                  />
                </Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => byHand.open(instr.id)}>
                      {t("market.prices.addPrice")}
                    </Button>
                    {sources.length > 0 && (
                      <Button size="sm" variant="ghost" disabled={DEMO || refresh.underWay} onClick={() => refresh.start({ instrumentIds: [instr.id] })}>
                        {t("market.prices.refresh")}
                      </Button>
                    )}
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      ))}

      <h2 className="mb-2 mt-6 text-sm font-semibold">{t("market.fx.title")}</h2>
      {loadGate([fx, settings], { failed: t("market.fx.loadFailed") }) ?? ((fx.data?.length ?? 0) === 0 ? (
        <div className="text-xs text-neutral-500">{t("market.fx.empty")}</div>
      ) : (
        <Table className="max-w-xl">
          <thead>
            <tr>
              <Th>{t("market.fx.pair")}</Th>
              <Th right>{t("market.fx.rate")}</Th>
              <Th>{t("terms.date")}</Th>
              <Th>{t("market.fx.source")}</Th>
              <Th>{t("market.prices.status")}</Th>
            </tr>
          </thead>
          <tbody>
            {(fx.data ?? []).map((r) => {
              const age = daysBetween(r.date, asOf);
              return (
                <tr key={`${r.base}/${r.quote}`} {...focus.row(fxPair(r.base, r.quote))}>
                  <Td className="num font-medium">
                    {r.base}/{r.quote}
                  </Td>
                  <Td right>{quantity(r.rate, 4)}</Td>
                  <Td className="num whitespace-nowrap">{fmtDate(r.date)}</Td>
                  <Td>{priceSourceLabel(r.source)}</Td>
                  <Td>{age > staleDays ? <OldBadge days={age} /> : <Badge tone="green">{t("market.badge.upToDate")}</Badge>}</Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      ))}

      {manualFor !== null && (
        <ManualPriceDialog
          key={manualFor}
          dialog={byHand}
          instruments={instruments.data ?? []}
          {...(manualFor !== "any" ? { initialInstrumentId: manualFor } : {})}
        />
      )}
    </>
  );
}

export default MarketPage;
