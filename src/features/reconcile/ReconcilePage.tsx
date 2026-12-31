import { Fragment, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { useDb } from "@/app/DbProvider";
import { readAgain, useInstruments } from "@/app/queries";
import type { Dec } from "@/core/model/decimal";
import { useSavingDialog } from "@/ui/savingDialog";
import { PaidOutDialog, type MaturedHolding } from "@/features/fixedincome/PaidOutDialog";
import { today } from "@/core/model/dates";
import { perform } from "@/core/decisions";
import { dataHealth, reconcileAccounts, type AccountReconciliation, type HealthIssue, type ReconciliationLine } from "@/core/reconcile";
import { Badge, Button, Card, EmptyState, ErrorText, Field, Input, loadGate, PageHeader, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney, fmtQty } from "@/ui/format";
import { SettleList } from "./SettleList";
import { txnTypeLabel } from "@/ui/labels";
import { readerLabel } from "@/ui/readerLabel";
import { t, type StringKey } from "@/strings";
import { money } from "@/strings/format";
import { useViewState } from "@/app/viewState";
import { useFocusRow } from "@/app/focusRow";
import { issueLanding } from "./landing";

type Tone = "green" | "amber" | "red" | "neutral" | "blue";

function statusTone(s: AccountReconciliation["status"] | ReconciliationLine["status"]): Tone {
  switch (s) {
    case "ok":
      return "green";
    case "warn":
      return "amber";
    case "fail":
      return "red";
    default:
      return "neutral";
  }
}

function severityTone(s: HealthIssue["severity"]): Tone {
  return s === "error" ? "red" : s === "warn" ? "amber" : "neutral";
}

/** How a statement's figure compares with the app's, in words: within the tolerance, a little outside it, well outside it. */
const STATUS_LABELS: Record<AccountReconciliation["status"], StringKey> = { ok: "reconcile.status.ok", warn: "reconcile.status.warn", fail: "reconcile.status.fail", none: "reconcile.status.none" };
const SEVERITY_LABELS: Record<HealthIssue["severity"], StringKey> = { info: "reconcile.attention.severity.info", warn: "reconcile.attention.severity.warn", error: "reconcile.attention.severity.error" };

function fmtMeasure(v: Dec | null, line: ReconciliationLine): string {
  if (v === null) return t("terms.format.none");
  return line.measure === "quantity" ? fmtQty(v) : fmtMoney(v, line.currency);
}

const ROUTE_LABELS: Record<HealthIssue["route"], StringKey> = {
  "/accounts": "reconcile.pages.accounts",
  "/instruments": "reconcile.pages.instruments",
  "/market": "reconcile.pages.market",
  "/transfers": "reconcile.pages.transfers",
  "/transactions": "reconcile.pages.transactions",
  "/reconcile": "reconcile.pages.reconcile",
  "/fixed-income": "reconcile.pages.fixedIncome",
};

/** What a line compares, under the name of what it is about: a statement balance, or a holding by its units or its value. */
function lineKind(line: ReconciliationLine): string {
  const what = line.kind === "balance" ? t("reconcile.table.statementBalance") : line.measure === "quantity" ? t("reconcile.table.holdingUnits") : t("reconcile.table.holdingValue");
  return line.note ? t("reconcile.table.withNote", { what, note: line.note }) : what;
}

export function ReconcilePage() {
  const { db } = useDb();
  const instruments = useInstruments();
  // null is today, whichever day the page is come back to on
  const [pickedDay, setAsOf] = useViewState<string | null>("asOf", null);
  const asOf = pickedDay !== null && pickedDay < today() ? pickedDay : today();
  const qc = useQueryClient();
  const [adjusted, setAdjusted] = useState<{ accountId: string; text: string } | null>(null);
  const adjust = useMutation({
    mutationFn: (accountId: string) => perform(db, "reconcile.adjustToStatement", { accountId }),
    onSuccess: (r, accountId) => {
      // each adjustment is a text of its own; the list of them is joined
      const list = r.map((x) => t("reconcile.adjust.item", { amount: money(x.amount, x.currency), date: x.date })).join(", ");
      setAdjusted({ accountId, text: r.length === 0 ? t("reconcile.adjust.nothing") : t("reconcile.adjust.done", { count: r.length, list }) });
    },
    onSettled: readAgain(qc),
  });
  const [rebuilt, setRebuilt] = useState<{ accountId: string; text: string } | null>(null);
  const rebuild = useMutation({
    mutationFn: (accountId: string) => perform(db, "reconcile.reconstruct", { accountId }),
    onSuccess: (r, accountId) => {
      setRebuilt({ accountId, text: t("reconcile.rebuild.done", { count: r.created, splits: r.fromSplits, sales: r.fromLots, income: r.fromIncome }) });
    },
    onSettled: readAgain(qc),
  });
  const paidOut = useSavingDialog<MaturedHolding>();
  // the money went to none of the accounts it names ("None of these"): not asked again
  const notTransfer = useMutation({
    mutationFn: (p: { legId: string; accountIds: string[] }) => perform(db, "transfer.decline", p),
    onSettled: readAgain(qc),
  });
  const recon = useQuery({ queryKey: ["reconcile", asOf], queryFn: () => reconcileAccounts(db, asOf) });
  const health = useQuery({ queryKey: ["dataHealth", asOf], queryFn: () => dataHealth(db, asOf) });
  const [expanded, setExpanded] = useViewState<Set<string>>("expanded", new Set());
  // an account's first line is where an item about its statement balance leads
  const focus = useFocusRow();
  const instrumentById = useMemo(() => new Map((instruments.data ?? []).map((i) => [i.id, i])), [instruments.data]);

  const rows = recon.data ?? [];
  const counts = useMemo(() => {
    const c = { ok: 0, warn: 0, fail: 0, none: 0 };
    for (const r of rows) c[r.status]++;
    return c;
  }, [rows]);

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <>
      <PageHeader
        title={t("reconcile.title")}
        subtitle={t("reconcile.subtitle")}
        actions={
          <Field label={t("reconcile.asOf")}>
            <Input type="date" value={asOf} max={today()} onChange={(e) => setAsOf(e.target.value && e.target.value < today() ? e.target.value : null)} className="w-40" />
          </Field>
        }
      />
      <SettleList asOf={asOf} />

      {recon.data && !recon.error && (
        <div className="mb-3 flex flex-wrap gap-2 text-xs">
          <Badge tone="green">{t("reconcile.status.okCount", { count: counts.ok })}</Badge>
          <Badge tone="amber">{t("reconcile.status.warnCount", { count: counts.warn })}</Badge>
          <Badge tone="red">{t("reconcile.status.failCount", { count: counts.fail })}</Badge>
          <Badge tone="neutral">{t("reconcile.status.noneCount", { count: counts.none })}</Badge>
          <span className="self-center text-neutral-500">{t("reconcile.status.tolerance")}</span>
        </div>
      )}

      {loadGate([recon], { failed: t("reconcile.loadFailed") }) ?? (rows.length === 0 ? (
        <EmptyState title={t("reconcile.empty.title")} hint={t("reconcile.empty.hint")} />
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>{t("terms.account")}</Th>
              <Th>{t("reconcile.table.statementDate")}</Th>
              <Th>{t("reconcile.table.what")}</Th>
              <Th right>{t("terms.statement")}</Th>
              <Th right>{t("reconcile.table.app")}</Th>
              <Th right>{t("reconcile.table.difference")}</Th>
              <Th>{t("reconcile.table.status")}</Th>
              <Th right>{t("reconcile.table.after")}</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const open = expanded.has(r.account.id);
              const lines: (ReconciliationLine | null)[] = r.lines.length ? r.lines : [null];
              return (
                <Fragment key={r.account.id}>
                  {lines.map((line, i) => (
                    <tr key={line?.checkpointId ?? "none"} {...(i === 0 ? focus.row(r.account.id, "hover:bg-neutral-50 dark:hover:bg-neutral-900/60") : { className: "hover:bg-neutral-50 dark:hover:bg-neutral-900/60" })}>
                      <Td>
                        {i === 0 && (
                          <div className="text-xs">
                            <div className="font-medium">{r.account.name}</div>
                            <div className="text-neutral-500">{r.account.institution}</div>
                            {(r.account.type === "bank" || r.account.type === "credit_card") && r.lines.some((l) => l.basis === "cash" && l.status !== "ok") && (
                              <Button
                                size="sm"
                                className="mt-1"
                                disabled={adjust.isPending}
                                onClick={() => adjust.mutate(r.account.id)}
                                title={t("reconcile.adjust.hint")}
                              >
                                {t("reconcile.adjust.button")}
                              </Button>
                            )}
                            {adjusted?.accountId === r.account.id && <div className="mt-1 max-w-xs text-neutral-500">{adjusted.text}</div>}
                            {adjust.error && adjust.variables === r.account.id ? <ErrorText error={adjust.error} /> : null}
                          </div>
                        )}
                      </Td>
                      <Td className="num whitespace-nowrap text-xs">
                        {line ? (
                          <>
                            {fmtDate(line.date)}
                            <div className="text-neutral-500">{r.checkpointSource ? readerLabel(r.checkpointSource) : null}</div>
                          </>
                        ) : (
                          <span className="text-neutral-400">{t("reconcile.table.noStatement")}</span>
                        )}
                      </Td>
                      <Td className="text-xs">
                        {line ? (
                          <>
                            <div>{line.instrumentId ? (line.instrumentName ?? instrumentById.get(line.instrumentId)?.name ?? t("reconcile.names.aHolding")) : line.basis === "cash" ? t("terms.balance") : t("reconcile.table.accountValue")}</div>
                            <div className="text-neutral-500">{lineKind(line)}</div>
                          </>
                        ) : (
                          <span className="text-neutral-400">{t("reconcile.table.noStatementHint")}</span>
                        )}
                      </Td>
                      <Td right className="whitespace-nowrap">{line ? fmtMeasure(line.statement, line) : ""}</Td>
                      <Td right className="whitespace-nowrap">{line ? fmtMeasure(line.engine, line) : ""}</Td>
                      <Td right className={`whitespace-nowrap ${line?.diff && !line.diff.isZero() ? (line.status === "fail" ? "text-red-700 dark:text-red-400" : "text-amber-700 dark:text-amber-400") : ""}`}>
                        {line ? fmtMeasure(line.diff, line) : ""}
                      </Td>
                      <Td>{line ? <Badge tone={statusTone(line.status)}>{t(STATUS_LABELS[line.status])}</Badge> : <Badge tone="neutral">{t(STATUS_LABELS.none)}</Badge>}</Td>
                      <Td right>
                        {i === 0 && r.checkpointDate && (
                          <Button size="sm" variant="ghost" onClick={() => toggle(r.account.id)} disabled={r.transactionsAfter.length === 0}>
                            {r.transactionsAfter.length} {open ? "▴" : "▾"}
                          </Button>
                        )}
                      </Td>
                    </tr>
                  ))}
                  {open && r.transactionsAfter.length > 0 && (
                    <tr>
                      <Td colSpan={8} className="bg-neutral-50 dark:bg-neutral-900/40">
                        <div className="py-1 text-xs text-neutral-500">
                          {t("reconcile.table.afterStatement", { count: r.transactionsAfter.length, date: fmtDate(r.checkpointDate) })}
                        </div>
                        <table className="w-full text-xs">
                          <tbody>
                            {r.transactionsAfter.slice(0, 200).map((txn) => (
                              <tr key={txn.id}>
                                <td className="num whitespace-nowrap py-0.5 pr-3">{fmtDate(txn.tradeDate)}</td>
                                <td className="whitespace-nowrap py-0.5 pr-3">
                                  <Badge>{txnTypeLabel(txn.type)}</Badge>
                                </td>
                                <td className="max-w-0 w-full truncate py-0.5 pr-3 text-neutral-600 dark:text-neutral-400" title={txn.narration ?? undefined}>
                                  {txn.instrumentId ? `${instrumentById.get(txn.instrumentId)?.name ?? ""} ` : ""}
                                  {txn.narration ?? ""}
                                </td>
                                <td className="num whitespace-nowrap py-0.5 text-right">
                                  {txn.quantity ? `${fmtQty(txn.quantity)} × ` : ""}
                                  {fmtMoney(txn.amount, txn.currency)}
                                </td>
                              </tr>
                            ))}
                            {r.transactionsAfter.length > 200 && (
                              <tr>
                                <td colSpan={4} className="py-1 text-neutral-500">
                                  {t("reconcile.table.moreAfter", { count: r.transactionsAfter.length - 200 })}
                                </td>
                              </tr>
                            )}
                          </tbody>
                        </table>
                      </Td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </Table>
      ))}

      <h2 className="mb-2 mt-6 text-sm font-semibold">{t("terms.needsAttention")}</h2>
      {health.error ? (
        <Card className="p-4">
          <ErrorText error={health.error} />
        </Card>
      ) : (health.data?.length ?? 0) === 0 ? (
        <Card className="p-4 text-xs text-neutral-500">{health.isPending || health.isFetching ? t("reconcile.attention.checking") : t("reconcile.attention.nothing")}</Card>
      ) : (
        <Card>
          <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
            {(health.data ?? []).map((issue) => {
              const landing = issueLanding(issue);
              return (
              <li key={issue.id} className="flex items-start gap-3 px-4 py-2 text-sm">
                <Badge tone={severityTone(issue.severity)}>{t(SEVERITY_LABELS[issue.severity])}</Badge>
                <div className="min-w-0 flex-1">
                  <div className="truncate" title={issue.title}>{issue.title}</div>
                  {issue.detail && <div className="truncate text-xs text-neutral-500" title={issue.detail}>{issue.detail}</div>}
                  {issue.kind === "reconstructed_holdings" && rebuilt && rebuilt.accountId === issue.accountId && <div className="text-xs text-neutral-600 dark:text-neutral-300">{rebuilt.text}</div>}
                  {issue.kind === "reconstructed_holdings" && rebuild.error && rebuild.variables === issue.accountId ? <ErrorText error={rebuild.error} /> : null}
                  {issue.kind === "unmatched_transfer" && notTransfer.error && notTransfer.variables.legId === issue.transactionId ? <ErrorText error={notTransfer.error} /> : null}
                </div>
                {issue.kind === "reconstructed_holdings" && issue.accountId && (
                  <Button size="sm" variant="ghost" onClick={() => rebuild.mutate(issue.accountId!)} disabled={rebuild.isPending} title={t("reconcile.rebuild.hint")}>
                    {t("reconcile.rebuild.button")}
                  </Button>
                )}
                {issue.subtype === "matured_unpaid" && issue.instrumentId && issue.accountId && (
                  <Button size="sm" variant="ghost" onClick={() => paidOut.open({ instrumentId: issue.instrumentId!, accountId: issue.accountId! })}>
                    {t("fixedincome.matured.button")}
                  </Button>
                )}
                {issue.kind === "unmatched_transfer" && issue.transactionId && issue.namedAccountIds && (
                  <Button size="sm" variant="ghost" disabled={notTransfer.isPending} onClick={() => notTransfer.mutate({ legId: issue.transactionId!, accountIds: issue.namedAccountIds! })}>
                    {t("transfers.possible.notATransfer")}
                  </Button>
                )}
                {"here" in landing ? (
                  // its line is in the table above: brought into view, not another page
                  <button type="button" onClick={() => focus.show(landing.here)} className="whitespace-nowrap text-xs text-sky-700 hover:underline dark:text-sky-400">
                    {t("reconcile.attention.lineAbove")}
                  </button>
                ) : (
                  <Link to={landing.to} state={landing.state} className="whitespace-nowrap text-xs text-sky-700 hover:underline dark:text-sky-400">
                    {t("reconcile.pages.goTo", { page: t(ROUTE_LABELS[issue.route]) })}
                  </Link>
                )}
              </li>
              );
            })}
          </ul>
        </Card>
      )}
      <PaidOutDialog dialog={paidOut} />
    </>
  );
}
