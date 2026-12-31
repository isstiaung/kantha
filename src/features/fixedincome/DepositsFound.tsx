// "Deposits found in statements": FDs and RDs reconstructed from bank narrations, offered for
// adoption as holdings. Lives on the Fixed income page above the holdings table.

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { readAgain, useAccounts } from "@/app/queries";
import { D } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { perform } from "@/core/decisions";
import {
  addMonths,
  adoptDefaults,
  adoptRequest,
  checkAdoptFields,
  depositChecks,
  depositsToAdd,
  depositTerm,
  ignoredDeposits,
  impliedRate,
  renewalPartner,
  scanDepositsDetailed,
  scanUnassignedInterest,
  type AdoptAllResult,
  type AdoptFields,
  type AdoptRequest,
  type DepositCandidate,
  type OrphanClosure,
} from "@/core/fixedincome";
import { Badge, Button, Card, Checkbox, Dialog, ErrorText, Field, Input, Table, Td, Th, NAME_MAX } from "@/ui/primitives";
import { useConfirm } from "@/ui/confirm";
import { fmtDate, fmtMoney, fmtPct } from "@/ui/format";
import { useSavingDialog } from "@/ui/savingDialog";
import { t } from "@/strings";
import { money } from "@/strings/format";
import { termText } from "./labels";
import { useViewState } from "@/app/viewState";
import { ToTransactions } from "@/features/accounts/ToTransactions";

/** "FD" or "RD", as a bank calls a fixed or a recurring deposit. */
const kindShort = (kind: DepositCandidate["kind"]): string => (kind === "rd" ? t("fixedincome.found.rd") : t("fixedincome.found.fd"));
/** The currency a found FD or RD is in: that of the transactions that opened it, or closed it. */
const currencyOf = (c: DepositCandidate): string => c.bookings[0]?.currency ?? "INR";
const closureCurrency = (o: OrphanClosure): string => o.principalCredits[0]?.currency ?? "INR";

const KEY = ["deposits", "candidates"];

function useCandidates() {
  const { db } = useDb();
  return useQuery({
    queryKey: KEY,
    queryFn: async () => {
      const txns = await repo.allTransactions(db);
      const ignored = await ignoredDeposits(db);
      const unassigned = scanUnassignedInterest(txns);
      const instruments = await repo.listInstruments(db);
      const scan = scanDepositsDetailed(txns, instruments);
      // added RDs whose ledger misses instalments their schedule says were paid
      const asOf = today();
      const checks = instruments.filter((i) => i.kind === "fd").flatMap((i) => depositChecks(i, txns.filter((t) => t.instrumentId === i.id), asOf)).filter((c) => c.kind === "rd_instalments_missing");
      return { candidates: scan.candidates, orphans: scan.orphans, ignored, checks, unassigned: { count: unassigned.length, total: unassigned.reduce((s, t) => s.plus(t.amount), D(0)), currency: unassigned[0]?.currency ?? "INR" } };
    },
  });
}

