import { useMemo } from "react";
import { today, daysBetween } from "@/core/model/dates";
import { Badge, Button, Dialog, EmptyState, loadGate, PageHeader, Table, Td, Th, LongName } from "@/ui/primitives";
import { fmtDate, fmtMoney, fmtPct } from "@/ui/format";
import { KIND_LABELS } from "@/ui/labels";
import { FixedIncomeForm, type FixedIncomeFormOutput } from "./FixedIncomeForm";
import { useCreateFixedIncome, useFixedIncomeHoldings, useUpdateFixedIncome, type FixedIncomeHolding } from "./hooks";
import { DepositsFound } from "./DepositsFound";
import { conventionSummary, rateAssumed, renewalSummary } from "./labels";
import { isAssumed, isRunning } from "@/core/fixedincome";
import { PaidOutDialog, type MaturedHolding } from "./PaidOutDialog";
import { fixedIncomeTotals } from "@/core/fixedincome/principal";
import { useSavingDialog } from "@/ui/savingDialog";
import { t, type StringKey } from "@/strings";
import { quantity } from "@/strings/format";
import { useViewState } from "@/app/viewState";
import { useFocusRow } from "@/app/focusRow";
import { ToTransactions } from "@/features/accounts/ToTransactions";

/** "(estimated)" after a value no bank figure gave: shown so it can be checked and edited. */
function Assumed({ show }: { show: boolean }) {
  return show ? <span className="text-amber-700 dark:text-amber-400"> {t("fixedincome.table.estimated")}</span> : null;
}

const STATUS_TONE: Record<FixedIncomeHolding["status"], "green" | "amber" | "neutral" | "blue"> = { running: "green", part_repaid: "green", matured_unpaid: "amber", upcoming: "blue", closed: "neutral" };
const STATUS_KEY: Record<FixedIncomeHolding["status"], StringKey> = { running: "fixedincome.status.running", part_repaid: "fixedincome.status.part_repaid", matured_unpaid: "fixedincome.status.matured_unpaid", upcoming: "fixedincome.status.upcoming", closed: "fixedincome.status.closed" };
/** How often a deposit pays its interest out, for one that does. */
const PAID_OUT_KEY: Partial<Record<string, StringKey>> = {
  monthly: "fixedincome.paidOut.monthly",
  quarterly: "fixedincome.paidOut.quarterly",
  half_yearly: "fixedincome.paidOut.half_yearly",
  yearly: "fixedincome.paidOut.yearly",
};

function NextEventCell({ h }: { h: FixedIncomeHolding }) {
  if (!h.nextEvent) return <span className="text-neutral-400">—</span>;
  const e = h.nextEvent;
  const days = daysBetween(today(), e.date);
  const date = e.date;
  const label = e.kind === "maturity" ? t("fixedincome.nextEvent.maturity", { date }) : e.kind === "coupon" ? t("fixedincome.nextEvent.coupon", { date }) : t("fixedincome.nextEvent.interest", { date });
  const amount = e.amountPerUnit.times(h.quantity);
  return (
    <div className="flex flex-col">
      <span className="whitespace-nowrap">{label}</span>
      <span className="text-[11px] text-neutral-500">
        {t("fixedincome.nextEvent.inDays", { count: days })} · {fmtMoney(amount, h.instrument.currency, 0)}
      </span>
    </div>
  );
}

