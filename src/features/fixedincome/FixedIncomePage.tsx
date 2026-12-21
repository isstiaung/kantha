import { useMemo, useState } from "react";
import { today, daysBetween } from "@/core/model/dates";
import { Badge, Button, Dialog, EmptyState, loadGate, PageHeader, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney, fmtPct, fmtQty } from "@/ui/format";
import { KIND_LABELS } from "@/ui/labels";
import { FixedIncomeForm, type FixedIncomeFormOutput } from "./FixedIncomeForm";
import { useCreateFixedIncome, useFixedIncomeHoldings, useUpdateFixedIncome, type FixedIncomeHolding } from "./hooks";
import { DepositsFound } from "./DepositsFound";
import { conventionSummary, rateAssumed, renewalSummary } from "./labels";
import { isAssumed } from "@/core/fixedincome";
import { fixedIncomeTotals } from "@/core/fixedincome/principal";

/** "(assumed)" after a value no bank figure gave: shown so it can be checked and edited. */
function Assumed({ show }: { show: boolean }) {
  return show ? <span className="text-amber-700 dark:text-amber-400"> (assumed)</span> : null;
}

const STATUS_TONE: Record<FixedIncomeHolding["status"], "green" | "amber" | "neutral" | "blue"> = { active: "green", matured: "amber", upcoming: "blue", closed: "neutral" };
const STATUS_LABEL: Record<FixedIncomeHolding["status"], string> = { active: "Active", matured: "Matured", upcoming: "Starts later", closed: "Closed" };

