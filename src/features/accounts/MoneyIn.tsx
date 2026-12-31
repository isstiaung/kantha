import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { useDb } from "@/app/DbProvider";
import { useEngineInput } from "@/app/queries";
import {
  allTransferLinks,
  CREDIT_BUCKETS,
  CREDIT_PERIODS,
  creditBucketLabel,
  creditPeriodDates,
  creditPeriodLabel,
  creditsByAccount,
  NOT_COUNTED_KINDS,
  type CreditGroup,
  type CreditPeriod,
  type NotCountedKind,
} from "@/core/credits";
import { today } from "@/core/model/dates";
import { t, type StringKey } from "@/strings";
import { days, money } from "@/strings/format";
import { Input, loadGate, Select, Table, Td, Th } from "@/ui/primitives";
import { fmtMoney } from "@/ui/format";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";
import { useViewState } from "@/app/viewState";

/** Credits left out of the total, by kind: the line that says how many and how much (it opens them), and what their list is called. */
const NOT_COUNTED_FIGURE: Record<NotCountedKind, StringKey> = { balances: "accounts.moneyIn.notCounted.balances", reversals: "accounts.moneyIn.notCounted.reversals" };
const NOT_COUNTED_LIST: Record<NotCountedKind, StringKey> = { balances: "accounts.moneyIn.notCountedList.balances", reversals: "accounts.moneyIn.notCountedList.reversals" };

/** Money that came into each bank account in a period, by kind; each figure opens its rows on the Transactions page. */
export function MoneyIn() {
  const { db } = useDb();
  const navigate = useNavigate();
  const input = useEngineInput();
  // any change to the ledger invalidates every query (useDbMutation), this one with it
  const links = useQuery({ queryKey: ["credits", "transferLinks"] as const, queryFn: () => allTransferLinks(db) });
  const [period, setPeriod] = useViewState<CreditPeriod>("moneyIn.period", "fy");
  const [customFrom, setCustomFrom] = useViewState("moneyIn.from", "");
  const [customTo, setCustomTo] = useViewState("moneyIn.to", "");

  const range = period === "custom" ? (customFrom && customTo && customFrom <= customTo ? { from: customFrom, to: customTo } : null) : creditPeriodDates(period, today());
  const from = range?.from ?? null;
  const to = range?.to ?? null;
  const credits = useMemo(
    () => (input.data && links.data && from && to ? creditsByAccount({ accounts: input.data.accounts, transactions: input.data.transactions, links: links.data, from, to }) : null),
    [input.data, links.data, from, to],
  );
  const accountById = useMemo(() => new Map((input.data?.accounts ?? []).map((a) => [a.id, a])), [input.data]);
  const periodText = from && to ? days(from, to) : "";

  const open = (group: CreditGroup, what: string, accountId: string) => {
    const a = accountById.get(accountId);
    const state: TransactionsRowsState = { ids: group.txnIds, label: t("accounts.moneyIn.openLabel", { what, account: a ? `${a.institution} · ${a.name}` : t("accounts.moneyIn.unknownAccount"), period: periodText }), accountId, from: from ?? undefined, to: to ?? undefined };
    navigate("/transactions", { state });
  };
  const figure = (group: CreditGroup, currency: string, what: string, accountId: string, strong = false) =>
    group.txnIds.length === 0 ? (
      <span className="text-neutral-400">{t("terms.format.none")}</span>
    ) : (
      <button
        type="button"
        className={`num underline decoration-neutral-300 underline-offset-2 hover:decoration-current ${strong ? "font-medium" : ""}`}
        title={t("accounts.moneyIn.show", { count: group.txnIds.length })}
        onClick={() => open(group, what, accountId)}
      >
        {fmtMoney(group.total, currency)}
      </button>
    );

  return (
    <section className="mt-8">
      <div className="mb-2 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">{t("accounts.moneyIn.title")}</h2>
          <p className="text-xs text-neutral-500">{from && to ? t("accounts.moneyIn.introPeriod", { from, to }) : t("accounts.moneyIn.intro")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 [&>*]:w-auto">
          <Select aria-label={t("terms.period")} value={period} onChange={(e) => setPeriod(e.target.value as CreditPeriod)} className="w-48">
            {CREDIT_PERIODS.map((p) => (
              <option key={p} value={p}>
                {creditPeriodLabel(p)}
              </option>
            ))}
          </Select>
          {period === "custom" && (
            <>
              <Input aria-label={t("accounts.moneyIn.fromDate")} type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="w-40" />
              <Input aria-label={t("accounts.moneyIn.toDate")} type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="w-40" />
            </>
          )}
        </div>
      </div>
      {period === "custom" && !range ? (
        <p className="text-xs text-neutral-500">{customFrom && customTo ? t("accounts.moneyIn.startAfterEnd") : t("accounts.moneyIn.chooseDates")}</p>
      ) : (
        loadGate([input, links], { failed: t("accounts.moneyIn.loadFailed") }) ??
        (credits === null || credits.length === 0 ? (
          <p className="text-xs text-neutral-500">{t("accounts.moneyIn.noBankAccounts")}</p>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>{t("accounts.moneyIn.bankAccount")}</Th>
                {CREDIT_BUCKETS.map((b) => (
                  <Th key={b} right>
                    {creditBucketLabel(b)}
                  </Th>
                ))}
                <Th right>{t("terms.total")}</Th>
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
                      {e.currency !== a.currency && <span className="text-xs text-neutral-500"> {t("accounts.moneyIn.otherCurrency", { currency: e.currency })}</span>}
                    </Td>
                    {CREDIT_BUCKETS.map((b) => (
                      <Td key={b} right>
                        {figure(e.buckets[b], e.currency, creditBucketLabel(b), e.accountId)}
                      </Td>
                    ))}
                    <Td right>
                      {figure({ total: e.total, txnIds: e.txnIds }, e.currency, t("accounts.moneyIn.title"), e.accountId, true)}
                      {skipped.map((k) => {
                        const g = e.notCounted[k];
                        return (
                          <div key={k} className="text-[11px] text-neutral-500">
                            <button type="button" className="underline decoration-neutral-300 underline-offset-2 hover:decoration-current" onClick={() => open(g, t(NOT_COUNTED_LIST[k]), e.accountId)}>
                              {t(NOT_COUNTED_FIGURE[k], { count: g.txnIds.length, amount: money(g.total, e.currency) })}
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
