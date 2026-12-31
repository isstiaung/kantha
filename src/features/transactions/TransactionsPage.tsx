import { Fragment, useEffect, useMemo, useRef } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { useDb } from "@/app/DbProvider";
import type { Transaction } from "@/core/db/schema";
import { perform } from "@/core/decisions";
import * as repo from "@/core/repo";
import { TRANSACTION_TYPES, type TransactionType } from "@/core/model/enums";
import { useAccounts, useDbMutation, useImportBatches, useInstruments, useTransactions } from "@/app/queries";
import { Badge, Button, Dialog, EmptyState, Input, loadGate, PageHeader, Select, RowError, SortTh, Table, Td, Th, type SortState } from "@/ui/primitives";
import { fmtDate, fmtMoney, fmtPrice, fmtQty } from "@/ui/format";
import { cashDirection } from "@/core/engine/cashDirection";
import { TransactionForm } from "./TransactionForm";
import { useConfirm } from "@/ui/confirm";
import { txnTypeLabel } from "@/ui/labels";
import { rowAction } from "@/ui/rowAction";
import { useSavingDialog } from "@/ui/savingDialog";
import { asWritten, t } from "@/strings";
import { money, quantity, withDays } from "@/strings/format";
import { D } from "@/core/model/decimal";
import { useViewState } from "@/app/viewState";
import { ClaimMark, ClaimMarksProvider } from "@/features/spending/ClaimMarks";

const PAGE = 100;
// Types shown with the money-in colour. The "+" or "−" itself follows the row's cash effect (core cashDirection, enums.ts conventions):
// a negative opening balance (a card's amount owed, a gap adjustment down) reads "−", a row that moves no cash has no sign.
const CREDIT_TYPES = new Set<TransactionType>(["SELL", "DIVIDEND", "INTEREST", "COUPON", "DEPOSIT", "CARD_PAYMENT", "MATURITY", "OPENING_BALANCE"]);

/** Cash plugs the app wrote read as what they are, not as "OPENING_BALANCE". */
function plugLabel(txn: { type: string; raw: Record<string, unknown> | null }): string | null {
  if (txn.type !== "OPENING_BALANCE") return null;
  const kind = txn.raw?.adjustment;
  return kind === "statement_gap" ? t("transactions.table.balanceAdjustment") : kind === "closed" ? t("transactions.table.writeOff") : null;
}

/**
 * What another page passes when it opens this one: the rows behind a figure (the Accounts page's money in), an account's or a
 * holding's rows, what an import brought. Every part is optional and any may be given together; each is shown on the page
 * and can be taken off there: an account and days in the filters, a holding and a list of rows or imports in a line above the rows.
 */
export interface TransactionsRowsState {
  /** Only these rows. */
  ids?: string[];
  /** What the rows of `ids` or `importBatchIds` are, in words: "Interest · Savings · 1 Apr 2026 to 31 Mar 2027". */
  label?: string;
  /** In place of `label`, the heading of what the rows are behind (a warning's title, a sentence of its own): shown quoted. */
  title?: string;
  accountId?: string;
  /** Only the rows of this holding. */
  instrumentId?: string;
  from?: string;
  to?: string;
  /** Only the rows these imports brought (the files of one pick on Import). */
  importBatchIds?: string[];
  /** Opened from Spending: each row that is spending can be said to be reimbursed (`ClaimMark`). */
  claims?: boolean;
}

const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** The filter the page starts with when another page opened it; nothing of it when the page was opened by itself. */
function openedFilter(opened: TransactionsRowsState | null): repo.TransactionFilter {
  if (opened === null || typeof opened !== "object") return {};
  const f: repo.TransactionFilter = {};
  if (texts(opened.ids)) f.ids = opened.ids;
  if (texts(opened.importBatchIds)) f.importBatchIds = opened.importBatchIds;
  for (const k of ["accountId", "instrumentId", "from", "to"] as const) {
    const v = text(opened[k]);
    if (v !== undefined) f[k] = v;
  }
  return f;
}

/** The day of a stored moment on this computer's own calendar, as the app keeps a day. */
function dayOf(moment: string): string {
  const at = new Date(moment);
  if (Number.isNaN(at.getTime())) return moment.slice(0, 10);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
}

/** A quiet link inside a row: it leads to other rows. */
const ROW_LINK = "min-w-0 truncate underline decoration-neutral-300 underline-offset-2 hover:text-neutral-800 hover:decoration-current dark:decoration-neutral-700 dark:hover:text-neutral-200";
/** A name in a row that shows only its rows when clicked: it reads as a link under the pointer or the keyboard. */
const NAME_LINK = "block max-w-full truncate text-left underline-offset-2 hover:underline focus-visible:underline";

