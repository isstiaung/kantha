import { useEffect, useMemo, useState } from "react";
import { useLocation } from "react-router";
import type { Transaction } from "@/core/db/schema";
import { perform } from "@/core/decisions";
import type * as repo from "@/core/repo";
import { TRANSACTION_TYPES, type TransactionType } from "@/core/model/enums";
import { useAccounts, useDbMutation, useInstruments, useTransactions } from "@/app/queries";
import { Badge, Button, Dialog, EmptyState, ErrorText, Input, loadGate, PageHeader, Select, SortTh, Table, Td, Th, type SortState } from "@/ui/primitives";
import { fmtDate, fmtMoney, fmtQty } from "@/ui/format";
import { cashDirection } from "@/core/engine/cashDirection";
import { TransactionForm } from "./TransactionForm";
import { useConfirm } from "@/ui/confirm";
import { txnTypeLabel } from "@/ui/labels";

const PAGE = 100;
// Types shown with the money-in colour. The "+" or "−" itself follows the row's cash effect (core cashDirection, enums.ts conventions):
// a negative opening balance (a card's amount owed, a gap adjustment down) reads "−", a row that moves no cash has no sign.
const CREDIT_TYPES = new Set<TransactionType>(["SELL", "DIVIDEND", "INTEREST", "COUPON", "DEPOSIT", "CARD_PAYMENT", "MATURITY", "OPENING_BALANCE"]);

/** Cash plugs the app wrote read as what they are, not as "OPENING_BALANCE". */
function plugLabel(t: { type: string; raw: Record<string, unknown> | null }): string | null {
  if (t.type !== "OPENING_BALANCE") return null;
  const kind = t.raw?.adjustment;
  return kind === "statement_gap" ? "Adjustment" : kind === "closed" ? "Write-off" : null;
}

/** What another page passes when it opens this one on the rows behind a figure (the Accounts page's money in). */
export interface TransactionsRowsState {
  ids: string[];
  /** What the rows are, in words: "Interest · Savings · 1 Apr 2026 to 31 Mar 2027". */
  label: string;
  accountId?: string;
  from?: string;
  to?: string;
}

