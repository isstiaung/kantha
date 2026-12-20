import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import type { Instrument } from "@/core/db/schema";
import type * as repo from "@/core/repo";
import { perform } from "@/core/decisions";
import { useDbMutation, useInstruments } from "@/app/queries";
import { Badge, Button, Dialog, EmptyState, Input, loadGate, PageHeader, SortTh, Table, Td, Th, sortRows, type SortState } from "@/ui/primitives";
import { ASSET_CLASS_LABELS, GEO_LABELS, KIND_LABELS } from "@/ui/labels";
import { InstrumentForm } from "./InstrumentForm";
import { goldPurityAssumed } from "@/core/market/sources/gold";
import { FundEventsDialog } from "./FundEventsDialog";
import { useAutoPrices } from "@/features/market/hooks";
import { AutoPricesLine } from "@/features/market/AutoPricesLine";

export function InstrumentsPage() {
  const instruments = useInstruments();
  const [editing, setEditing] = useState<Instrument | "new" | null>(null);
  const [q, setQ] = useState("");
  const [deleting, setDeleting] = useState<Instrument | null>(null);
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
      { replace: id === null },
    );

  // each is a decision, kept in the journal for a replay
  const create = useDbMutation((db, input: repo.InstrumentInput) => perform(db, "instrument.create", input));
  const update = useDbMutation((db, a: { id: string; patch: Partial<repo.InstrumentInput> }) => perform(db, "instrument.update", a));
  const remove = useDbMutation((db, id: string) => perform(db, "instrument.delete", { id }));
  // a saved instrument with a feed gets its prices in the background
  const autoPrices = useAutoPrices();

  type Col = "name" | "kind" | "symbol" | "isin" | "assetClass" | "geography" | "currency" | "pricing";
  const [sort, setSort] = useState<SortState<Col>>({ by: "name", dir: "asc" });
  const rows = useMemo(() => {
    const all = instruments.data ?? [];
    const s = q.trim().toLowerCase();
    const filtered = s ? all.filter((i) => [i.name, i.symbol, i.isin, i.kind, i.subClass].some((v) => v?.toLowerCase().includes(s))) : all;
    return sortRows(filtered, sort, (i, by) => (by === "pricing" ? (i.manualValued ? "manual" : (i.priceSource ?? "auto")) : i[by]));
  }, [instruments.data, q, sort]);

  return (
    <>
      <PageHeader
        title="Instruments"
        subtitle="What is held — stocks, funds, FDs, bonds, gold, grants."
        actions={
          <>
            <Input placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} className="w-48" />
            <Button variant="primary" onClick={() => setEditing("new")}>
              + Instrument
            </Button>
          </>
        }
      />
      {remove.error && <div className="mb-3 text-xs text-red-600">{String((remove.error as Error).message)}</div>}
      <AutoPricesLine status={autoPrices.status} className="mb-3" />
      {loadGate([instruments], "the instruments") ?? (rows.length === 0 ? (
        <EmptyState title={q ? "No matches" : "No instruments yet"} hint="Imports create instruments as they meet new ISINs and symbols; you can also add them by hand." />
      ) : (
        <Table>
          <thead>
            <tr>
              <SortTh col="name" sort={sort} onSort={setSort}>Name</SortTh>
              <SortTh col="kind" sort={sort} onSort={setSort}>Kind</SortTh>
              <SortTh col="symbol" sort={sort} onSort={setSort}>Symbol</SortTh>
              <SortTh col="isin" sort={sort} onSort={setSort}>ISIN</SortTh>
              <SortTh col="assetClass" sort={sort} onSort={setSort}>Class</SortTh>
              <SortTh col="geography" sort={sort} onSort={setSort}>Geo</SortTh>
              <SortTh col="currency" sort={sort} onSort={setSort}>Ccy</SortTh>
              <SortTh col="pricing" sort={sort} onSort={setSort}>Pricing</SortTh>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map((i) => (
              <tr key={i.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td className="font-medium">{i.name}</Td>
                <Td className="whitespace-nowrap">{KIND_LABELS[i.kind]}</Td>
                <Td className="num">{i.symbol ?? "—"}</Td>
                <Td className="mono">{i.isin ?? "—"}</Td>
                <Td>
                  {ASSET_CLASS_LABELS[i.assetClass]}
                  {i.subClass && <span className="text-neutral-500"> · {i.subClass}</span>}
                </Td>
                <Td>{GEO_LABELS[i.geography]}</Td>
                <Td className="num">{i.currency}</Td>
                <Td>
                  {i.manualValued ? (
                    <Badge tone="amber">manual</Badge>
                  ) : goldPurityAssumed(i) ? (
                    <span title="Its purity is not set, so it is valued as 24 carat. Edit it to set 22k or 18k for jewellery.">
                      <Badge tone="amber">gold 24k, assumed</Badge>
                    </span>
                  ) : (
                    <Badge tone="blue">{i.identifiers.gold ? `gold ${i.identifiers.gold}` : (i.identifiers.yahoo ?? i.identifiers.amfi ?? "market")}</Badge>
                  )}
                </Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => openEvents(i.id)} title="What the fund did to this holding that no trade shows: payouts, side pockets, mergers">
                      Events
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditing(i)}>
                      Edit
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setDeleting(i)}>
                      Delete
                    </Button>
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      ))}

      <FundEventsDialog instrument={eventsInstrument} instruments={instruments.data ?? []} onClose={() => openEvents(null)} />

      <Dialog open={deleting !== null} onClose={() => setDeleting(null)} title="Delete instrument">
        {deleting && (
          <div className="space-y-3 text-sm">
            <p>Delete {deleting.name}?</p>
            <p className="text-xs text-neutral-500">Its prices go with it. An instrument that rows, checkpoints, goals or fund events still use cannot be deleted.</p>
            <div className="flex justify-end gap-2">
              <Button onClick={() => setDeleting(null)}>Cancel</Button>
              <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(deleting.id, { onSettled: () => setDeleting(null) })}>
                Delete
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog open={editing !== null} onClose={() => setEditing(null)} title={editing === "new" ? "New instrument" : "Edit instrument"} width="max-w-2xl">
        {editing !== null && (
          <InstrumentForm
            key={editing === "new" ? "new" : editing.id}
            initial={editing === "new" ? undefined : editing}
            pending={create.isPending || update.isPending}
            error={create.error ?? update.error}
            onCancel={() => setEditing(null)}
            onSubmit={(input) => {
              if (editing === "new")
                create.mutate(input, {
                  onSuccess: (created) => {
                    setEditing(null);
                    autoPrices.fetchNew([created.id]);
                  },
                });
              else {
                const before = editing;
                update.mutate(
                  { id: editing.id, patch: input },
                  {
                    onSuccess: (after) => {
                      setEditing(null);
                      autoPrices.refetchEdited(before, after);
                    },
                  },
                );
              }
            }}
          />
        )}
      </Dialog>
    </>
  );
}
