// "Deposits found in statements": FDs and RDs reconstructed from bank narrations, offered for
// adoption as holdings. Lives on the Fixed income page above the holdings table.

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { useAccounts } from "@/app/queries";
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
import { Badge, Button, Card, Checkbox, Dialog, ErrorText, Field, Input, Table, Td, Th } from "@/ui/primitives";
import { useConfirm } from "@/ui/confirm";
import { fmtDate, fmtMoney, fmtPct } from "@/ui/format";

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
      return { candidates: scan.candidates, orphans: scan.orphans, ignored, checks, unassigned: { count: unassigned.length, total: unassigned.reduce((s, t) => s.plus(t.amount), D(0)) } };
    },
  });
}

export function DepositsFound() {
  const { db } = useDb();
  const qc = useQueryClient();
  const accounts = useAccounts();
  const data = useCandidates();
  const [showIgnored, setShowIgnored] = useState(false);
  const [showAdopted, setShowAdopted] = useState(false);
  const [adopting, setAdopting] = useState<DepositCandidate | null>(null);
  const [addedAll, setAddedAll] = useState<AdoptAllResult | null>(null);
  const [ask, confirmDialog] = useConfirm();

  const ignore = useMutation({
    mutationFn: (a: { reference: string; ignored: boolean }) => perform(db, a.ignored ? "deposit.ignore" : "deposit.unignore", { reference: a.reference }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
  const linkLate = useMutation({
    mutationFn: (c: DepositCandidate) => perform(db, "deposit.instalments", c),
    onSuccess: () => void qc.invalidateQueries(),
  });
  const closeWith = useMutation({
    mutationFn: (a: { o: OrphanClosure; instrumentId: string }) => perform(db, "deposit.closure", a),
    onSuccess: () => void qc.invalidateQueries(),
  });
  const adopt = useMutation({
    mutationFn: (r: AdoptRequest) => perform(db, "deposit.add", r),
    onSuccess: () => {
      setAdopting(null);
      void qc.invalidateQueries();
    },
  });
  // every deposit still to add, each as its dialog would book it left as it opened (the same defaults and submit)
  const addAll = useMutation({
    mutationFn: () => perform(db, "deposits.addAll", {}),
    onMutate: () => setAddedAll(null),
    onSuccess: (r) => setAddedAll(r),
    onSettled: () => void qc.invalidateQueries(),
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
  const busy = adopt.isPending || addAll.isPending;
  if (data.error) {
    return (
      <Card className="mb-4 p-4">
        <div className="mb-1 text-sm font-medium">Deposits found in bank statements</div>
        <ErrorText error={data.error} />
      </Card>
    );
  }
  if (total === 0 && (data.data?.checks.length ?? 0) === 0) return null;

  return (
    <Card className="mb-4 p-4">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <span className="text-sm font-medium">Deposits found in bank statements</span>
        <span className="text-xs text-neutral-500">
          {total} deposit{total === 1 ? "" : "s"} recognised from booking, instalment and maturity rows. Adding one turns those rows into the holding's ledger; bank cash stays the same.
        </span>
        <span className="ml-auto flex items-center gap-3 text-xs">
          {toAdd > 0 && (
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={async () => {
                if (await ask(`Add ${toAdd} deposit${toAdd === 1 ? "" : "s"} with the values the app filled in? You can edit any of them afterwards in Fixed income.`, "Add all")) addAll.mutate();
              }}
              title="Adds each deposit not added or ignored, in this order, as its Add dialog would with every field left as it opens"
            >
              {addAll.isPending ? "Adding…" : `Add all (${toAdd}) with the app's values`}
            </Button>
          )}
          <Checkbox label="Show added" checked={showAdopted} onChange={(e) => setShowAdopted(e.target.checked)} />
          <Checkbox label="Show ignored" checked={showIgnored} onChange={(e) => setShowIgnored(e.target.checked)} />
        </span>
      </div>
      {addedAll && (
        <div className="mb-2 text-xs">
          <span className="text-emerald-700 dark:text-emerald-400">
            Added {addedAll.holdings} holding{addedAll.holdings === 1 ? "" : "s"}.
          </span>
          {addedAll.stopped && (
            <span className="ml-1 text-amber-700 dark:text-amber-400">
              Stopped at {addedAll.stopped.name}: {addedAll.stopped.reason}. It and the deposits after it are left for you to add one by one.
            </span>
          )}
        </div>
      )}
      <ErrorText error={addAll.error ?? ignore.error ?? linkLate.error} />
      {rows.length === 0 ? (
        <div className="text-xs text-neutral-500">Nothing left to review.</div>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Kind</Th>
              <Th>Deposit</Th>
              <Th>Account</Th>
              <Th>Start</Th>
              <Th>Closed</Th>
              <Th right>Principal</Th>
              <Th right>Came back</Th>
              <Th right>Interest</Th>
              <Th right>Implied rate</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => {
              const ignored = data.data?.ignored.has(c.reference) ?? false;
              return (
                <tr key={`${c.accountId}|${c.reference}`} className={c.adopted || ignored ? "opacity-60" : ""}>
                  <Td>
                    <Badge tone={c.kind === "rd" ? "blue" : "neutral"}>{c.kind.toUpperCase()}</Badge>
                  </Td>
                  <Td className="mono text-xs">…{c.reference.slice(-6)}</Td>
                  <Td className="text-xs">{accountName(c.accountId)}</Td>
                  <Td className="num whitespace-nowrap">{fmtDate(c.startDate)}</Td>
                  <Td className="num whitespace-nowrap">
                    {c.closedDate ? fmtDate(c.closedDate) : <Badge tone="green">open</Badge>}
                    {c.renewedInto && <div className="text-[11px] text-neutral-500">renewed into …{c.renewedInto.slice(-4)}; date estimated</div>}
                    {c.renewedFrom && <div className="text-[11px] text-neutral-500">from …{c.renewedFrom.slice(-4)}; start estimated</div>}
                    {c.renewals?.map((r) => (
                      <div key={r.date} className="text-[11px] text-neutral-500">
                        term ended {fmtDate(r.date)}: {fmtMoney(r.interest)} paid out, principal renewed
                      </div>
                    ))}
                  </Td>
                  <Td right>{fmtMoney(c.principal)}</Td>
                  <Td right>{c.maturityAmount ? fmtMoney(c.maturityAmount.plus(c.interestCredits.reduce((s, t) => s.plus(t.amount), D(0)))) : "—"}</Td>
                  <Td right className={c.interestTotal.isNegative() ? "text-red-700 dark:text-red-400" : ""}>{fmtMoney(c.interestTotal)}</Td>
                  <Td right className="num">{c.impliedRatePct ? fmtPct(c.impliedRatePct.toNumber(), 2) : c.known ? `${fmtPct(c.known.ratePct.toNumber(), 2)} (printed)` : "—"}</Td>
                  <Td right>
                    {c.adopted ? (
                      <div className="flex items-center justify-end gap-2">
                        <Badge tone="green">added</Badge>
                        {c.lateBookings && c.lateBookings.length > 0 && (
                          <Button size="sm" variant="primary" disabled={linkLate.isPending} onClick={() => linkLate.mutate(c)}>
                            Link {c.lateBookings.length} instalment{c.lateBookings.length === 1 ? "" : "s"}
                          </Button>
                        )}
                      </div>
                    ) : (
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="primary" disabled={addAll.isPending} onClick={() => setAdopting(c)}>
                          Add
                        </Button>
                        <Button size="sm" variant="ghost" disabled={addAll.isPending} onClick={() => ignore.mutate({ reference: c.reference, ignored: !ignored })}>
                          {ignored ? "Unignore" : "Ignore"}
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
              {c.name}: {c.message}
            </li>
          ))}
        </ul>
      )}
      {(data.data?.orphans.length ?? 0) > 0 && (
        <div className="mt-2 text-xs text-neutral-500">
          <div>Closure credits with no booking under the same number:</div>
          <ul className="mt-1 space-y-1">
            {data.data!.orphans.map((o) => (
              <li key={`${o.accountId}|${o.reference}`} className="flex items-center gap-2">
                <span>
                  …{o.reference.slice(-4)} on {fmtDate(o.date)}, {fmtMoney(o.principal)}
                  {o.interest.gt(0) ? ` + ${fmtMoney(o.interest)} interest` : ""}
                  {o.closes?.reopens
                    ? ` — the rest of ${o.closes.name}, booked closed on ${fmtDate(o.closes.reopens)} by a credit short of its principal: that credit was a part withdrawn`
                    : o.closes
                      ? ` — the number of ${o.closes.name}, which is still open`
                      : " — opened before the statement starts, or a renewal that could not be paired"}
                </span>
                {o.closes && (
                  <Button size="sm" variant="primary" disabled={closeWith.isPending} onClick={() => closeWith.mutate({ o, instrumentId: o.closes!.instrumentId })}>
                    {o.closes.reopens ? "Book it as the rest" : "Close it with this"}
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
          {data.data!.unassigned.count} quarterly "INTEREST PAID TILL" credits totalling {fmtMoney(data.data!.unassigned.total)} are paid by the bank as one consolidated amount for all payout-type deposits, so they cannot be attributed to a single deposit from the statement; they stay as bank interest income.
        </div>
      )}
      {adopting && (
        <AdoptDialog
          c={adopting}
          partner={renewalPartner(data.data?.candidates ?? [], adopting)}
          issuer={accounts.data?.find((a) => a.id === adopting.accountId)?.institution ?? ""}
          pending={adopt.isPending}
          error={adopt.error}
          onCancel={() => {
            adopt.reset();
            setAdopting(null);
          }}
          onSubmit={(r) => adopt.mutate(r)}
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
  const label = (x: DepositCandidate) => (x.kind === "rd" ? "RD" : "FD");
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
    <Dialog open onClose={onCancel} title={second ? `Add ${label(first)} …${first.reference.slice(-6)} and the FD it became` : `Add ${label(first)} …${first.reference.slice(-6)} as a holding`} width="max-w-lg">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          onSubmit(adoptRequest(form, fields));
        }}
      >
        <div className="text-xs text-neutral-500">
          {first.bookings.length} booking{first.bookings.length === 1 ? "" : "s"} totalling {fmtMoney(first.principal)} from {fmtDate(first.startDate)}
          {second
            ? `. No closure credit exists for this number: the bank rolled its ${fmtMoney(first.maturityAmount ?? D(0))} maturity value into FD …${second.reference.slice(-6)}, closed ${fmtDate(second.closedDate)} with ${fmtMoney(second.interestTotal)} interest. The statement does not print the handover date; it is estimated from the amounts below and you can change it.`
            : renewals.length > 0
              ? `. ${renewals.map((r) => `On ${fmtDate(r.date)} a ${r.termMonths}-month term ended: its ${fmtMoney(r.interest)} interest was paid out and the ${fmtMoney(first.principal)} renewed under the same number.`).join(" ")} It is added as ${renewals.length + 1} holdings, one per term, each at the rate that pays what the bank paid${first.closedDate ? `; the last closed ${fmtDate(first.closedDate)}` : "; the last is still open, so give its rate and maturity below"}.`
              : first.closedDate
                ? `, closed ${fmtDate(first.closedDate)} with ${fmtMoney(first.interestTotal)} interest. The holding is booked at the rate that pays exactly that on its closing date (shown to 2 decimals); type a rate only to override it.`
                : first.known
                  ? `, still open. The rate and maturity below are the ones printed in the bank's deposit summary (${first.known.name}); the holding is booked on that instrument.`
                  : ", still open. The statement cannot tell the rate or maturity of an open deposit; take them from the bank's deposit advice. Left as they are, they are marked assumed."}
        </div>
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        {second ? (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Handover date (estimated)" hint={`${label(first)} matures and the FD starts`}>
              <Input type="date" value={maturity} min={first.startDate} max={second.closedDate ?? undefined} onChange={(e) => setMaturity(e.target.value)} />
            </Field>
            <div className="text-xs text-neutral-600 dark:text-neutral-400">
              <div className="mb-1">Implied rates at this date</div>
              <div className="num">
                {label(first)} …{first.reference.slice(-4)}: {renewalRates?.firstRate ? fmtPct(renewalRates.firstRate.toNumber(), 2) : "—"}
              </div>
              <div className="num">
                FD …{second.reference.slice(-4)}: {renewalRates?.secondRate ? fmtPct(renewalRates.secondRate.toNumber(), 2) : "—"}
              </div>
            </div>
          </div>
        ) : settled ? null : (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Rate % p.a." hint={first.closedDate ? "Implied from what the bank paid" : first.known ? "Printed by the bank" : rateTouched ? "From the deposit advice" : "Assumed until you enter the advice's rate"}>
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
            <Field label="Maturity date" hint={first.closedDate ? "Closing date from the statement" : first.known ? "Printed by the bank" : maturityTouched ? "From the deposit advice" : "Assumed until you enter the advice's date"}>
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
          <Checkbox label="Renews automatically at maturity (the maturity date rolls to the next term as it passes; untick if the bank pays it out)" checked={autoRenew} onChange={(e) => setAutoRenew(e.target.checked)} />
        )}
        {!second && !first.closedDate && autoRenew && (
          <Field label="Renews every (months)" hint={termMonths.trim() ? "From the deposit advice" : `${term.months > 0 ? `${term.months} months` : `${term.days} days`}, start to the maturity above${term.assumed || !maturityTouched ? " (assumed)" : ""}`}>
            <Input inputMode="numeric" className="num" value={termMonths} placeholder={String(term.months || 12)} onChange={(e) => setTermMonths(e.target.value)} />
          </Field>
        )}
        {!second && !first.closedDate && maturity < today() && !autoRenew && <div className="text-xs text-amber-700 dark:text-amber-400">Maturity is in the past and no closing credit was found: the bank has probably renewed it. Tick "renews automatically", or set the maturity from the deposit advice.</div>}
        {problem !== null && <div className="text-xs text-amber-700 dark:text-amber-400">Cannot add it yet: {problem}.</div>}
        <ErrorText error={error} />
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!valid || pending}>
            {pending ? "Adding…" : second ? "Add both holdings" : renewals.length > 0 ? `Add ${renewals.length + 1} holdings` : "Add holding"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