export function FixedIncomePage() {
  const data = useFixedIncomeHoldings();
  const create = useCreateFixedIncome();
  const update = useUpdateFixedIncome();
  const editing = useSavingDialog<FixedIncomeHolding | "new">();
  const [showClosed, setShowClosed] = useViewState("showClosed", false);
  const paidOut = useSavingDialog<MaturedHolding>();

  const holdings = data.data?.holdings ?? [];
  const accounts = data.data?.accounts ?? [];
  // the holding another page's item is about: shown though it is closed
  const focus = useFocusRow();
  const rows = useMemo(() => holdings.filter((h) => showClosed || h.status !== "closed" || h.instrument.id === focus.asked), [holdings, showClosed, focus.asked]);
  // added up in core: principal is what was paid in so far; one line per currency; a holding with no value today is left out
  const totals = useMemo(() => fixedIncomeTotals(holdings.map((h) => ({ currency: h.instrument.currency, status: h.status, principal: h.principalPaid, valueToday: h.valueToday }))), [holdings]);

  function submit(out: FixedIncomeFormOutput) {
    const target = editing.target;
    if (target === "new") {
      editing.save(() =>
        create.mutateAsync({
          accountId: out.accountId,
          name: out.name,
          terms: out.terms,
          isin: out.isin,
          units: out.units,
          booking: out.booking,
          notes: out.notes,
        }),
      );
    } else if (target) {
      editing.save(() => update.mutateAsync({ instrumentId: target.instrument.id, name: out.name, isin: out.isin, terms: out.terms, notes: out.notes }));
    }
  }

  return (
    <>
      <PageHeader
        title={t("fixedincome.page.title")}
        subtitle={t("fixedincome.page.subtitle")}
        actions={
          <>
            <Button onClick={() => setShowClosed((v) => !v)}>{showClosed ? t("fixedincome.page.hideClosed") : t("fixedincome.page.showClosed")}</Button>
            <Button variant="primary" onClick={() => editing.open("new")}>
              {t("fixedincome.page.add")}
            </Button>
          </>
        }
      />
      {totals.count > 0 && (
        <div className="mb-4 flex flex-wrap gap-6 text-sm">
          <div>
            <div className="text-xs text-neutral-500">{t("fixedincome.totals.open")}</div>
            <div className="num font-medium">{totals.count}</div>
          </div>
          <div>
            <div className="text-xs text-neutral-500" title={t("fixedincome.totals.paidInHint")}>{t("fixedincome.totals.paidIn")}</div>
            {totals.byCurrency.map((row) => (
              <div key={row.currency} className="num font-medium">
                {fmtMoney(row.principal, row.currency)}
              </div>
            ))}
          </div>
          <div>
            <div className="text-xs text-neutral-500" title={t("fixedincome.totals.valueTodayHint")}>{t("terms.valueToday")}</div>
            {totals.byCurrency.map((row) => (
              <div key={row.currency} className="num font-medium">
                {fmtMoney(row.value, row.currency)}
              </div>
            ))}
          </div>
          <div>
            <div className="text-xs text-neutral-500">{t("fixedincome.totals.accruedInterest")}</div>
            {totals.byCurrency.map((row) => (
              <div key={row.currency} className="num font-medium">
                {fmtMoney(row.interest, row.currency)}
              </div>
            ))}
          </div>
          {totals.left > 0 && (
            <div className="self-end text-xs text-amber-700 dark:text-amber-400">
              {t("fixedincome.totals.leftOut", { count: totals.left })}
            </div>
          )}
        </div>
      )}
      <DepositsFound />
      {loadGate([data], { failed: t("fixedincome.page.loadingWhat") }) ?? (rows.length === 0 ? (
        <EmptyState
          title={holdings.length === 0 ? t("fixedincome.page.empty") : t("fixedincome.page.noneOpen")}
          hint={t("fixedincome.page.emptyHint")}
          action={<Button onClick={() => editing.open("new")}>{t("fixedincome.page.add")}</Button>}
        />
      ) : (
        <Table pinned>
          <thead>
            <tr>
              <Th>{t("terms.holding")}</Th>
              <Th>{t("fixedincome.table.kind")}</Th>
              <Th>{t("terms.account")}</Th>
              <Th right>{t("fixedincome.table.paidIn")}</Th>
              <Th right>{t("fixedincome.table.interestRate")}</Th>
              <Th>{t("fixedincome.table.start")}</Th>
              <Th>{t("fixedincome.table.maturity")}</Th>
              <Th right>{t("terms.valueToday")}</Th>
              <Th>{t("fixedincome.table.nextEvent")}</Th>
              <Th>{t("fixedincome.table.status")}</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map((h) => (
              <tr key={h.instrument.id} {...focus.row(h.instrument.id, "hover:bg-neutral-50 dark:hover:bg-neutral-900/60")}>
                <Td>
                  <ToTransactions rows={{ instrumentId: h.instrument.id }} name={h.instrument.name} long className="font-medium" />
                  <div className="text-[11px] text-neutral-500">
                    {h.terms?.issuer ?? h.instrument.symbol ?? ""}
                    {h.terms?.platform ? ` · ${h.terms.platform}` : ""}
                    {h.terms?.kind === "bond" && !h.quantity.isZero() ? ` · ${t("fixedincome.table.units", { count: h.quantity.toNumber(), units: quantity(h.quantity, 4) })}` : ""}
                  </div>
                </Td>
                <Td className="whitespace-nowrap">{KIND_LABELS[h.instrument.kind]}</Td>
                <Td>
                  {h.account ? <ToTransactions rows={{ accountId: h.account.id }} name={`${h.account.institution} · ${h.account.name}`} long /> : <LongName text={t("terms.format.none")} />}
                </Td>
                <Td right>{h.status === "closed" ? <span className="text-neutral-400">—</span> : fmtMoney(h.principalPaid, h.instrument.currency, 0)}</Td>
                <Td right>
                  {h.terms ? fmtPct(h.terms.rate.toNumber(), 2) : "—"}
                  {h.terms && <Assumed show={rateAssumed(h.terms)} />}
                  {h.terms?.kind === "fd" && PAID_OUT_KEY[h.terms.payout] && <div className="text-[11px] text-neutral-500">{t(PAID_OUT_KEY[h.terms.payout]!)}</div>}
                  {h.terms?.kind === "bond" && h.terms.couponRate && <div className="text-[11px] text-neutral-500">{t("fixedincome.table.coupon", { rate: fmtPct(h.terms.couponRate.toNumber(), 2) })}</div>}
                  {h.terms && h.terms.kind !== "bond" && (
                    <div className="text-[11px] text-neutral-500" title={conventionSummary(h.terms).basis}>
                      {conventionSummary(h.terms).text}
                      <Assumed show={conventionSummary(h.terms).assumed} />
                    </div>
                  )}
                </Td>
                <Td className="num whitespace-nowrap">{fmtDate(h.terms?.startDate)}</Td>
                <Td className="num whitespace-nowrap">
                  {fmtDate(h.terms?.maturityDate)}
                  {h.terms && <Assumed show={isAssumed(h.terms, "maturityDate")} />}
                  {h.terms && renewalSummary(h.terms) && (
                    <div className="text-[11px] text-neutral-500">
                      {renewalSummary(h.terms)!.text}
                      <Assumed show={renewalSummary(h.terms)!.assumed} />
                    </div>
                  )}
                </Td>
                <Td right>
                  {h.valueToday ? fmtMoney(h.valueToday, h.instrument.currency) : <Badge tone="amber">{t("fixedincome.table.termsIncomplete")}</Badge>}
                  {h.atMaturity && isRunning(h.status) && <div className="text-[11px] text-neutral-500">{t("fixedincome.table.atMaturity", { amount: fmtMoney(h.atMaturity, h.instrument.currency, 0) })}</div>}
                  {h.checks.map((c) => (
                    <div key={c.kind} className="max-w-xs text-left text-[11px] text-amber-700 dark:text-amber-400">
                      {c.message}
                    </div>
                  ))}
                </Td>
                <Td>
                  <NextEventCell h={h} />
                </Td>
                <Td>
                  <Badge tone={STATUS_TONE[h.status]}>{t(STATUS_KEY[h.status])}</Badge>
                </Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    {h.status === "matured_unpaid" && h.account && (
                      <Button size="sm" onClick={() => paidOut.open({ instrumentId: h.instrument.id, accountId: h.account!.id })}>
                        {t("fixedincome.matured.button")}
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => editing.open(h)}>
                      {t("fixedincome.table.edit")}
                    </Button>
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      ))}

      <PaidOutDialog dialog={paidOut} />
      <Dialog open={editing.target !== null} onClose={editing.close} busy={editing.busy} title={editing.target === "new" ? t("fixedincome.page.titleNew") : t("fixedincome.page.titleEdit")} width="max-w-3xl">
        {editing.target !== null && (
          <FixedIncomeForm
            key={editing.target === "new" ? "new" : editing.target.instrument.id}
            initial={editing.target === "new" ? undefined : editing.target}
            accounts={accounts}
            pending={editing.busy}
            error={editing.error}
            onCancel={editing.close}
            onSubmit={submit}
          />
        )}
      </Dialog>
    </>
  );
}
