import { Fragment, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { useDb } from "@/app/DbProvider";
import { useInstruments } from "@/app/queries";
import type { Dec } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import { perform } from "@/core/decisions";
import { dataHealth, reconcileAccounts, type AccountReconciliation, type HealthIssue, type ReconciliationLine } from "@/core/reconcile";
import { Badge, Button, Card, EmptyState, ErrorText, Field, Input, PageHeader, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney, fmtQty } from "@/ui/format";
import { SettleList } from "./SettleList";
import { txnTypeLabel } from "@/ui/labels";
import { readerLabel } from "@/ui/readerLabel";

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
const STATUS_LABELS: Record<AccountReconciliation["status"], string> = { ok: "agrees", warn: "close", fail: "off", none: "no statement" };
const SEVERITY_LABELS: Record<HealthIssue["severity"], string> = { info: "note", warn: "check", error: "problem" };

function fmtMeasure(v: Dec | null, line: ReconciliationLine): string {
  if (v === null) return "—";
  return line.measure === "quantity" ? fmtQty(v) : fmtMoney(v, line.currency);
}

const ROUTE_LABELS: Record<HealthIssue["route"], string> = {
  "/accounts": "Accounts",
  "/instruments": "Instruments",
  "/market": "Market data",
  "/transfers": "Transfers",
  "/transactions": "Transactions",
  "/reconcile": "Reconcile",
};

export function ReconcilePage() {
  const { db } = useDb();
  const instruments = useInstruments();
  const [asOf, setAsOf] = useState(today());
  const qc = useQueryClient();
  const [adjusted, setAdjusted] = useState<{ accountId: string; text: string } | null>(null);
  const adjust = useMutation({
    mutationFn: (accountId: string) => perform(db, "reconcile.adjustToStatement", { accountId }),
    onSuccess: (r, accountId) => {
      setAdjusted({ accountId, text: r.length === 0 ? "Nothing to adjust: every statement balance is already reached." : `Recorded ${r.length} balance adjustment${r.length === 1 ? "" : "s"}: ${r.map((x) => `${fmtMoney(x.amount, x.currency)} on ${fmtDate(x.date)}`).join(", ")}.` });
      void qc.invalidateQueries();
    },
  });
  const [rebuilt, setRebuilt] = useState<{ accountId: string; text: string } | null>(null);
  const rebuild = useMutation({
    mutationFn: (accountId: string) => perform(db, "reconcile.reconstruct", { accountId }),
    onSuccess: (r, accountId) => {
      setRebuilt({ accountId, text: `Rebuilt from the current ledger, reports and splits: ${r.created} row${r.created === 1 ? "" : "s"} (${r.fromSplits} from splits, ${r.fromLots} from sold lots, ${r.fromIncome} from income quantities).` });
      void qc.invalidateQueries();
    },
  });
  const recon = useQuery({ queryKey: ["reconcile", asOf], queryFn: () => reconcileAccounts(db, asOf) });
  const health = useQuery({ queryKey: ["dataHealth", asOf], queryFn: () => dataHealth(db, asOf) });
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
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
        title="Reconciliation"
        subtitle="Statement checkpoints against the ledger, plus anything that would make the numbers untrustworthy."
        actions={
          <Field label="As of">
            <Input type="date" value={asOf} max={today()} onChange={(e) => setAsOf(e.target.value || today())} className="w-40" />
          </Field>
        }
      />
      <ErrorText error={recon.error ?? health.error} />

      <SettleList asOf={asOf} />

      <div className="mb-3 flex flex-wrap gap-2 text-xs">
        <Badge tone="green">{counts.ok} {STATUS_LABELS.ok}</Badge>
        <Badge tone="amber">{counts.warn} {STATUS_LABELS.warn}</Badge>
        <Badge tone="red">{counts.fail} {STATUS_LABELS.fail}</Badge>
        <Badge tone="neutral">{counts.none} with no statement balance</Badge>
        <span className="self-center text-neutral-500">Tolerance: 1 unit of currency for balances, 0.001 units for holdings.</span>
      </div>

      {recon.error ? null : recon.isPending ? (
        <div className="text-sm text-neutral-500">Loading…</div>
      ) : rows.length === 0 ? (
        <EmptyState title="No accounts" hint="Create accounts and import statements; closing balances become checkpoints automatically." />
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Account</Th>
              <Th>Statement of</Th>
              <Th>What</Th>
              <Th right>Statement</Th>
              <Th right>App</Th>
              <Th right>Difference</Th>
              <Th>Status</Th>
              <Th right>After</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const open = expanded.has(r.account.id);
              const lines: (ReconciliationLine | null)[] = r.lines.length ? r.lines : [null];
              return (
                <Fragment key={r.account.id}>
                  {lines.map((line, i) => (
                    <tr key={line?.checkpointId ?? "none"} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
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
                                title="Where the ledger cannot reach a statement balance (a month the bank never printed), record the difference on that day and take the bank's figure"
                              >
                                Adjust to statements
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
                          <span className="text-neutral-400">none</span>
                        )}
                      </Td>
                      <Td className="text-xs">
                        {line ? (
                          <>
                            <div>{line.instrumentId ? (line.instrumentName ?? instrumentById.get(line.instrumentId)?.name ?? line.instrumentId) : line.basis === "cash" ? "Cash" : "Account value"}</div>
                            <div className="text-neutral-500">
                              {line.kind === "balance" ? "Balance" : "Holding"} · {line.measure === "quantity" ? "units" : "value"}
                              {line.note ? ` · ${line.note}` : ""}
                            </div>
                          </>
                        ) : (
                          <span className="text-neutral-400">Import a statement, or enter a balance with Statement balance… on Accounts</span>
                        )}
                      </Td>
                      <Td right className="whitespace-nowrap">{line ? fmtMeasure(line.statement, line) : ""}</Td>
                      <Td right className="whitespace-nowrap">{line ? fmtMeasure(line.engine, line) : ""}</Td>
                      <Td right className={`whitespace-nowrap ${line?.diff && !line.diff.isZero() ? (line.status === "fail" ? "text-red-700 dark:text-red-400" : "text-amber-700 dark:text-amber-400") : ""}`}>
                        {line ? fmtMeasure(line.diff, line) : ""}
                      </Td>
                      <Td>{line ? <Badge tone={statusTone(line.status)}>{STATUS_LABELS[line.status]}</Badge> : <Badge tone="neutral">{STATUS_LABELS.none}</Badge>}</Td>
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
                          {r.transactionsAfter.length} transaction{r.transactionsAfter.length === 1 ? "" : "s"} after {fmtDate(r.checkpointDate)}: these are not covered by any statement yet.
                        </div>
                        <table className="w-full text-xs">
                          <tbody>
                            {r.transactionsAfter.slice(0, 200).map((t) => (
                              <tr key={t.id}>
                                <td className="num whitespace-nowrap py-0.5 pr-3">{fmtDate(t.tradeDate)}</td>
                                <td className="whitespace-nowrap py-0.5 pr-3">
                                  <Badge>{txnTypeLabel(t.type)}</Badge>
                                </td>
                                <td className="max-w-0 w-full truncate py-0.5 pr-3 text-neutral-600 dark:text-neutral-400" title={t.narration ?? undefined}>
                                  {t.instrumentId ? `${instrumentById.get(t.instrumentId)?.name ?? ""} ` : ""}
                                  {t.narration ?? ""}
                                </td>
                                <td className="num whitespace-nowrap py-0.5 text-right">
                                  {t.quantity ? `${fmtQty(t.quantity)} × ` : ""}
                                  {fmtMoney(t.amount, t.currency)}
                                </td>
                              </tr>
                            ))}
                            {r.transactionsAfter.length > 200 && (
                              <tr>
                                <td colSpan={4} className="py-1 text-neutral-500">
                                  {r.transactionsAfter.length - 200} more in Transactions.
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
      )}

      <h2 className="mb-2 mt-6 text-sm font-semibold">Data health</h2>
      {health.error ? (
        <Card className="p-4">
          <ErrorText error={health.error} />
        </Card>
      ) : (health.data?.length ?? 0) === 0 ? (
        <Card className="p-4 text-xs text-neutral-500">{health.isPending || health.isFetching ? "Checking..." : "Nothing to flag: every open account has a checkpoint, every held instrument has a fresh price, and no large cash leg is unexplained."}</Card>
      ) : (
        <Card>
          <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
            {(health.data ?? []).map((issue) => (
              <li key={issue.id} className="flex items-start gap-3 px-4 py-2 text-sm">
                <Badge tone={severityTone(issue.severity)}>{SEVERITY_LABELS[issue.severity]}</Badge>
                <div className="min-w-0 flex-1">
                  <div className="truncate">{issue.title}</div>
                  {issue.detail && <div className="truncate text-xs text-neutral-500" title={issue.detail}>{issue.detail}</div>}
                  {issue.kind === "reconstructed_holdings" && rebuilt && rebuilt.accountId === issue.accountId && <div className="text-xs text-neutral-600 dark:text-neutral-300">{rebuilt.text}</div>}
                  {issue.kind === "reconstructed_holdings" && rebuild.error && rebuild.variables === issue.accountId ? <ErrorText error={rebuild.error} /> : null}
                </div>
                {issue.kind === "reconstructed_holdings" && issue.accountId && (
                  <Button size="sm" variant="ghost" onClick={() => rebuild.mutate(issue.accountId!)} disabled={rebuild.isPending} title="Re-read the broker's reports, the stored splits and the ledger as it stands now; rows you edited keep the edit">
                    Rebuild
                  </Button>
                )}
                <Link to={issue.route} className="whitespace-nowrap text-xs text-sky-700 hover:underline dark:text-sky-400">
                  {ROUTE_LABELS[issue.route]} →
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
