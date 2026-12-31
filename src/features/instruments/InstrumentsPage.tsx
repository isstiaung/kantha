import { useMemo } from "react";
import { useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { instrumentsWithEvents, offersEvents } from "@/core/fundevents/withEvents";
import type { Instrument } from "@/core/db/schema";
import type * as repo from "@/core/repo";
import { perform } from "@/core/decisions";
import { useDbMutation, useInstruments } from "@/app/queries";
import { Badge, Button, Dialog, EmptyState, ErrorText, Input, loadGate, PageHeader, SortTh, Table, Td, Th, sortRows, type SortState } from "@/ui/primitives";
import { ASSET_CLASS_LABELS, GEO_LABELS, KIND_LABELS } from "@/ui/labels";
import { InstrumentForm, type GrantFairValue } from "./InstrumentForm";
import { goldPurityAssumed } from "@/core/market/sources/gold";
import { FundEventsDialog } from "./FundEventsDialog";
import { useAutoPrices } from "@/features/market/hooks";
import { AutoPricesLine } from "@/features/market/AutoPricesLine";
import { useSavingDialog } from "@/ui/savingDialog";
import { t, type StringKey } from "@/strings";
import { allIdentifiers } from "./kinds";
import { useViewState } from "@/app/viewState";
import { useFocusRow } from "@/app/focusRow";
import { ToTransactions } from "@/features/accounts/ToTransactions";

const PURITY_KEY: Record<string, StringKey> = { "24k": "instruments.source.carat24", "22k": "instruments.source.carat22", "18k": "instruments.source.carat18" };

/** Where an instrument's prices come from, in words: never the stored identifier alone. */
function priceSourceText(i: Instrument): string {
  const gold = i.identifiers.gold;
  if (gold) return t("instruments.source.gold", { purity: PURITY_KEY[gold] ? t(PURITY_KEY[gold]) : gold });
  if (i.identifiers.yahoo) return t("instruments.source.yahoo", { symbol: i.identifiers.yahoo });
  for (const { identifier, source } of allIdentifiers()) if (i.identifiers[identifier]) return t(source, { code: i.identifiers[identifier] });
  return t("instruments.source.lookedUp");
}

export function InstrumentsPage() {
  const instruments = useInstruments();
  const { db } = useDb();
  // funds get the Events button, and so does any holding an event already names
  const withEvents = useQuery({ queryKey: ["fundEvents", "instruments"], queryFn: () => instrumentsWithEvents(db) });
  const editing = useSavingDialog<Instrument | "new">();
  const [q, setQ] = useViewState("q", "");
  const deleting = useSavingDialog<Instrument>();
  // the instrument another page's item is about (Reconcile's "Needs attention", a To settle item)
  const focus = useFocusRow();
  // /instruments?events=<id> opens that holding's Events list (a To settle item links there)
  const [params, setParams] = useSearchParams();
  const eventsFor = params.get("events");
  const eventsInstrument = eventsFor ? ((instruments.data ?? []).find((i) => i.id === eventsFor) ?? null) : null;
  const openEvents = (id: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id) next.set("events", id);
        else next.delete("events");
        return next;
      },
      // in place, both ways: opening a list is not another page to go back from
      { replace: true },
    );

  // each is a decision, kept in the journal for a replay
  // an option grant and the fair value per share typed on its form are one decision: both are saved, or neither
  const priceOf = (i: { currency: string }, fair: GrantFairValue | undefined) => (fair ? { fairValue: { ...fair, currency: i.currency } } : {});
  const create = useDbMutation((db, a: { input: repo.InstrumentInput; fair?: GrantFairValue }) => perform(db, "instrument.create", { ...a.input, ...priceOf(a.input, a.fair) }));
  const update = useDbMutation((db, a: { id: string; patch: repo.InstrumentInput; fair?: GrantFairValue }) => perform(db, "instrument.update", { id: a.id, patch: a.patch, ...priceOf(a.patch, a.fair) }));
  const remove = useDbMutation((db, id: string) => perform(db, "instrument.delete", { id }));
  // a saved instrument with a feed gets its prices in the background
  const autoPrices = useAutoPrices();

  type Col = "name" | "kind" | "symbol" | "isin" | "assetClass" | "geography" | "currency" | "pricing";
  const [sort, setSort] = useViewState<SortState<Col>>("sort", { by: "name", dir: "asc" });
  const rows = useMemo(() => {
    const all = instruments.data ?? [];
    const s = q.trim().toLowerCase();
    const filtered = s ? all.filter((i) => [i.name, i.symbol, i.isin, i.kind, i.subClass].some((v) => v?.toLowerCase().includes(s))) : all;
    return sortRows(filtered, sort, (i, by) => (by === "pricing" ? (i.manualValued ? "manual" : (i.priceSource ?? "auto")) : i[by]));
  }, [instruments.data, q, sort]);

  return (
    <>
      <PageHeader
        title={t("instruments.page.title")}
        subtitle={t("instruments.page.subtitle")}
        actions={
          <>
            <Input placeholder={t("instruments.page.search")} value={q} onChange={(e) => setQ(e.target.value)} className="w-48" />
            <Button variant="primary" onClick={() => editing.open("new")}>
              {t("instruments.page.add")}
            </Button>
          </>
        }
      />
      <AutoPricesLine status={autoPrices.status} className="mb-3" />
      <ErrorText error={withEvents.error} />
      {loadGate([instruments], { failed: t("instruments.page.loadingWhat") }) ?? (rows.length === 0 ? (
        <EmptyState title={q ? t("instruments.page.noMatches") : t("instruments.page.empty")} hint={t("instruments.page.emptyHint")} />
      ) : (
        <Table pinned>
          <thead>
            <tr>
              <SortTh col="name" sort={sort} onSort={setSort}>{t("instruments.fields.name")}</SortTh>
              <SortTh col="kind" sort={sort} onSort={setSort}>{t("instruments.fields.kind")}</SortTh>
              <SortTh col="symbol" sort={sort} onSort={setSort}>{t("instruments.fields.symbol")}</SortTh>
              <SortTh col="isin" sort={sort} onSort={setSort}>{t("instruments.fields.isin")}</SortTh>
              <SortTh col="assetClass" sort={sort} onSort={setSort}>{t("terms.assetClass")}</SortTh>
              <SortTh col="geography" sort={sort} onSort={setSort}>{t("instruments.fields.geography")}</SortTh>
              <SortTh col="currency" sort={sort} onSort={setSort}>{t("terms.currency")}</SortTh>
              <SortTh col="pricing" sort={sort} onSort={setSort}>{t("instruments.fields.priceSource")}</SortTh>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map((i) => (
              <tr key={i.id} {...focus.row(i.id, "hover:bg-neutral-50 dark:hover:bg-neutral-900/60")}>
                <Td>
                  <ToTransactions rows={{ instrumentId: i.id }} name={i.name} long className="font-medium" />
                </Td>
                <Td className="whitespace-nowrap">{KIND_LABELS[i.kind]}</Td>
                <Td className="num">{i.symbol ?? "—"}</Td>
                <Td className="mono">{i.isin ?? "—"}</Td>
                <Td className="min-w-36">
                  {ASSET_CLASS_LABELS[i.assetClass]}
                  {i.subClass && <span className="text-neutral-500"> · {i.subClass}</span>}
                </Td>
                <Td>{GEO_LABELS[i.geography]}</Td>
                <Td className="num">{i.currency}</Td>
                <Td>
                  {i.manualValued ? (
                    <Badge tone="amber">{t("instruments.source.byHand")}</Badge>
                  ) : goldPurityAssumed(i) ? (
                    <span title={t("instruments.source.goldEstimatedHint")}>
                      <Badge tone="amber">{t("instruments.source.goldEstimated")}</Badge>
                    </span>
                  ) : (
                    <Badge tone="blue">{priceSourceText(i)}</Badge>
                  )}
                </Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    {offersEvents(i, withEvents.data ?? new Set()) && (
                      <Button size="sm" variant="ghost" onClick={() => openEvents(i.id)} title={t("instruments.table.eventsHint")}>
                        {t("instruments.table.events")}
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => editing.open(i)}>
                      {t("instruments.table.edit")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => deleting.open(i)}>
                      {t("terms.actions.delete")}
                    </Button>
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      ))}

      <FundEventsDialog instrument={eventsInstrument} instruments={instruments.data ?? []} onClose={() => openEvents(null)} />

      <Dialog open={deleting.target !== null} onClose={deleting.close} busy={deleting.busy} title={t("instruments.delete.title")}>
        {deleting.target && (
          <div className="space-y-3 text-sm">
            <p>{t("instruments.delete.question", { name: deleting.target.name })}</p>
            <p className="text-xs text-neutral-500">{t("instruments.delete.note")}</p>
            <ErrorText error={deleting.error} />
            <div className="flex justify-end gap-2">
              <Button onClick={deleting.close} disabled={deleting.busy}>
                {t("terms.actions.cancel")}
              </Button>
              <Button
                variant="danger"
                disabled={deleting.busy}
                onClick={() => {
                  const { id } = deleting.target!;
                  deleting.save(() => remove.mutateAsync(id));
                }}
              >
                {t("terms.actions.delete")}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog open={editing.target !== null} onClose={editing.close} busy={editing.busy} title={editing.target === "new" ? t("instruments.form.titleNew") : t("instruments.form.titleEdit")} width="max-w-2xl">
        {editing.target !== null && (
          <InstrumentForm
            key={editing.target === "new" ? "new" : editing.target.id}
            initial={editing.target === "new" ? undefined : editing.target}
            pending={editing.busy}
            error={editing.error}
            onCancel={editing.close}
            onSubmit={(input, fair) => {
              const before = editing.target;
              if (before === null) return;
              const withFair = fair ? { fair } : {};
              if (before === "new") editing.save(() => create.mutateAsync({ input, ...withFair }), (created) => autoPrices.fetchNew([created.id]));
              else editing.save(() => update.mutateAsync({ id: before.id, patch: input, ...withFair }), (after) => autoPrices.refetchEdited(before, after));
            }}
          />
        )}
      </Dialog>
    </>
  );
}
