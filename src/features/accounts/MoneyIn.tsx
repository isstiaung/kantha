import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { useDb } from "@/app/DbProvider";
import { useEngineInput } from "@/app/queries";
import {
  allTransferLinks,
  CREDIT_BUCKET_LABELS,
  CREDIT_BUCKETS,
  CREDIT_PERIOD_LABELS,
  CREDIT_PERIODS,
  creditPeriodDates,
  creditsByAccount,
  NOT_COUNTED_KINDS,
  NOT_COUNTED_LABELS,
  type CreditGroup,
  type CreditPeriod,
} from "@/core/credits";
import { today } from "@/core/model/dates";
import { Input, loadGate, Select, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney } from "@/ui/format";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";

/** Money that came into each bank account in a period, by kind; each figure opens its rows on the Transactions page. */
export function MoneyIn() {
  const { db } = useDb();
  const navigate = useNavigate();
  const input = useEngineInput();
  // any change to the ledger invalidates every query (useDbMutation), this one with it
  const links = useQuery({ queryKey: ["credits", "transferLinks"] as const, queryFn: () => allTransferLinks(db) });
  const [period, setPeriod] = useState<CreditPeriod>("fy");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");

  const range = period === "custom" ? (customFrom && customTo && customFrom <= customTo ? { from: customFrom, to: customTo } : null) : creditPeriodDates(period, today());
  const from = range?.from ?? null;
  const to = range?.to ?? null;
  const credits = useMemo(
    () => (input.data && links.data && from && to ? creditsByAccount({ accounts: input.data.accounts, transactions: input.data.transactions, links: links.data, from, to }) : null),
    [input.data, links.data, from, to],
  );
  const accountById = useMemo(() => new Map((input.data?.accounts ?? []).map((a) => [a.id, a])), [input.data]);
  const periodText = from && to ? `${fmtDate(from)} to ${fmtDate(to)}` : "";

  const open = (group: CreditGroup, what: string, accountId: string) => {
    const a = accountById.get(accountId);
    const state: TransactionsRowsState = { ids: group.txnIds, label: `${what} · ${a ? `${a.institution} · ${a.name}` : "?"} · ${periodText}`, accountId, from: from ?? undefined, to: to ?? undefined };
    navigate("/transactions", { state });
  };
  const figure = (group: CreditGroup, currency: string, what: string, accountId: string, strong = false) =>
    group.txnIds.length === 0 ? (
      <span className="text-neutral-400">—</span>
    ) : (
      <button
        type="button"
        className={`num underline decoration-neutral-300 underline-offset-2 hover:decoration-current ${strong ? "font-medium" : ""}`}
        title={`Show the ${group.txnIds.length} row${group.txnIds.length === 1 ? "" : "s"}`}
        onClick={() => open(group, what, accountId)}
      >
        {fmtMoney(group.total, currency)}
      </button>
    );

  return (
    <section className="mt-8">
      <div className="mb-2 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">Money in</h2>
          <p className="text-xs text-neutral-500">Money that came into each bank account{periodText ? `, ${periodText}` : ""}, by kind. Interest or a dividend the bank took back is taken off its column. Click a figure to see its rows.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 [&>*]:w-auto">
          <Select aria-label="Period" value={period} onChange={(e) => setPeriod(e.target.value as CreditPeriod)} className="w-48">
            {CREDIT_PERIODS.map((p) => (
              <option key={p} value={p}>
                {CREDIT_PERIOD_LABELS[p]}
              </option>
            ))}
          </Select>
          {period === "custom" && (
            <>
              <Input aria-label="From date" type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="w-40" />
              <Input aria-label="To date" type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="w-40" />
            </>
          )}
        </div>
      </div>
      {period === "custom" && !range ? (
        <p className="text-xs text-neutral-500">{customFrom && customTo ? "The start date is after the end date." : "Pick a start and an end date."}</p>
      ) : (
        loadGate([input, links], "the money in") ??
        (credits === null || credits.length === 0 ? (
          <p className="text-xs text-neutral-500">No bank accounts yet.</p>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Bank account</Th>
                {CREDIT_BUCKETS.map((b) => (
                  <Th key={b} right>
                    {CREDIT_BUCKET_LABELS[b]}
                  </Th>
                ))}
                <Th right>Total</Th>
              </tr>
            </thead>
            <tbody>
              {credits.map((e) => {
                const a = accountById.get(e.accountId)!;
                const skipped = NOT_COUNTED_KINDS.filter((k) => e.notCounted[k].txnIds.length > 0);
                return (
                  <tr key={`${e.accountId}|${e.currency}`} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                    <Td>
                      <span className="text-neutral-500">{a.institution} · </span>
                      <span className="font-medium">{a.name}</span>
                      {e.currency !== a.currency && <span className="text-xs text-neutral-500"> ({e.currency} rows)</span>}
                    </Td>
                    {CREDIT_BUCKETS.map((b) => (
                      <Td key={b} right>
                        {figure(e.buckets[b], e.currency, CREDIT_BUCKET_LABELS[b], e.accountId)}
                      </Td>
                    ))}
                    <Td right>
                      {figure({ total: e.total, txnIds: e.txnIds }, e.currency, "Money in", e.accountId, true)}
                      {skipped.map((k) => {
                        const g = e.notCounted[k];
                        const n = g.txnIds.length;
                        const what = NOT_COUNTED_LABELS[k][n === 1 ? 0 : 1];
                        return (
                          <div key={k} className="text-[11px] text-neutral-500">
                            Not counted:{" "}
                            <button type="button" className="underline decoration-neutral-300 underline-offset-2 hover:decoration-current" onClick={() => open(g, `Not counted: ${NOT_COUNTED_LABELS[k][1]}`, e.accountId)}>
                              {n} {what}, {fmtMoney(g.total, e.currency)}
                            </button>
                          </div>
                        );
                      })}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        ))
      )}
    </section>
  );
}