/** A narration as the statement printed it; one the app wrote has its days shown as days (`withDays`). */
const shownNarration = (txn: { importBatchId: string | null; narration: string | null }): string => (txn.importBatchId === null ? withDays(txn.narration ?? "") : (txn.narration ?? ""));

export function TransactionsPage() {
  const [ask, confirmDialog] = useConfirm();
  const accounts = useAccounts();
  const instruments = useInstruments();
  const opened = useLocation().state as TransactionsRowsState | null;
  // opened from Spending: its rows can be marked as to be reimbursed, which needs Spending read
  const marking = opened?.claims === true;
  const Marking = marking ? ClaimMarksProvider : Fragment;
  const { db } = useDb();
  const batches = useImportBatches();
  const [filter, setFilter] = useViewState<repo.TransactionFilter>("filter", () => openedFilter(opened));
  // what the rows opened are, in words: said of a list of rows or of imports, which nothing else on the page names
  const [rowsLabel, setRowsLabel] = useViewState<string | null>("rowsLabel", () => {
    const f = openedFilter(opened);
    return f.ids || f.importBatchIds ? (text(opened?.label) ?? null) : null;
  });
  const [rowsTitle, setRowsTitle] = useViewState<string | null>("rowsTitle", () => (openedFilter(opened).ids ? (text(opened?.title) ?? null) : null));
  const [offset, setOffset] = useViewState("offset", 0);
  const [sort, setSort] = useViewState<SortState<repo.TransactionSortKey>>("sort", { by: "tradeDate", dir: "desc" });
  const txns = useTransactions(filter, { limit: PAGE, offset, sort });
  const changeSort = (s: SortState<repo.TransactionSortKey>) => {
    setOffset(0);
    setSort(s);
  };
  const editing = useSavingDialog<Transaction | "new">();

  // each is a decision: the action frees a reported income line the row paid, rebalances a cashless account and rebuilds a
  // reconstruction, as the click always did, and the journal keeps it for a replay
  const create = useDbMutation((db, input: repo.TransactionInput) => perform(db, "txn.create", input));
  const update = useDbMutation((db, a: { id: string; patch: Partial<repo.TransactionInput> }) => perform(db, "txn.update", a));
  const remove = useDbMutation((db, id: string) => perform(db, "txn.delete", { id }));

  const accountById = useMemo(() => new Map((accounts.data ?? []).map((a) => [a.id, a])), [accounts.data]);
  const instrumentById = useMemo(() => new Map((instruments.data ?? []).map((i) => [i.id, i])), [instruments.data]);
  const batchById = useMemo(() => new Map((batches.data ?? []).map((b) => [b.id, b])), [batches.data]);

  const setF = (patch: Partial<repo.TransactionFilter>) => {
    setOffset(0);
    setFilter((p) => ({ ...p, ...patch }));
  };
  const filters = useRef<HTMLDivElement>(null);
  /** A row's link changed what is shown: the filters, which now say so, are brought into view from far down the list. */
  const showFilters = () => requestAnimationFrame(() => filters.current?.scrollIntoView({ block: "nearest" }));
  /** A name clicked in a row: only its rows, within whatever else is chosen. */
  const narrow = (patch: Partial<repo.TransactionFilter>) => {
    setF(patch);
    showFilters();
  };
  /** A row leads to other rows (both sides of its transfer, the import it came with): those rows and nothing else chosen, so that all of them show. */
  const openOnly = (only: Pick<repo.TransactionFilter, "ids" | "importBatchIds">, label: string) => {
    setOffset(0);
    setFilter(only);
    setRowsLabel(label);
    setRowsTitle(null);
    showFilters();
  };

  // an account kept in the filter that is no longer there (it was deleted since) would hide every row behind "All accounts"
  useEffect(() => {
    if (accounts.data && filter.accountId && !accounts.data.some((a) => a.id === filter.accountId)) setFilter((p) => ({ ...p, accountId: undefined }));
  }, [accounts.data, filter.accountId, setFilter]);
  // and an instrument that is no longer there would hide every row with nothing on the page to say why
  useEffect(() => {
    if (instruments.data && filter.instrumentId && !instruments.data.some((i) => i.id === filter.instrumentId)) setFilter((p) => ({ ...p, instrumentId: undefined }));
  }, [instruments.data, filter.instrumentId, setFilter]);

  const rows = txns.data?.rows ?? [];
  // which of the rows on screen are one side of a transfer, and where the other side is
  const shownIds = useMemo(() => (txns.data?.rows ?? []).map((r) => r.id), [txns.data]);
  const otherSides = useQuery({ queryKey: ["transactions", "otherSides", shownIds] as const, queryFn: () => repo.otherSidesOf(db, shownIds), enabled: shownIds.length > 0, placeholderData: keepPreviousData });
  const sidesOf = useMemo(() => {
    const by = new Map<string, repo.OtherSide[]>();
    for (const s of otherSides.data ?? []) by.set(s.txnId, [...(by.get(s.txnId) ?? []), s]);
    return by;
  }, [otherSides.data]);
  const onlyInstrument = filter.instrumentId ? instrumentById.get(filter.instrumentId) : undefined;
  const oneImport = filter.importBatchIds?.length === 1 ? filter.importBatchIds[0] : filter.importBatchId;
  const total = txns.data?.total ?? 0;
  // Deleting the last rows of the final page leaves the offset past the end; pull it back onto the last page.
  useEffect(() => {
    if (txns.data && !txns.isPlaceholderData && total > 0 && offset >= total) setOffset(Math.floor((total - 1) / PAGE) * PAGE);
  }, [txns.data, txns.isPlaceholderData, total, offset]);

  return (
    <Marking>
      {confirmDialog}
      <PageHeader
        title={t("terms.transactions")}
        subtitle={txns.data && !txns.error ? t("transactions.page.count", { count: total, total: quantity(D(total)) }) : undefined}
        actions={
          <Button variant="primary" onClick={() => editing.open("new")} disabled={(accounts.data?.length ?? 0) === 0}>
            {t("transactions.page.add")}
          </Button>
        }
      />

      <div ref={filters} className="mb-3 flex scroll-mt-12 flex-wrap gap-2 [&>*]:w-auto">
        <Select aria-label={t("transactions.filter.account")} value={filter.accountId ?? ""} onChange={(e) => setF({ accountId: e.target.value || undefined })} className="min-w-56 flex-1">
          <option value="">{t("transactions.filter.allAccounts")}</option>
          {(accounts.data ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.institution} · {a.name}
            </option>
          ))}
        </Select>
        <Select aria-label={t("transactions.filter.type")} value={filter.type ?? ""} onChange={(e) => setF({ type: (e.target.value || undefined) as TransactionType | undefined })} className="w-40">
          <option value="">{t("transactions.filter.allTypes")}</option>
          {TRANSACTION_TYPES.map((type) => (
            <option key={type} value={type}>
              {txnTypeLabel(type)}
            </option>
          ))}
        </Select>
        <Input aria-label={t("transactions.filter.fromDate")} type="date" value={filter.from ?? ""} onChange={(e) => setF({ from: e.target.value || undefined })} className="w-40" />
        <Input aria-label={t("transactions.filter.toDate")} type="date" value={filter.to ?? ""} onChange={(e) => setF({ to: e.target.value || undefined })} className="w-40" />
        <Input aria-label={t("transactions.filter.search")} placeholder={t("transactions.filter.searchPlaceholder")} value={filter.search ?? ""} onChange={(e) => setF({ search: e.target.value || undefined })} className="min-w-44 flex-1" />
      </div>

      {filter.ids || filter.importBatchIds ? (
        <div className="mb-3 flex items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400">
          <span>{rowsTitle !== null ? t("transactions.filter.onlyBehind", { title: rowsTitle }) : rowsLabel !== null ? t("transactions.filter.onlyThese", { what: rowsLabel }) : t("transactions.filter.onlySome")}</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setRowsLabel(null);
              setRowsTitle(null);
              setF({ ids: undefined, importBatchIds: undefined });
            }}
          >
            {t("transactions.filter.showAll")}
          </Button>
        </div>
      ) : null}
      {onlyInstrument ? (
        <div className="mb-3 flex items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400">
          <span>{t("transactions.filter.onlyThese", { what: asWritten(onlyInstrument.name) })}</span>
          <Button size="sm" variant="ghost" onClick={() => setF({ instrumentId: undefined })}>
            {t("transactions.filter.allInstruments")}
          </Button>
        </div>
      ) : null}
      {loadGate([txns, accounts, instruments], { failed: t("transactions.page.loadingWhat") }) ?? (rows.length === 0 && txns.isPlaceholderData ? (
        <div className="after-a-wait text-sm text-neutral-500">{t("terms.state.loading")}</div>
      ) : rows.length === 0 ? (
        <EmptyState
          title={t("transactions.page.emptyTitle")}
          hint={(accounts.data?.length ?? 0) === 0 ? t("transactions.page.emptyNoAccounts") : t("transactions.page.empty")}
        />
      ) : (
        // the last page of rows stays until the next one is there, faint only when that takes a while: not at every letter searched
        <div aria-busy={txns.isPlaceholderData} className={`transition-opacity duration-150 ${txns.isPlaceholderData ? "opacity-60 delay-[120ms]" : ""}`}>
          <Table pinned>
            <thead>
              <tr>
                <SortTh col="tradeDate" sort={sort} onSort={changeSort} defaultDir="desc">
                  {t("terms.date")}
                </SortTh>
                <SortTh col="accountId" sort={sort} onSort={changeSort}>
                  {t("terms.account")}
                </SortTh>
                <SortTh col="type" sort={sort} onSort={changeSort}>
                  {t("transactions.table.type")}
                </SortTh>
                <Th className="w-full">{t("transactions.table.instrumentAndNarration")}</Th>
                <Th right className="hidden lg:table-cell">{t("terms.quantity")}</Th>
                <Th right className="hidden lg:table-cell">{t("terms.price")}</Th>
                <SortTh col="amount" sort={sort} onSort={changeSort} right defaultDir="desc">
                  {t("terms.amount")}
                </SortTh>
                <Th />
              </tr>
            </thead>
            <tbody>
              {rows.map((txn) => {
                const a = accountById.get(txn.accountId);
                const i = txn.instrumentId ? instrumentById.get(txn.instrumentId) : undefined;
                const credit = CREDIT_TYPES.has(txn.type);
                const cash = cashDirection(txn);
                const removal = rowAction((id: string) => id === txn.id, [remove]);
                const sides = sidesOf.get(txn.id) ?? [];
                // the other side's account is named when there is one other side, or all of them are in one account
                const far = sides.length > 0 && sides.every((x) => x.otherAccountId === sides[0]!.otherAccountId && x.way === sides[0]!.way) ? accountById.get(sides[0]!.otherAccountId) : undefined;
                // not said of each row where the page shows one import only: the line above the rows says it
                const batch = txn.importBatchId !== null && txn.importBatchId !== oneImport ? batchById.get(txn.importBatchId) : undefined;
                return (
                  <tr key={txn.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                    <Td className="num whitespace-nowrap">{fmtDate(txn.tradeDate)}</Td>
                    <Td className="text-xs text-neutral-600 dark:text-neutral-400">
                      <div className="max-w-36 truncate" title={a ? `${a.institution} · ${a.name}` : undefined}>
                        {!a ? (
                          t("transactions.table.unknownAccount")
                        ) : filter.accountId === a.id ? (
                          <>
                            <span className="hidden lg:inline">{a.institution} · </span>
                            {a.name}
                          </>
                        ) : (
                          <button type="button" className={NAME_LINK} aria-label={t("transactions.row.onlyAccount", { account: asWritten(`${a.institution} · ${a.name}`) })} onClick={() => narrow({ accountId: a.id })}>
                            <span className="hidden lg:inline">{a.institution} · </span>
                            {a.name}
                          </button>
                        )}
                      </div>
                    </Td>
                    <Td>
                      <Badge tone={credit ? "green" : txn.type === "BUY" ? "blue" : "neutral"}>{plugLabel(txn) ?? txnTypeLabel(txn.type)}</Badge>
                    </Td>
                    <Td className="w-full max-w-0">
                      {i &&
                        (filter.instrumentId === i.id ? (
                          <div className="truncate font-medium" title={i.name}>{i.name}</div>
                        ) : (
                          <button type="button" className={`${NAME_LINK} font-medium`} title={i.name} aria-label={t("transactions.row.onlyInstrument", { instrument: asWritten(i.name) })} onClick={() => narrow({ instrumentId: i.id })}>
                            {i.name}
                          </button>
                        ))}
                      {txn.narration && <div className="truncate text-xs text-neutral-500" title={shownNarration(txn)}>{shownNarration(txn)}</div>}
                      {(sides.length > 0 || batch) && (
                        <div className="flex gap-x-3 text-[11px] text-neutral-500">
                          {sides.length > 0 && (
                            <button
                              type="button"
                              className={ROW_LINK}
                              title={t("transactions.row.bothSides")}
                              onClick={() =>
                                openOnly(
                                  { ids: [...new Set([txn.id, ...sides.map((x) => x.otherTxnId)])] },
                                  t("transactions.labels.transfer", { amount: money(txn.amount.abs(), txn.currency), date: txn.tradeDate }),
                                )
                              }
                            >
                              {far
                                ? t(sides[0]!.way === "to" ? "transactions.row.transferTo" : "transactions.row.transferFrom", { account: asWritten(`${far.institution} · ${far.name}`) })
                                : t("transactions.row.transfer")}
                            </button>
                          )}
                          {batch && (
                            <button
                              type="button"
                              className={ROW_LINK}
                              title={t("transactions.row.importRows", { file: asWritten(batch.filename) })}
                              onClick={() => openOnly({ importBatchIds: [batch.id] }, t("transactions.labels.import", { file: asWritten(batch.filename), date: dayOf(batch.importedAt) }))}
                            >
                              {t("transactions.row.fromImport", { file: asWritten(batch.filename), date: dayOf(batch.importedAt) })}
                            </button>
                          )}
                        </div>
                      )}
                      {marking && <ClaimMark txn={txn} />}
                    </Td>
                    <Td right className="hidden whitespace-nowrap lg:table-cell">{fmtQty(txn.quantity)}</Td>
                    <Td right className="hidden whitespace-nowrap lg:table-cell">{fmtPrice(txn.price, txn.currency)}</Td>
                    <Td right className={`whitespace-nowrap ${cash === "in" ? "text-emerald-700 dark:text-emerald-400" : ""}`}>
                      {cash === "none" ? (
                        // a holding moved in or out in kind (or a split, a reward): its cost, and no money moved
                        <span title={t("transactions.table.noMoneyMoved")}>{fmtMoney(txn.amount.abs(), txn.currency)}</span>
                      ) : (
                        <>
                          {cash === "in" ? "+" : "−"}
                          {fmtMoney(txn.amount.abs(), txn.currency)}
                        </>
                      )}
                      {!txn.fees.plus(txn.taxes).isZero() && (
                        <div className="text-[11px] font-normal text-neutral-500">{t("transactions.table.feesAndTax", { amount: fmtMoney(txn.fees.plus(txn.taxes), txn.currency) })}</div>
                      )}
                    </Td>
                    <Td right>
                      {(txn.raw as Record<string, unknown> | null)?.reconstructed ? (
                        // rebuilt from the broker's reports and the feed on every rebuild: not a row to change by hand
                        <span className="whitespace-nowrap text-[11px] text-neutral-500" title={t("transactions.table.rebuiltHint")}>
                          {t("transactions.table.rebuilt")}
                        </span>
                      ) : (
                        <>
                          <div className="flex justify-end gap-1">
                            <Button size="sm" variant="ghost" onClick={() => editing.open(txn)}>
                              {t("transactions.table.edit")}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={t("transactions.table.delete")}
                              disabled={removal.busy}
                              onClick={async () => {
                                if (await ask(t("transactions.table.deleteAsk"), t("terms.actions.delete"))) remove.mutate(txn.id);
                              }}
                            >
                              ✕
                            </Button>
                          </div>
                          <RowError error={removal.error} />
                        </>
                      )}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
          <div className="mt-3 flex items-center justify-between text-xs text-neutral-500">
            <span>
              {t("transactions.table.range", { first: quantity(D(offset + 1)), last: quantity(D(Math.min(offset + PAGE, total))), total: quantity(D(total)) })}
            </span>
            <div className="flex gap-1">
              <Button size="sm" disabled={offset === 0} onClick={() => setOffset(0)} aria-label={t("transactions.table.firstPage")}>
                ⇤
              </Button>
              <Button size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                {t("transactions.table.previous")}
              </Button>
              <Button size="sm" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
                {t("transactions.table.next")}
              </Button>
              <Button size="sm" disabled={offset + PAGE >= total} onClick={() => setOffset(Math.floor((total - 1) / PAGE) * PAGE)} aria-label={t("transactions.table.lastPage")}>
                ⇥
              </Button>
            </div>
          </div>
        </div>
      ))}

      <Dialog open={editing.target !== null} onClose={editing.close} busy={editing.busy} title={editing.target === "new" ? t("transactions.page.newTitle") : t("transactions.page.editTitle")} width="max-w-2xl">
        {editing.target !== null && (
          <TransactionForm
            key={editing.target === "new" ? "new" : editing.target.id}
            initial={editing.target === "new" ? undefined : editing.target}
            accounts={accounts.data ?? []}
            instruments={instruments.data ?? []}
            pending={editing.busy}
            error={editing.error}
            onCancel={editing.close}
            onSubmit={(input) => {
              const target = editing.target;
              if (target !== null) editing.save<unknown>(() => (target === "new" ? create.mutateAsync(input) : update.mutateAsync({ id: target.id, patch: input })));
            }}
          />
        )}
      </Dialog>
    </Marking>
  );
}
