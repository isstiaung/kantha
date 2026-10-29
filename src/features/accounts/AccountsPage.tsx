import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { deleteAccountWithData } from "@/core/importers/commit";
import { writeOffOnClose } from "@/core/importers/opening";
import type { Account } from "@/core/db/schema";
import * as repo from "@/core/repo";
import { useAccounts, useAppSettings, useDbMutation, useEngineInput } from "@/app/queries";
import { netWorthAt } from "@/core/engine/networth";
import { today } from "@/core/model/dates";
import { Badge, Button, Dialog, EmptyState, ErrorText, PageHeader, SortTh, Table, Td, Th, sortRows, type SortState } from "@/ui/primitives";
import { fmtDate, titleCase, fmtMoney } from "@/ui/format";
import { ACCOUNT_TYPE_LABELS } from "@/ui/labels";
import { AccountForm } from "./AccountForm";

export function AccountsPage() {
  const { db } = useDb();
  const qc = useQueryClient();
  const [note, setNote] = useState<string | null>(null);
  const accounts = useAccounts();
  const input = useEngineInput();
  const settings = useAppSettings();
  /** Today's value of each account in INR, cash apart from holdings (deposits booked in a bank, stock in a broker), as the dashboard counts them; an unpriced holding is counted and shown. */
  const values = useMemo(() => {
    if (!input.data) return null;
    const { valued } = netWorthAt({ ...input.data, staleDays: settings.data?.staleDays }, today());
    type Dec = import("@/core/model/decimal").Dec;
    const out = new Map<string, { cash: Dec | null; cashNoFx: boolean; holdings: Dec | null; unpriced: number }>();
    for (const v of valued) {
      const cur = out.get(v.position.accountId) ?? { cash: null, cashNoFx: false, holdings: null, unpriced: 0 };
      const key = v.position.instrumentId === null ? "cash" : "holdings";
      if (v.valueInr) cur[key] = cur[key] ? cur[key]!.plus(v.valueInr) : v.valueInr;
      if (v.unpriced) {
        if (key === "cash") cur.cashNoFx = true; // a balance with no rate to INR, not a holding without a price
        else cur.unpriced += 1;
      }
      out.set(v.position.accountId, cur);
    }
    return out;
  }, [input.data, settings.data?.staleDays]);
  const [editing, setEditing] = useState<Account | "new" | null>(null);

  const create = useDbMutation((db, input: repo.AccountInput) => repo.createAccount(db, input));
  const update = useDbMutation((db, a: { id: string; patch: Partial<repo.AccountInput> }) => repo.updateAccount(db, a.id, a.patch));
  const remove = useDbMutation((db, id: string) => deleteAccountWithData(db, id));
  const [removing, setRemoving] = useState<Account | null>(null);

  type Col = "institution" | "name" | "type" | "currency" | "country" | "status" | "openedAt";
  const [sort, setSort] = useState<SortState<Col>>({ by: "institution", dir: "asc" });
  const rows = sortRows(accounts.data ?? [], sort, (a, by) => a[by]);

  return (
    <>
      <PageHeader
        title="Accounts"
        subtitle="Where things are held — one per institution account, folio set or card."
        actions={
          <Button variant="primary" onClick={() => setEditing("new")}>
            + Account
          </Button>
        }
      />
      {remove.error && <div className="mb-3 text-xs text-red-600">{String((remove.error as Error).message)}</div>}
      {note && <div className="mb-3 text-xs text-neutral-600">{note}</div>}
      {rows.length === 0 ? (
        <EmptyState
          title="No accounts yet"
          hint="Start with the bank accounts — they are the money-flow spine everything else reconciles against."
          action={<Button onClick={() => setEditing("new")}>Add your first account</Button>}
        />
      ) : (
        <Table>
          <thead>
            <tr>
              <SortTh col="institution" sort={sort} onSort={setSort}>Institution</SortTh>
              <SortTh col="name" sort={sort} onSort={setSort}>Account</SortTh>
              <SortTh col="type" sort={sort} onSort={setSort}>Type</SortTh>
              <SortTh col="currency" sort={sort} onSort={setSort}>Currency</SortTh>
              <SortTh col="country" sort={sort} onSort={setSort}>Country</SortTh>
              <SortTh col="status" sort={sort} onSort={setSort}>Status</SortTh>
              <SortTh col="openedAt" sort={sort} onSort={setSort}>Opened</SortTh>
              <Th right>Cash</Th>
              <Th right>Holdings</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td>{a.institution}</Td>
                <Td className="font-medium">{a.name}</Td>
                <Td>{ACCOUNT_TYPE_LABELS[a.type]}</Td>
                <Td className="num">{a.currency}</Td>
                <Td>{a.country}</Td>
                <Td>
                  <Badge tone={a.status === "active" ? "green" : a.status === "dormant" ? "amber" : "neutral"}>{titleCase(a.status)}</Badge>
                </Td>
                <Td className="num">{fmtDate(a.openedAt)}</Td>
                <Td right className="num">
                  {values === null ? "…" : values.get(a.id)?.cash ? fmtMoney(values.get(a.id)!.cash!, "INR") : values.get(a.id)?.cashNoFx ? <span className="text-amber-700 dark:text-amber-300">no {a.currency}→INR rate</span> : <span className="text-neutral-400">—</span>}
                </Td>
                <Td right className="num">
                  {values === null ? "…" : (() => {
                    const v = values.get(a.id);
                    if (!v || (!v.holdings && !v.unpriced)) return <span className="text-neutral-400">—</span>;
                    return (
                      <span title={v.unpriced ? `${v.unpriced} holding${v.unpriced === 1 ? "" : "s"} without a price; not counted` : undefined}>
                        {v.holdings ? fmtMoney(v.holdings, "INR") : ""}
                        {v.unpriced ? <span className="ml-1 text-amber-700 dark:text-amber-300">+{v.unpriced} unpriced</span> : null}
                      </span>
                    );
                  })()}
                </Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(a)}>
                      Edit
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setRemoving(a)}>
                      Delete
                    </Button>
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}

      <Dialog open={removing !== null} onClose={() => setRemoving(null)} title="Delete this account" width="max-w-md">
        {removing && (
          <div className="flex flex-col gap-3 text-sm">
            <p>
              <span className="font-medium">
                {removing.institution} · {removing.name}
              </span>{" "}
              and everything in it go: its imports, transactions, checkpoints and valuations. Transfer links to other accounts are removed and those legs become unclassified again. Instruments it held stay. The statements can be imported again afterwards.
            </p>
            {remove.error ? <ErrorText error={remove.error} /> : null}
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setRemoving(null)} disabled={remove.isPending}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={remove.isPending}
                onClick={() => {
                  const id = removing.id;
                  remove.mutate(id, { onSuccess: () => setRemoving(null) });
                }}
              >
                Delete account and its data
              </Button>
            </div>
          </div>
        )}
      </Dialog>
      <Dialog open={editing !== null} onClose={() => setEditing(null)} title={editing === "new" ? "New account" : "Edit account"}>
        {editing !== null && (
          <AccountForm
            key={editing === "new" ? "new" : editing.id}
            initial={editing === "new" ? undefined : editing}
            pending={create.isPending || update.isPending}
            error={create.error ?? update.error}
            onCancel={() => setEditing(null)}
            onSubmit={(input) => {
              if (editing === "new") create.mutate(input, { onSuccess: () => setEditing(null) });
              else
                update.mutate(
                  { id: editing.id, patch: input },
                  {
                    onSuccess: () => {
                      setEditing(null);
                      // an account closed on a date ends at zero: the balance still on the ledger that day is written off; a
                      // closing date that has passed closes it whatever the status says
                      if (input.closedAt && (input.status === "closed" || input.closedAt <= today())) {
                        if (input.status !== "closed") update.mutate({ id: editing.id, patch: { status: "closed" } });
                        void writeOffOnClose(db, editing.id, input.closedAt).then((w) => {
                          setNote(w ? `${editing.name}: balance of ${fmtMoney(w.amount.neg(), w.currency)} on ${fmtDate(input.closedAt!)} written off on closing.` : null);
                          void qc.invalidateQueries();
                        });
                      }
                    },
                  },
                );
            }}
          />
        )}
      </Dialog>
    </>
  );
}