function NextEventCell({ h }: { h: FixedIncomeHolding }) {
  if (!h.nextEvent) return <span className="text-neutral-400">—</span>;
  const e = h.nextEvent;
  const days = daysBetween(today(), e.date);
  const label = e.kind === "maturity" ? "Maturity" : e.kind === "coupon" ? "Coupon" : "Payout";
  const amount = e.amountPerUnit.times(h.quantity);
  return (
    <div className="flex flex-col">
      <span className="whitespace-nowrap">
        {label} {fmtDate(e.date)}
      </span>
      <span className="text-[11px] text-neutral-500">
        {days === 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`} · {fmtMoney(amount, h.instrument.currency, 0)}
      </span>
    </div>
  );
}

export function FixedIncomePage() {
  const data = useFixedIncomeHoldings();
  const create = useCreateFixedIncome();
  const update = useUpdateFixedIncome();
  const [editing, setEditing] = useState<FixedIncomeHolding | "new" | null>(null);
  const [showClosed, setShowClosed] = useState(false);

  const holdings = data.data?.holdings ?? [];
  const accounts = data.data?.accounts ?? [];
  const rows = useMemo(() => holdings.filter((h) => showClosed || h.status !== "closed"), [holdings, showClosed]);
  // added up in core: principal is what was paid in so far; one line per currency; a holding with no value today is left out
  const totals = useMemo(() => fixedIncomeTotals(holdings.map((h) => ({ currency: h.instrument.currency, status: h.status, principal: h.principalPaid, valueToday: h.valueToday }))), [holdings]);

  function submit(out: FixedIncomeFormOutput) {
    if (editing === "new") {
      create.mutate(
        {
          accountId: out.accountId,
          name: out.name,
          terms: out.terms,
          isin: out.isin,
          units: out.units,
          booking: out.booking,
          notes: out.notes,
        },
        { onSuccess: () => setEditing(null) },
      );
    } else if (editing) {
      update.mutate({ instrumentId: editing.instrument.id, name: out.name, isin: out.isin, terms: out.terms, notes: out.notes }, { onSuccess: () => setEditing(null) });
    }
  }

  return (
    <>
      <PageHeader
        title="Fixed income"
        subtitle="FDs, bonds and SDIs valued by accrual from their terms."
        actions={
          <>
            <Button onClick={() => setShowClosed((v) => !v)}>{showClosed ? "Hide closed" : "Show closed"}</Button>
            <Button variant="primary" onClick={() => setEditing("new")}>
              + FD or bond
            </Button>
          </>
        }
      />
      {totals.count > 0 && (
        <div className="mb-4 flex flex-wrap gap-6 text-sm">
          <div>
            <div className="text-xs text-neutral-500">Live holdings</div>
            <div className="num font-medium">{totals.count}</div>
          </div>
          <div>
            <div className="text-xs text-neutral-500" title="What was paid in so far: a bond's cost, an RD's instalments paid, a deposit's principal">Principal</div>
            {totals.byCurrency.map((t) => (
              <div key={t.currency} className="num font-medium">
                {fmtMoney(t.principal, t.currency)}
              </div>
            ))}
          </div>
          <div>
            <div className="text-xs text-neutral-500">Accrued value today</div>
            {totals.byCurrency.map((t) => (
              <div key={t.currency} className="num font-medium">
                {fmtMoney(t.value, t.currency)}
              </div>
            ))}
          </div>
          <div>
            <div className="text-xs text-neutral-500">Accrued interest</div>
            {totals.byCurrency.map((t) => (
              <div key={t.currency} className="num font-medium">
                {fmtMoney(t.interest, t.currency)}
              </div>
            ))}
          </div>
          {totals.left > 0 && (
            <div className="self-end text-xs text-amber-700 dark:text-amber-400">
              {totals.left} holding{totals.left === 1 ? "" : "s"} with incomplete terms {totals.left === 1 ? "is" : "are"} left out of these totals
            </div>
          )}
        </div>
      )}
      <DepositsFound />
      {loadGate([data], "the fixed-income holdings") ?? (rows.length === 0 ? (
        <EmptyState
          title={holdings.length === 0 ? "No fixed-income holdings yet" : "Nothing live"}
          hint="Add an FD or bond by hand, or import a Stable Money / Wint Wealth holdings export. The accrual engine values it daily until maturity."
          action={<Button onClick={() => setEditing("new")}>Add your first FD</Button>}
        />
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Holding</Th>
              <Th>Kind</Th>
              <Th>Account</Th>
              <Th right>Principal</Th>
              <Th right>Rate</Th>
              <Th>Start</Th>
              <Th>Maturity</Th>
              <Th right>Value today</Th>
              <Th>Next event</Th>
              <Th>Status</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map((h) => (
              <tr key={h.instrument.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td>
                  <div className="font-medium">{h.instrument.name}</div>
                  <div className="text-[11px] text-neutral-500">
                    {h.terms?.issuer ?? h.instrument.symbol ?? ""}
                    {h.terms?.platform ? ` · ${h.terms.platform}` : ""}
                    {h.terms?.kind === "bond" && !h.quantity.isZero() ? ` · ${fmtQty(h.quantity, 4)} units` : ""}
                  </div>
                </Td>
                <Td className="whitespace-nowrap">{KIND_LABELS[h.instrument.kind]}</Td>
                <Td className="whitespace-nowrap">{h.account ? `${h.account.institution} · ${h.account.name}` : "—"}</Td>
                <Td right>{h.status === "closed" ? <span className="text-neutral-400">—</span> : fmtMoney(h.principalPaid, h.instrument.currency, 0)}</Td>
                <Td right>
                  {h.terms ? fmtPct(h.terms.rate.toNumber(), 2) : "—"}
                  {h.terms && <Assumed show={rateAssumed(h.terms)} />}
                  {h.terms?.kind === "fd" && h.terms.payout !== "cumulative" && h.terms.payout !== "at_maturity" && <div className="text-[11px] text-neutral-500">{h.terms.payout.replace("_", "-")} payout</div>}
                  {h.terms?.kind === "bond" && h.terms.couponRate && <div className="text-[11px] text-neutral-500">{fmtPct(h.terms.couponRate.toNumber(), 2)} coupon</div>}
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
                  {h.valueToday ? fmtMoney(h.valueToday, h.instrument.currency) : <Badge tone="amber">terms incomplete</Badge>}
                  {h.atMaturity && h.status === "active" && <div className="text-[11px] text-neutral-500">{fmtMoney(h.atMaturity, h.instrument.currency, 0)} at maturity</div>}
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
                  <Badge tone={STATUS_TONE[h.status]}>{STATUS_LABEL[h.status]}</Badge>
                </Td>
                <Td right>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(h)}>
                    Edit
                  </Button>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      ))}

      <Dialog open={editing !== null} onClose={() => setEditing(null)} title={editing === "new" ? "New FD or bond" : "Edit terms"} width="max-w-3xl">
        {editing !== null && (
          <FixedIncomeForm
            key={editing === "new" ? "new" : editing.instrument.id}
            initial={editing === "new" ? undefined : editing}
            accounts={accounts}
            pending={create.isPending || update.isPending}
            error={create.error ?? update.error}
            onCancel={() => setEditing(null)}
            onSubmit={submit}
          />
        )}
      </Dialog>
    </>
  );
}