export function DepositsFound() {
  const { db } = useDb();
  const qc = useQueryClient();
  const accounts = useAccounts();
  const data = useCandidates();
  const [showIgnored, setShowIgnored] = useViewState("found.showIgnored", false);
  const [showAdopted, setShowAdopted] = useViewState("found.showAdopted", false);
  const adding = useSavingDialog<DepositCandidate>();
  const adopting = adding.target;
  const [addedAll, setAddedAll] = useState<AdoptAllResult | null>(null);
  const [ask, confirmDialog] = useConfirm();

  const ignore = useMutation({
    mutationFn: (a: { reference: string; ignored: boolean }) => perform(db, a.ignored ? "deposit.ignore" : "deposit.unignore", { reference: a.reference }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
  const linkLate = useMutation({
    mutationFn: (c: DepositCandidate) => perform(db, "deposit.instalments", c),
    onSettled: readAgain(qc),
  });
  const closeWith = useMutation({
    mutationFn: (a: { o: OrphanClosure; instrumentId: string }) => perform(db, "deposit.closure", a),
    onSettled: readAgain(qc),
  });
  const adopt = useMutation({
    mutationFn: (r: AdoptRequest) => perform(db, "deposit.add", r),
    onSettled: readAgain(qc),
  });
  // every deposit still to add, each as its dialog would book it left as it opened (the same defaults and submit)
  const addAll = useMutation({
    mutationFn: () => perform(db, "deposits.addAll", {}),
    onMutate: () => setAddedAll(null),
    onSuccess: (r) => setAddedAll(r),
    onSettled: readAgain(qc),
  });

  const accountName = (id: string) => {
    const a = accounts.data?.find((x) => x.id === id);
    return a ? `${a.institution} · ${a.name}` : id;
  };
  const rows = useMemo(() => {
    const all = data.data?.candidates ?? [];
    const ignored = data.data?.ignored ?? new Set<string>();
    // an added deposit with instalments waiting to be linked is still something to do: always shown
    return all.filter((c) => (showIgnored || !ignored.has(c.reference)) && (showAdopted || !c.adopted || (c.lateBookings?.length ?? 0) > 0));
  }, [data.data, showIgnored, showAdopted]);
  const total = data.data?.candidates.length ?? 0;
  const toAdd = data.data ? depositsToAdd(data.data.candidates, data.data.ignored).length : 0;
  const busy = adding.busy || addAll.isPending;
  if (data.error) {
    return (
      <Card className="mb-4 p-4">
        <div className="mb-1 text-sm font-medium">{t("fixedincome.found.title")}</div>
        <ErrorText error={data.error} />
      </Card>
    );
  }
  if (total === 0 && (data.data?.checks.length ?? 0) === 0) return null;

  return (
    <Card className="mb-4 p-4">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <span className="text-sm font-medium">{t("fixedincome.found.title")}</span>
        <span className="text-xs text-neutral-500">
          {t("fixedincome.found.summary", { count: total })}
        </span>
        <span className="ml-auto flex items-center gap-3 text-xs">
          {toAdd > 0 && (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={async () => {
                if (await ask(t("fixedincome.found.addAllQuestion", { count: toAdd }), t("fixedincome.found.addAllConfirm"))) addAll.mutate();
              }}
              title={t("fixedincome.found.addAllHint")}
            >
              {addAll.isPending ? t("fixedincome.found.adding") : t("fixedincome.found.addAll", { count: toAdd })}
            </Button>
          )}
          <Checkbox label={t("fixedincome.found.showAdded")} checked={showAdopted} onChange={(e) => setShowAdopted(e.target.checked)} />
          <Checkbox label={t("fixedincome.found.showIgnored")} checked={showIgnored} onChange={(e) => setShowIgnored(e.target.checked)} />
        </span>
      </div>
      {addedAll && (
        <div className="mb-2 text-xs">
          <span className="text-emerald-700 dark:text-emerald-400">
            {t("fixedincome.found.addedHoldings", { count: addedAll.holdings })}
          </span>
          {addedAll.stopped && (
            <span className="ml-1 text-amber-700 dark:text-amber-400">
              {t("fixedincome.found.stopped", { name: addedAll.stopped.name, reason: addedAll.stopped.reason })}
            </span>
          )}
        </div>
      )}
      <ErrorText error={addAll.error ?? ignore.error ?? linkLate.error} />
      {rows.length === 0 ? (
        <div className="text-xs text-neutral-500">{t("fixedincome.found.nothingLeft")}</div>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>{t("fixedincome.found.kind")}</Th>
              <Th>{t("fixedincome.found.deposit")}</Th>
              <Th>{t("terms.account")}</Th>
              <Th>{t("fixedincome.found.start")}</Th>
              <Th>{t("fixedincome.found.closed")}</Th>
              <Th right>{t("fixedincome.found.principal")}</Th>
              <Th right>{t("fixedincome.found.paidToYou")}</Th>
              <Th right>{t("fixedincome.found.interest")}</Th>
              <Th right>{t("fixedincome.found.impliedRate")}</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => {
              const ignored = data.data?.ignored.has(c.reference) ?? false;
              return (
                <tr key={`${c.accountId}|${c.reference}`} className={c.adopted || ignored ? "opacity-60" : ""}>
                  <Td>
                    <Badge tone={c.kind === "rd" ? "blue" : "neutral"}>{kindShort(c.kind)}</Badge>
                  </Td>
                  <Td className="mono text-xs">…{c.reference.slice(-6)}</Td>
                  <Td className="text-xs">
                    {/* a deposit found is no holding yet: its transactions are among its account's */}
                    <ToTransactions rows={{ accountId: c.accountId }} name={accountName(c.accountId)} />
                  </Td>
                  <Td className="num whitespace-nowrap">{fmtDate(c.startDate)}</Td>
                  <Td className="num whitespace-nowrap">
                    {c.closedDate ? fmtDate(c.closedDate) : <Badge tone="green">{t("fixedincome.found.open")}</Badge>}
                    {c.renewedInto && <div className="text-[11px] text-neutral-500">{t("fixedincome.found.renewedInto", { reference: c.renewedInto.slice(-4) })}</div>}
                    {c.renewedFrom && <div className="text-[11px] text-neutral-500">{t("fixedincome.found.renewedFrom", { reference: c.renewedFrom.slice(-4) })}</div>}
                    {c.renewals?.map((r) => (
                      <div key={r.date} className="text-[11px] text-neutral-500">
                        {t("fixedincome.found.termEnded", { date: r.date, interest: money(r.interest, currencyOf(c)) })}
                      </div>
                    ))}
                  </Td>
                  <Td right>{fmtMoney(c.principal)}</Td>
                  <Td right>{c.maturityAmount ? fmtMoney(c.maturityAmount.plus(c.interestCredits.reduce((s, t) => s.plus(t.amount), D(0)))) : "—"}</Td>
                  <Td right className={c.interestTotal.isNegative() ? "text-red-700 dark:text-red-400" : ""}>{fmtMoney(c.interestTotal)}</Td>
                  <Td right className="num">{c.impliedRatePct ? fmtPct(c.impliedRatePct.toNumber(), 2) : c.known ? t("fixedincome.found.printedRate", { rate: fmtPct(c.known.ratePct.toNumber(), 2) }) : "—"}</Td>
                  <Td right>
                    {c.adopted ? (
                      <div className="flex items-center justify-end gap-2">
                        <Badge tone="green">{t("fixedincome.found.added")}</Badge>
                        {c.lateBookings && c.lateBookings.length > 0 && (
                          <Button size="sm" variant="primary" disabled={linkLate.isPending} onClick={() => linkLate.mutate(c)}>
                            {t("fixedincome.found.linkInstalments", { count: c.lateBookings.length })}
                          </Button>
                        )}
                      </div>
                    ) : (
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="primary" disabled={addAll.isPending} onClick={() => adding.open(c)}>
                          {t("terms.actions.add")}
                        </Button>
                        <Button size="sm" variant="ghost" disabled={addAll.isPending} onClick={() => ignore.mutate({ reference: c.reference, ignored: !ignored })}>
                          {ignored ? t("terms.actions.undo") : t("fixedincome.found.ignore")}
                        </Button>
                      </div>
                    )}
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      {(data.data?.checks.length ?? 0) > 0 && (
        <ul className="mt-2 space-y-1 text-xs text-amber-700 dark:text-amber-400">
          {data.data!.checks.map((c) => (
            <li key={c.instrumentId}>
              {t("fixedincome.found.check", { name: c.name, message: c.message })}
            </li>
          ))}
        </ul>
      )}
      {(data.data?.orphans.length ?? 0) > 0 && (
        <div className="mt-2 text-xs text-neutral-500">
          <div>{t("fixedincome.found.orphansTitle")}</div>
          <ul className="mt-1 space-y-1">
            {data.data!.orphans.map((o) => (
              <li key={`${o.accountId}|${o.reference}`} className="flex items-center gap-2">
                <span>
                  {o.interest.gt(0)
                    ? t("fixedincome.found.orphanInterest", { reference: o.reference.slice(-4), date: o.date, principal: money(o.principal, closureCurrency(o)), interest: money(o.interest, closureCurrency(o)) })
                    : t("fixedincome.found.orphan", { reference: o.reference.slice(-4), date: o.date, principal: money(o.principal, closureCurrency(o)) })}{" "}
                  {o.closes?.reopens
                    ? t("fixedincome.found.orphanRest", { name: o.closes.name, date: o.closes.reopens })
                    : o.closes
                      ? t("fixedincome.found.orphanOpen", { name: o.closes.name })
                      : t("fixedincome.found.orphanUnknown")}
                </span>
                {o.closes && (
                  <Button size="sm" variant="primary" disabled={closeWith.isPending} onClick={() => closeWith.mutate({ o, instrumentId: o.closes!.instrumentId })}>
                    {o.closes.reopens ? t("fixedincome.found.countAsRest") : t("fixedincome.found.closeWith")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {closeWith.error ? <ErrorText error={closeWith.error} /> : null}
        </div>
      )}
      {(data.data?.unassigned.count ?? 0) > 0 && (
        <div className="mt-2 text-xs text-neutral-500">
          {t("fixedincome.found.unassigned", { count: data.data!.unassigned.count, total: money(data.data!.unassigned.total, data.data!.unassigned.currency) })}
        </div>
      )}
      {adopting && (
        <AdoptDialog
          c={adopting}
          partner={renewalPartner(data.data?.candidates ?? [], adopting)}
          issuer={accounts.data?.find((a) => a.id === adopting.accountId)?.institution ?? ""}
          pending={adding.busy}
          error={adding.error}
          onCancel={adding.close}
          onSubmit={(r) => adding.save(() => adopt.mutateAsync(r))}
        />
      )}
      {confirmDialog}
    </Card>
  );
}

function AdoptDialog({
  c,
  partner,
  issuer,
  pending,
  error,
  onCancel,
  onSubmit,
}: {
  c: DepositCandidate;
  partner?: DepositCandidate;
  issuer: string;
  pending: boolean;
  error: unknown;
  onCancel: () => void;
  onSubmit: (r: AdoptRequest) => void;
}) {
  // the values it opens with, its checks and its submit are shared with "Add all with the app's values" (core/fixedincome/adoptForm)
  const form = adoptDefaults(c, partner, issuer, today());
  const { first, second, settled, lastStart } = form;
  const label = (x: DepositCandidate) => kindShort(x.kind);
  const currency = currencyOf(first);
  const renewals = first.renewals ?? [];
  const [name, setName] = useState(form.name);
  const [rate, setRate] = useState(form.rate);
  const [rateTouched, setRateTouched] = useState(form.rateTouched);
  const [maturity, setMaturity] = useState(form.maturityDate);
  const [maturityTouched, setMaturityTouched] = useState(form.maturityTouched);
  const [autoRenew, setAutoRenew] = useState(form.autoRenew);
  const [termMonths, setTermMonths] = useState(form.termMonths);
  const fields: AdoptFields = { name, rate, rateTouched, maturityDate: maturity, maturityTouched, autoRenew, termMonths };
  const { dateOk, problem } = checkAdoptFields(form, fields);
  const valid = problem === null;
  const term = depositTerm({ startDate: lastStart ?? first.startDate, maturityDate: dateOk ? maturity : addMonths(first.startDate, 12) });

  // Renewal: both legs' rates follow the handover date the user settles on, solved on the deposits' own model.
  const renewalRates = (() => {
    if (!second || !first.maturityAmount || !dateOk) return null;
    const firstRate =
      first.kind === "rd"
        ? impliedRate({ kind: "rd", principal: first.principal, startDate: first.startDate, maturityDate: maturity, compounding: "quarterly", payout: "cumulative", instalment: first.instalment ?? D(1), months: first.months ?? 1, issuer, unit: "rupee" }, first.maturityAmount)
        : impliedRate({ kind: "fd", principal: first.principal, startDate: first.startDate, maturityDate: maturity, compounding: "quarterly", payout: "cumulative", issuer, unit: "deposit" }, first.maturityAmount);
    const secondTotal = second.principal.plus(second.interestCredits.reduce((s, t) => s.plus(t.amount), D(0)));
    const secondRate = second.closedDate ? impliedRate({ kind: "fd", principal: second.principal, startDate: maturity, maturityDate: second.closedDate, compounding: "quarterly", payout: "cumulative", issuer, unit: "deposit" }, secondTotal) : null;
    return { firstRate, secondRate };
  })();

  return (
    <Dialog open onClose={onCancel} busy={pending} title={second ? t("fixedincome.adopt.titleBoth", { kind: label(first), reference: first.reference.slice(-6) }) : t("fixedincome.adopt.titleOne", { kind: label(first), reference: first.reference.slice(-6) })} width="max-w-lg">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          onSubmit(adoptRequest(form, fields));
        }}
      >
        <div className="text-xs text-neutral-500">
          {t("fixedincome.adopt.paidIn", { count: first.bookings.length, principal: money(first.principal, currency), date: first.startDate })}{" "}
          {second
            ? t("fixedincome.adopt.rolled", { amount: money(first.maturityAmount ?? D(0), currency), reference: second.reference.slice(-6), closed: second.closedDate ?? fmtDate(null), interest: money(second.interestTotal, currency) })
            : renewals.length > 0
              ? `${renewals.map((r) => t("fixedincome.adopt.termEnded", { date: r.date, months: r.termMonths, interest: money(r.interest, currency), principal: money(first.principal, currency) })).join(" ")} ${
                  first.closedDate ? t("fixedincome.adopt.termsClosed", { count: renewals.length + 1, closed: first.closedDate }) : t("fixedincome.adopt.termsOpen", { count: renewals.length + 1 })
                }`
              : first.closedDate
                ? t("fixedincome.adopt.closed", { closed: first.closedDate, interest: money(first.interestTotal, currency) })
                : first.known
                  ? t("fixedincome.adopt.openKnown", { name: first.known.name })
                  : t("fixedincome.adopt.openUnknown")}
        </div>
        <Field label={t("fixedincome.form.name")}>
          <Input maxLength={NAME_MAX} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        {second ? (
          <div className="grid grid-cols-2 gap-3">
            <Field label={t("fixedincome.adopt.handoverDate")} hint={t("fixedincome.adopt.handoverHint", { kind: label(first) })}>
              <Input type="date" value={maturity} min={first.startDate} max={second.closedDate ?? undefined} onChange={(e) => setMaturity(e.target.value)} />
            </Field>
            <div className="text-xs text-neutral-600 dark:text-neutral-400">
              <div className="mb-1">{t("fixedincome.adopt.impliedRates")}</div>
              <div className="num">
                {t("fixedincome.adopt.impliedRateOf", { kind: label(first), reference: first.reference.slice(-4), rate: fmtPct(renewalRates?.firstRate?.toNumber(), 2) })}
              </div>
              <div className="num">
                {t("fixedincome.adopt.impliedRateOf", { kind: t("fixedincome.found.fd"), reference: second.reference.slice(-4), rate: fmtPct(renewalRates?.secondRate?.toNumber(), 2) })}
              </div>
            </div>
          </div>
        ) : settled ? null : (
          <div className="grid grid-cols-2 gap-3">
            <Field label={t("fixedincome.form.interestRate")} hint={first.closedDate ? t("fixedincome.adopt.rateImplied") : first.known ? t("fixedincome.adopt.printed") : rateTouched ? t("fixedincome.adopt.fromAdvice") : t("fixedincome.adopt.rateEstimated")}>
              <Input
                type="number"
                step="0.01"
                min={0}
                max={30}
                className="num"
                value={rate}
                onChange={(e) => {
                  setRate(e.target.value);
                  setRateTouched(true);
                }}
              />
            </Field>
            <Field label={t("fixedincome.form.maturityDate")} hint={first.closedDate ? t("fixedincome.adopt.maturityFromStatement") : first.known ? t("fixedincome.adopt.printed") : maturityTouched ? t("fixedincome.adopt.fromAdvice") : t("fixedincome.adopt.maturityEstimated")}>
              <Input
                type="date"
                value={maturity}
                min={lastStart ?? first.startDate}
                max={first.closedDate ?? undefined}
                disabled={first.closedDate !== null}
                onChange={(e) => {
                  setMaturity(e.target.value);
                  setMaturityTouched(true);
                }}
              />
            </Field>
          </div>
        )}
        {!second && !first.closedDate && (
          <Checkbox label={t("fixedincome.adopt.autoRenew")} checked={autoRenew} onChange={(e) => setAutoRenew(e.target.checked)} />
        )}
        {!second && !first.closedDate && autoRenew && (
          <Field
            label={t("fixedincome.form.renewsEvery")}
            hint={
              termMonths.trim()
                ? t("fixedincome.adopt.fromAdvice")
                : term.assumed || !maturityTouched
                  ? t("fixedincome.adopt.termFromDatesEstimated", { term: termText(term.months > 0 ? { months: term.months, days: 0 } : { months: 0, days: term.days }) })
                  : t("fixedincome.adopt.termFromDates", { term: termText(term.months > 0 ? { months: term.months, days: 0 } : { months: 0, days: term.days }) })
            }
          >
            <Input inputMode="numeric" className="num" value={termMonths} placeholder={String(term.months || 12)} onChange={(e) => setTermMonths(e.target.value)} />
          </Field>
        )}
        {!second && !first.closedDate && maturity < today() && !autoRenew && <div className="text-xs text-amber-700 dark:text-amber-400">{t("fixedincome.adopt.maturityPast")}</div>}
        {problem !== null && <div className="text-xs text-amber-700 dark:text-amber-400">{t("fixedincome.adopt.cannotAdd", { problem })}</div>}
        <ErrorText error={error} />
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" onClick={onCancel} disabled={pending}>
            {t("terms.actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={!valid || pending}>
            {pending ? t("fixedincome.found.adding") : second ? t("fixedincome.adopt.addBoth") : renewals.length > 0 ? t("fixedincome.adopt.addHoldings", { count: renewals.length + 1 }) : t("fixedincome.adopt.addHolding")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