export function TransactionsPage() {
  const [ask, confirmDialog] = useConfirm();
  const accounts = useAccounts();
  const instruments = useInstruments();
  const opened = useLocation().state as TransactionsRowsState | null;
  const [rowsLabel, setRowsLabel] = useState<string | null>(Array.isArray(opened?.ids) ? opened!.label : null);
  const [filter, setFilter] = useState<repo.TransactionFilter>(() => (Array.isArray(opened?.ids) ? { ids: opened!.ids, accountId: opened!.accountId, from: opened!.from, to: opened!.to } : {}));
  const [offset, setOffset] = useState(0);
  const [sort, setSort] = useState<SortState<repo.TransactionSortKey>>({ by: "tradeDate", dir: "desc" });
  const txns = useTransactions(filter, { limit: PAGE, offset, sort });
  const changeSort = (s: SortState<repo.TransactionSortKey>) => {
    setOffset(0);
    setSort(s);
  };
  const [editing, setEditing] = useState<Transaction | "new" | null>(null);

  // each is a decision: the action frees a reported income line the row paid, rebalances a cashless account and rebuilds a
  // reconstruction, as the click always did, and the journal keeps it for a replay
  const create = useDbMutation((db, input: repo.TransactionInput) => perform(db, "txn.create", input));
  const update = useDbMutation((db, a: { id: string; patch: Partial<repo.TransactionInput> }) => perform(db, "txn.update", a));
  const remove = useDbMutation((db, id: string) => perform(db, "txn.delete", { id }));

  const accountById = useMemo(() => new Map((accounts.data ?? []).map((a) => [a.id, a])), [accounts.data]);
  const instrumentById = useMemo(() => new Map((instruments.data ?? []).map((i) => [i.id, i])), [instruments.data]);

  const setF = (patch: Partial<repo.TransactionFilter>) => {
    setOffset(0);
    setFilter((p) => ({ ...p, ...patch }));
  };

  const rows = txns.data?.rows ?? [];
  const total = txns.data?.total ?? 0;
  // Deleting the last rows of the final page leaves the offset past the end; pull it back onto the last page.
  useEffect(() => {
    if (txns.data && total > 0 && offset >= total) setOffset(Math.floor((total - 1) / PAGE) * PAGE);
  }, [txns.data, total, offset]);

  return (
    <>
      {confirmDialog}
      <PageHeader
        title="Transactions"
        subtitle={`${total.toLocaleString("en-IN")} ledger entries`}
        actions={
          <Button variant="primary" onClick={() => setEditing("new")} disabled={(accounts.data?.length ?? 0) === 0}>
            + Transaction
          </Button>
        }
      />

      <div className="mb-3 flex flex-wrap gap-2 [&>*]:w-auto">
        <Select aria-label="Account filter" value={filter.accountId ?? ""} onChange={(e) => setF({ accountId: e.target.value || undefined })} className="min-w-56 flex-1">
          <option value="">All accounts</option>
          {(accounts.data ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.institution} · {a.name}
            </option>
          ))}
        </Select>
        <Select aria-label="Type filter" value={filter.type ?? ""} onChange={(e) => setF({ type: (e.target.value || undefined) as TransactionType | undefined })} className="w-40">
          <option value="">All types</option>
          {TRANSACTION_TYPES.map((t) => (
            <option key={t} value={t}>
              {txnTypeLabel(t)}
            </option>
          ))}
        </Select>
        <Input aria-label="From date" type="date" value={filter.from ?? ""} onChange={(e) => setF({ from: e.target.value || undefined })} className="w-40" />
        <Input aria-label="To date" type="date" value={filter.to ?? ""} onChange={(e) => setF({ to: e.target.value || undefined })} className="w-40" />
        <Input aria-label="Search narration" placeholder="Search narration…" value={filter.search ?? ""} onChange={(e) => setF({ search: e.target.value || undefined })} className="min-w-44 flex-1" />
      </div>

      {filter.ids && rowsLabel !== null ? (
        <div className="mb-3 flex items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400">
          <span>Only the rows of {rowsLabel}</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setRowsLabel(null);
              setF({ ids: undefined });
            }}
          >
            Show all rows
          </Button>
        </div>
      ) : null}
      {remove.error ? (
        <div className="mb-3">
          <ErrorText error={remove.error} />
        </div>
      ) : null}
      {loadGate([txns, accounts, instruments], "the transactions") ?? (rows.length === 0 ? (
        <EmptyState
          title="No transactions"
          hint={(accounts.data?.length ?? 0) === 0 ? "Create an account first, then add entries by hand or import a statement." : "Import a statement or add an entry by hand."}
        />
      ) : (
        <>
          <Table>
            <thead>
              <tr>
                <SortTh col="tradeDate" sort={sort} onSort={changeSort} defaultDir="desc">
                  Date
                </SortTh>
                <SortTh col="accountId" sort={sort} onSort={changeSort}>
                  Account
                </SortTh>
                <SortTh col="type" sort={sort} onSort={changeSort}>
                  Type
                </SortTh>
                <Th className="w-full">Instrument / narration</Th>
                <Th right className="hidden lg:table-cell">Qty</Th>
                <Th right className="hidden lg:table-cell">Price</Th>
                <SortTh col="amount" sort={sort} onSort={changeSort} right defaultDir="desc">
                  Amount
                </SortTh>
                <Th />
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => {
                const a = accountById.get(t.accountId);
                const i = t.instrumentId ? instrumentById.get(t.instrumentId) : undefined;
                const credit = CREDIT_TYPES.has(t.type);
                const cash = cashDirection(t);
                return (
                  <tr key={t.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                    <Td className="num whitespace-nowrap">{fmtDate(t.tradeDate)}</Td>
                    <Td className="text-xs text-neutral-600 dark:text-neutral-400">
                      <div className="max-w-36 truncate" title={a ? `${a.institution} · ${a.name}` : undefined}>
                        {a ? (
                          <>
                            <span className="hidden lg:inline">{a.institution} · </span>
                            {a.name}
                          </>
                        ) : (
                          "?"
                        )}
                      </div>
                    </Td>
                    <Td>
                      <Badge tone={credit ? "green" : t.type === "BUY" ? "blue" : "neutral"}>{plugLabel(t) ?? txnTypeLabel(t.type)}</Badge>
                    </Td>
                    <Td className="w-full max-w-0">
                      {i && <div className="truncate font-medium" title={i.name}>{i.name}</div>}
                      {t.narration && <div className="truncate text-xs text-neutral-500" title={t.narration}>{t.narration}</div>}
                    </Td>
                    <Td right className="hidden whitespace-nowrap lg:table-cell">{fmtQty(t.quantity)}</Td>
                    <Td right className="hidden whitespace-nowrap lg:table-cell">{t.price ? fmtMoney(t.price, t.currency, 2) : "—"}</Td>
                    <Td right className={`whitespace-nowrap ${cash === "in" ? "text-emerald-700 dark:text-emerald-400" : ""}`}>
                      {cash === "none" ? (
                        // a holding moved in or out in kind (or a split, a reward): its cost, and no money moved
                        <span title="No money moved: this is the holding's cost">{fmtMoney(t.amount.abs(), t.currency)}</span>
                      ) : (
                        <>
                          {cash === "in" ? "+" : "−"}
                          {fmtMoney(t.amount.abs(), t.currency)}
                        </>
                      )}
                      {!t.fees.plus(t.taxes).isZero() && (
                        <div className="text-[11px] font-normal text-neutral-500">fees+tax {fmtMoney(t.fees.plus(t.taxes), t.currency)}</div>
                      )}
                    </Td>
                    <Td right>
                      {(t.raw as Record<string, unknown> | null)?.reconstructed ? (
                        // rebuilt from the broker's reports and the feed on every rebuild: not a row to change by hand
                        <span className="whitespace-nowrap text-[11px] text-neutral-500" title="Rebuilt from the broker's reports and the price feed; correct the statement it is built from">
                          rebuilt
                        </span>
                      ) : (
                        <div className="flex justify-end gap-1">
                          <Button size="sm" variant="ghost" onClick={() => setEditing(t)}>
                            Edit
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label="Delete transaction"
                            onClick={async () => {
                              if (await ask("Delete this transaction?", "Delete")) remove.mutate(t.id);
                            }}
                          >
                            ✕
                          </Button>
                        </div>
                      )}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
          <div className="mt-3 flex items-center justify-between text-xs text-neutral-500">
            <span>
              {offset + 1}–{Math.min(offset + PAGE, total)} of {total.toLocaleString("en-IN")}
            </span>
            <div className="flex gap-1">
              <Button size="sm" disabled={offset === 0} onClick={() => setOffset(0)} aria-label="First page">
                ⇤
              </Button>
              <Button size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                ← Prev
              </Button>
              <Button size="sm" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
                Next →
              </Button>
              <Button size="sm" disabled={offset + PAGE >= total} onClick={() => setOffset(Math.floor((total - 1) / PAGE) * PAGE)} aria-label="Last page">
                ⇥
              </Button>
            </div>
          </div>
        </>
      ))}

      <Dialog open={editing !== null} onClose={() => setEditing(null)} title={editing === "new" ? "New transaction" : "Edit transaction"} width="max-w-2xl">
        {editing !== null && (
          <TransactionForm
            key={editing === "new" ? "new" : editing.id}
            initial={editing === "new" ? undefined : editing}
            accounts={accounts.data ?? []}
            instruments={instruments.data ?? []}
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
