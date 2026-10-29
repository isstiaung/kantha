import { useEffect, useMemo, useState } from "react";
import type { Db } from "@/core/db/drizzle";
import type { Transaction } from "@/core/db/schema";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { balanceCashlessAccounts } from "@/core/holdings/cashless";
import { releaseIncomeMatchesOf } from "@/core/income";
import * as repo from "@/core/repo";
import { TRANSACTION_TYPES, type TransactionType } from "@/core/model/enums";
import { useAccounts, useDbMutation, useInstruments, useTransactions } from "@/app/queries";
import { Badge, Button, Dialog, EmptyState, Input, PageHeader, Select, SortTh, Table, Td, Th, type SortState } from "@/ui/primitives";
import { fmtDate, fmtMoney, fmtQty } from "@/ui/format";
import { TransactionForm } from "./TransactionForm";
import { useConfirm } from "@/ui/confirm";

const isReconstructed = (t: Transaction | undefined): boolean => !!(t?.raw as Record<string, unknown> | null | undefined)?.reconstructed;

const PAGE = 100;
const CREDIT_TYPES = new Set<TransactionType>(["SELL", "DIVIDEND", "INTEREST", "COUPON", "DEPOSIT", "CARD_PAYMENT", "MATURITY"]);

/** Cash plugs the app wrote read as what they are, not as "OPENING_BALANCE". */
function plugLabel(t: { type: string; raw: Record<string, unknown> | null }): string | null {
  if (t.type !== "OPENING_BALANCE") return null;
  const kind = t.raw?.adjustment;
  return kind === "statement_gap" ? "ADJUSTMENT" : kind === "closed" ? "WRITE-OFF" : null;
}

export function TransactionsPage() {
  const [ask, confirmDialog] = useConfirm();
  const accounts = useAccounts();
  const instruments = useInstruments();
  const [filter, setFilter] = useState<repo.TransactionFilter>({});
  const [offset, setOffset] = useState(0);
  const [sort, setSort] = useState<SortState<repo.TransactionSortKey>>({ by: "tradeDate", dir: "desc" });
  const txns = useTransactions(filter, { limit: PAGE, offset, sort });
  const changeSort = (s: SortState<repo.TransactionSortKey>) => {
    setOffset(0);
    setSort(s);
  };
  const [editing, setEditing] = useState<Transaction | "new" | null>(null);

  // a reconstruction stands on the ledger: a hand edit to an ordinary row rebuilds it, so splits multiply what is held now
  const followLedger = async (db: Db, before: Transaction | undefined, after: Transaction | undefined) => {
    const row = after ?? before;
    if (!row) return;
    // an account that holds things, not money, keeps no cash: its purchases and sales get their money's other side
    for (const accountId of new Set([before?.accountId, after?.accountId].filter((x): x is string => !!x))) await balanceCashlessAccounts(db, accountId);
    if (isReconstructed(before) || isReconstructed(after)) return;
    for (const accountId of new Set([before?.accountId, after?.accountId].filter((x): x is string => !!x))) await reconstructAfterLedgerChange(db, accountId);
  };
  const create = useDbMutation(async (db, input: repo.TransactionInput) => {
    const t = await repo.createTransaction(db, input);
    await followLedger(db, undefined, t);
    return t;
  });
  const update = useDbMutation(async (db, a: { id: string; patch: Partial<repo.TransactionInput> }) => {
    const before = await repo.getTransaction(db, a.id);
    const t = await repo.updateTransaction(db, a.id, a.patch);
    // a row taken off a dividend or interest (re-typed, or its instrument removed) frees the reported line it paid
    if (before && (before.type !== t.type || before.instrumentId !== t.instrumentId)) await releaseIncomeMatchesOf(db, t.id);
    await followLedger(db, before, t);
    return t;
  });
  const remove = useDbMutation(async (db, id: string) => {
    const before = await repo.getTransaction(db, id);
    await releaseIncomeMatchesOf(db, id);
    await repo.deleteTransaction(db, id);
    await followLedger(db, before, undefined);
  });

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
              {t}
            </option>
          ))}
        </Select>
        <Input aria-label="From date" type="date" value={filter.from ?? ""} onChange={(e) => setF({ from: e.target.value || undefined })} className="w-40" />
        <Input aria-label="To date" type="date" value={filter.to ?? ""} onChange={(e) => setF({ to: e.target.value || undefined })} className="w-40" />
        <Input aria-label="Search narration" placeholder="Search narration…" value={filter.search ?? ""} onChange={(e) => setF({ search: e.target.value || undefined })} className="min-w-44 flex-1" />
      </div>

      {rows.length === 0 ? (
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
                      <Badge tone={credit ? "green" : t.type === "BUY" ? "blue" : "neutral"}>{plugLabel(t) ?? t.type}</Badge>
                    </Td>
                    <Td className="w-full max-w-0">
                      {i && <div className="truncate font-medium" title={i.name}>{i.name}</div>}
                      {t.narration && <div className="truncate text-xs text-neutral-500" title={t.narration}>{t.narration}</div>}
                    </Td>
                    <Td right className="hidden whitespace-nowrap lg:table-cell">{fmtQty(t.quantity)}</Td>
                    <Td right className="hidden whitespace-nowrap lg:table-cell">{t.price ? fmtMoney(t.price, t.currency, 2) : "—"}</Td>
                    <Td right className={`whitespace-nowrap ${credit !== t.amount.isNegative() ? "text-emerald-700 dark:text-emerald-400" : ""}`}>
                      {credit !== t.amount.isNegative() ? "+" : "−"}
                      {fmtMoney(t.amount.abs(), t.currency)}
                      {!t.fees.plus(t.taxes).isZero() && (
                        <div className="text-[11px] font-normal text-neutral-500">fees+tax {fmtMoney(t.fees.plus(t.taxes), t.currency)}</div>
                      )}
                    </Td>
                    <Td right>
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
      )}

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
