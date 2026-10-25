import { useMemo, useState } from "react";
import type { Instrument } from "@/core/db/schema";
import * as repo from "@/core/repo";
import { useDbMutation, useInstruments } from "@/app/queries";
import { Badge, Button, Dialog, EmptyState, Input, PageHeader, Table, Td, Th } from "@/ui/primitives";
import { ASSET_CLASS_LABELS, GEO_LABELS, KIND_LABELS } from "@/ui/labels";
import { InstrumentForm } from "./InstrumentForm";

export function InstrumentsPage() {
  const instruments = useInstruments();
  const [editing, setEditing] = useState<Instrument | "new" | null>(null);
  const [q, setQ] = useState("");

  const create = useDbMutation((db, input: repo.InstrumentInput) => repo.createInstrument(db, input));
  const update = useDbMutation((db, a: { id: string; patch: Partial<repo.InstrumentInput> }) => repo.updateInstrument(db, a.id, a.patch));
  const remove = useDbMutation((db, id: string) => repo.deleteInstrument(db, id));

  const rows = useMemo(() => {
    const all = instruments.data ?? [];
    const s = q.trim().toLowerCase();
    if (!s) return all;
    return all.filter((i) => [i.name, i.symbol, i.isin, i.kind, i.subClass].some((v) => v?.toLowerCase().includes(s)));
  }, [instruments.data, q]);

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
      {rows.length === 0 ? (
        <EmptyState title={q ? "No matches" : "No instruments yet"} hint="Imports create instruments as they meet new ISINs and symbols; you can also add them by hand." />
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Name</Th>
              <Th>Kind</Th>
              <Th>Symbol</Th>
              <Th>ISIN</Th>
              <Th>Class</Th>
              <Th>Geo</Th>
              <Th>Ccy</Th>
              <Th>Pricing</Th>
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
                <Td>{i.manualValued ? <Badge tone="amber">manual</Badge> : <Badge tone="blue">{i.identifiers.yahoo ?? i.identifiers.amfi ?? "market"}</Badge>}</Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(i)}>
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (confirm(`Delete ${i.name}?`)) remove.mutate(i.id);
                      }}
                    >
                      Delete
                    </Button>
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}

      <Dialog open={editing !== null} onClose={() => setEditing(null)} title={editing === "new" ? "New instrument" : "Edit instrument"} width="max-w-2xl">
        {editing !== null && (
          <InstrumentForm
            key={editing === "new" ? "new" : editing.id}
            initial={editing === "new" ? undefined : editing}
            pending={create.isPending || update.isPending}
            error={create.error ?? update.error}
            onCancel={() => setEditing(null)}
            onSubmit={(input) => {
              if (editing === "new") create.mutate(input, { onSuccess: () => setEditing(null) });
              else update.mutate({ id: editing.id, patch: input }, { onSuccess: () => setEditing(null) });
            }}
          />
        )}
      </Dialog>
    </>
  );
}
