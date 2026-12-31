import { Fragment, useEffect, useMemo, useRef, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router";
import { cashFlow, cashFlowPeriods, cashFlowTotals, gainsOf, keptOfIncome, yearBefore, type CashFlowPeriod, type CashFlowStep, type CashFlowTotals, type FlowKind, countsAsIncome, creditKey, payerKey, type CreditMark, type CreditMarks, type Payer, type PayerMark } from "@/core/cashflow";
import type { Transaction } from "@/core/db/schema";
import { creditMarks, payerMarks } from "@/core/cashflow/marks";
import { allTransferLinks } from "@/core/credits";
import { perform } from "@/core/decisions";
import { netWorthSeries } from "@/core/engine/networth";
import { ZERO, type Dec } from "@/core/model/decimal";
import { addDays, today, type IsoDate } from "@/core/model/dates";
import { useDb } from "@/app/DbProvider";
import { useDbMutation } from "@/app/queries";
import { useAnalytics } from "@/features/returns/useAnalytics";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";
import { Badge, Button, Card, EmptyState, ErrorText, loadGate, PageHeader, Select, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtInrCompact, fmtMoney, fmtPct } from "@/ui/format";
import { t, type StringKey } from "@/strings";
import { month, signed } from "@/strings/format";
import { SavingsChart } from "./SavingsChart";
import { useViewState } from "@/app/viewState";

const STEP_KEY: Record<CashFlowStep, StringKey> = { fy: "cashflow.steps.fy", year: "cashflow.steps.year", month: "cashflow.steps.month" };
const PAYERS_SHOWN = 15;
const MONTHS_SHOWN = 24;

/** A share of income as shown: a dash when nothing was earned, and when more was kept than earned (it came from elsewhere). */
function share(rate: Dec | null): string {
  return rate === null || rate.gt(1) ? "—" : fmtPct(rate.times(100).toNumber());
}
const savedMoreThanEarned = (totals: CashFlowTotals) => totals.saved.gt(0) && totals.saved.gt(totals.income);

/** Points between two savings rates, when both are shown. */
function pointsBetween(now: CashFlowTotals, before: CashFlowTotals | null): number | null {
  const a = now.savingsRate;
  const b = before?.savingsRate ?? null;
  return a === null || b === null || a.gt(1) || b.gt(1) ? null : a.minus(b).times(100).toNumber();
}
const fmtPoints = (n: number) => t("cashflow.period.points", { points: signed(n) });

interface Row {
  period: CashFlowPeriod;
  totals: CashFlowTotals;
  /** The same days a year earlier; null before the ledger's first day. */
  before: CashFlowTotals | null;
  gains: Dec;
  netWorth: Dec;
}

/** What another page opens Cash flow with: a payer whose credits are to be shown, ready to be set as pay or as reimbursements. */
export interface CashFlowOpenState {
  /** The payer as its name is compared (`payerKey`). */
  payer: string;
}

export function CashFlowPage() {
  const { db } = useDb();
  const navigate = useNavigate();
  const wanted = (useLocation().state as CashFlowOpenState | null)?.payer ?? null;
  const { analytics, queries } = useAnalytics();
  const links = useQuery({ queryKey: ["cashflow", "transferLinks"] as const, queryFn: () => allTransferLinks(db) });
  const marks = useQuery({ queryKey: ["cashflow", "payers"] as const, queryFn: () => payerMarks(db) });
  const credits = useQuery({ queryKey: ["cashflow", "credits"] as const, queryFn: () => creditMarks(db) });
  const mark = useDbMutation((d, p: { payer: string; keys: string[]; mark: PayerMark | null }) => perform(d, "cashflow.payer", p));
  const markCredit = useDbMutation((d, p: { payer: string; key: string; date: string; amount: string; currency: string; mark: CreditMark | null }) => perform(d, "cashflow.credit", p));
  const [step, setStep] = useViewState<CashFlowStep>("step", "fy");
  const [picked, setPicked] = useViewState<string | null>("picked", null);
  const [allPayers, setAllPayers] = useViewState("allPayers", false);
  const [allMonths, setAllMonths] = useViewState("allMonths", false);
  const asOf = today();

  const flow = useMemo(
    () =>
      analytics && links.data && marks.data && credits.data
        ? cashFlow({ accounts: analytics.input.accounts, transactions: analytics.input.transactions, links: links.data, marks: marks.data, credits: credits.data, rate: (c, d) => analytics.ctx.fx.rate(c, analytics.ctx.baseCurrency, d) })
        : null,
    [analytics, links.data, marks.data, credits.data],
  );
  const first = analytics?.earliest ?? null;
  const periods = useMemo(() => (first ? cashFlowPeriods(step, first, asOf) : []), [first, step, asOf]);
  const netWorth = useMemo(() => {
    if (!analytics || periods.length === 0) return new Map<IsoDate, Dec>();
    const dates = new Set([addDays(periods[0]!.from, -1), ...periods.map((p) => p.to)]);
    return new Map(netWorthSeries(analytics.input, [...dates]).map((p) => [p.date, p.totalInr]));
  }, [analytics, periods]);
  const rows = useMemo<Row[]>(() => {
    if (!flow || !first) return [];
    return periods.map((p) => {
      // a month is named, not shown as the ledger keeps it
      const period = step === "month" ? { ...p, label: month(p.label) } : p;
      const totals = cashFlowTotals(flow.entries, period.from, period.to);
      const prior = yearBefore(period);
      const after = netWorth.get(period.to) ?? ZERO;
      return {
        period,
        totals,
        before: prior.to >= first ? cashFlowTotals(flow.entries, prior.from, prior.to) : null,
        gains: gainsOf(totals, netWorth.get(addDays(period.from, -1)) ?? ZERO, after),
        netWorth: after,
      };
    });
  }, [flow, first, periods, netWorth, step]);
  const all = useMemo(() => (flow && first ? cashFlowTotals(flow.entries, first, asOf) : null), [flow, first, asOf]);

  const waiting = loadGate([...queries, links, marks, credits], { failed: t("cashflow.page.loadWhat") });
  if (waiting) return waiting;
  if (!flow || !all || rows.length === 0) {
    return (
      <>
        <PageHeader title={t("cashflow.page.title")} />
        <EmptyState title={t("cashflow.page.emptyTitle")} hint={t("cashflow.page.emptyHint")} />
      </>
    );
  }

  const open = (ids: string[], label: string) => navigate("/transactions", { state: { ids: [...new Set(ids)], label } satisfies TransactionsRowsState });
  const newest = [...rows].reverse();
  const shown = step === "month" && !allMonths ? newest.slice(0, MONTHS_SHOWN) : newest;
  const current = rows[rows.length - 1]!;
  const last = rows.length > 1 ? rows[rows.length - 2]! : null;
  const kept = keptOfIncome(all, current.netWorth);

  return (
    <>
      <PageHeader
        title={t("cashflow.page.title")}
        subtitle={t("cashflow.page.subtitle", { from: first!, to: asOf })}
        actions={
          <div className="flex gap-1">
            {(Object.keys(STEP_KEY) as CashFlowStep[]).map((s) => (
              <Button
                key={s}
                size="sm"
                variant={step === s ? "primary" : "secondary"}
                aria-pressed={step === s}
                onClick={() => {
                  setStep(s);
                  setPicked(null);
                }}
              >
                {t(STEP_KEY[s])}
              </Button>
            ))}
          </div>
        }
      />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Tile label={t("cashflow.tiles.saved")} value={share(all.savingsRate)} note={t("cashflow.tiles.savedNote", { saved: fmtInrCompact(all.saved), income: fmtInrCompact(all.income) })} />
        <Tile label={t("cashflow.tiles.invested")} value={share(all.investedRate)} note={t("cashflow.tiles.investedNote", { amount: fmtInrCompact(all.invested) })} />
        <Tile label={t("cashflow.tiles.netWorth")} value={kept === null ? "—" : fmtPct(kept.times(100).toNumber())} note={t("cashflow.tiles.netWorthNote", { amount: fmtInrCompact(current.netWorth) })} />
        <RateTile row={current} />
        {last && <RateTile row={last} />}
      </div>
      <Card className="mb-4 p-4">
        <SavingsChart bars={(step === "month" ? rows.slice(-MONTHS_SHOWN) : rows).map((r) => ({ label: r.period.label, totals: r.totals, rate: share(r.totals.savingsRate) }))} />
      </Card>
      <Table>
        <thead>
          <tr>
            <Th>{step === "month" ? t("cashflow.table.month") : t("cashflow.table.year")}</Th>
            <Th right>{t("terms.income")}</Th>
            <Th right>{t("terms.spending")}</Th>
            <Th right>{t("terms.saved")}</Th>
            <Th right>{t("terms.savingsRate")}</Th>
            <Th right>{t("cashflow.period.changeHeader")}</Th>
            <Th right>{t("terms.putIn")}</Th>
            <Th right>{t("terms.takenOut")}</Th>
            <Th right>{t("terms.netInvested")}</Th>
            <Th right>{t("terms.investedRate")}</Th>
            <Th right>{t("terms.gains")}</Th>
            <Th right>{t("terms.netWorth")}</Th>
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => {
            const points = pointsBetween(r.totals, r.before);
            return (
              <Fragment key={r.period.key}>
              <tr className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td>
                  <button
                    type="button"
                    className="font-medium underline decoration-neutral-300 underline-offset-2 hover:decoration-current"
                    aria-expanded={picked === r.period.key}
                    title={t("cashflow.table.open")}
                    onClick={() => setPicked(picked === r.period.key ? null : r.period.key)}
                  >
                    {r.period.label}
                  </button>
                  {r.period.soFar && <span className="ml-1 text-xs text-neutral-500">{t("cashflow.period.soFar")}</span>}
                </Td>
                <Td right>{fmtInrCompact(r.totals.income)}</Td>
                <Td right>{fmtInrCompact(r.totals.spending)}</Td>
                <Td right>{fmtInrCompact(r.totals.saved)}</Td>
                <Td right className="font-medium">
                  {savedMoreThanEarned(r.totals) ? <span title={t("cashflow.table.savedMoreThanEarned")}>—*</span> : share(r.totals.savingsRate)}
                </Td>
                <Td right className={points === null ? "text-neutral-400" : points < 0 ? "text-red-600 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"}>
                  {points === null ? "—" : fmtPoints(points)}
                </Td>
                <Td right>{fmtInrCompact(r.totals.putIn)}</Td>
                <Td right>{fmtInrCompact(r.totals.takenOut)}</Td>
                <Td right>{fmtInrCompact(r.totals.invested)}</Td>
                <Td right>{share(r.totals.investedRate)}</Td>
                <Td right>{fmtInrCompact(r.gains)}</Td>
                <Td right>{fmtInrCompact(r.netWorth)}</Td>
              </tr>
              {picked === r.period.key && (
                <tr>
                  <Td colSpan={12}>
                    <Breakdown row={r} open={open} />
                  </Td>
                </tr>
              )}
              </Fragment>
            );
          })}
        </tbody>
      </Table>
      {shown.length < rows.length && (
        <Button size="sm" className="mt-2" onClick={() => setAllMonths(true)}>
          {t("cashflow.table.showAllMonths", { count: rows.length })}
        </Button>
      )}
      <p className="mt-2 text-xs text-neutral-500">
        {t("cashflow.table.note")}
        {rows.some((r) => savedMoreThanEarned(r.totals)) && ` ${t("cashflow.table.noteSavedMore")}`}
        {flow.unconverted.length > 0 && ` ${t("cashflow.table.noteLeftOut", { count: flow.unconverted.length })}`}
      </p>
      <Payers
        payers={flow.payers}
        wanted={wanted}
        all={allPayers}
        onAll={() => setAllPayers(true)}
        busy={mark.isPending || markCredit.isPending}
        onMark={(p, m) => mark.mutate({ payer: p.name, keys: p.keys, mark: m })}
        credits={credits.data ?? {}}
        onCredit={(p, txn, m) => markCredit.mutate({ payer: p.name, key: creditKey(txn), date: txn.tradeDate, amount: txn.amount.toFixed(2), currency: txn.currency, mark: m })}
        open={open}
      />
      <ErrorText error={mark.error} />
      <ErrorText error={markCredit.error} />
    </>
  );
}

function Tile({ label, value, note }: { label: string; value: string; note: ReactNode }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-neutral-500">{label}</div>
      <div className="num mt-1 text-2xl font-semibold">{value}</div>
      <div className="mt-1 text-xs text-neutral-500">{note}</div>
    </Card>
  );
}

function RateTile({ row }: { row: Row }) {
  const points = pointsBetween(row.totals, row.before);
  return (
    <Tile
      label={row.period.soFar ? t("cashflow.tiles.rateSoFar", { period: row.period.label }) : t("cashflow.tiles.rate", { period: row.period.label })}
      value={share(row.totals.savingsRate)}
      note={
        points === null
          ? t("cashflow.tiles.rateNote", { amount: fmtInrCompact(row.totals.saved) })
          : row.period.soFar
            ? t("cashflow.period.onSameDaysBefore", { change: fmtPoints(points) })
            : t("cashflow.period.onYearBefore", { change: fmtPoints(points) })
      }
    />
  );
}

/** What one period's figures are made of; each opens its rows. */
function Breakdown({ row, open }: { row: Row; open: (ids: string[], label: string) => void }) {
  const totals = row.totals;
  const line = (label: string, kind: FlowKind | "putIn" | "takenOut", value: Dec, note?: string) => (
    <tr>
      <Td>
        {label}
        {note && <span className="ml-2 text-xs text-neutral-500">{note}</span>}
      </Td>
      <Td right>
        {totals.txnIds[kind].length === 0 ? (
          <span className="text-neutral-400">—</span>
        ) : (
          <button type="button" className="num underline decoration-neutral-300 underline-offset-2 hover:decoration-current" onClick={() => open(totals.txnIds[kind], t("cashflow.breakdown.openLabel", { what: label, period: row.period.label }))}>
            {fmtMoney(value, "INR", 0)}
          </button>
        )}
      </Td>
    </tr>
  );
  const sum = (label: string, value: Dec) => (
    <tr className="font-medium">
      <Td>{label}</Td>
      <Td right>{fmtMoney(value, "INR", 0)}</Td>
    </tr>
  );
  return (
    <section className="my-2 max-w-3xl">
      <h2 className="mb-2 text-sm font-semibold">
        {t("cashflow.breakdown.title", { period: row.period.label, from: row.period.from, to: row.period.to })}
      </h2>
      <Table>
        <tbody>
          {line(t("terms.pay"), "pay", totals.pay)}
          {line(t("cashflow.breakdown.interest"), "interest", totals.interest)}
          {line(t("cashflow.breakdown.dividends"), "dividends", totals.dividends)}
          {line(t("cashflow.breakdown.tax"), "tax", totals.tax.neg(), t("cashflow.breakdown.taxNote"))}
          {sum(t("terms.income"), totals.income)}
          {line(t("terms.moneyOut"), "out", totals.out)}
          {line(t("terms.moneyBack"), "otherIn", totals.otherIn.neg(), t("cashflow.breakdown.moneyBackNote"))}
          {sum(t("terms.spending"), totals.spending)}
          {sum(t("terms.saved"), totals.saved)}
          {line(t("terms.putIn"), "putIn", totals.putIn)}
          {line(t("terms.takenOut"), "takenOut", totals.takenOut.neg(), t("cashflow.breakdown.takenOutNote"))}
          {sum(t("terms.netInvested"), totals.invested)}
          {sum(t("cashflow.breakdown.leftInBank"), totals.leftInBank)}
          {line(t("cashflow.breakdown.notCounted"), "notCounted", totals.notCounted, t("cashflow.breakdown.notCountedNote"))}
        </tbody>
      </Table>
    </section>
  );
}

const WHY_KEY: Record<NonNullable<Payer["why"]>, StringKey> = { marked: "cashflow.payers.why.chosen", "own on Spending": "cashflow.payers.why.ownOnSpending", "says pay": "cashflow.payers.why.saysPay", "every month": "cashflow.payers.why.everyMonth" };

interface PayersProps {
  payers: Payer[];
  /** A payer another page asked for: its credits are opened and brought into view, once. */
  wanted: string | null;
  all: boolean;
  onAll: () => void;
  onMark: (p: Payer, m: PayerMark | null) => void;
  credits: CreditMarks;
  onCredit: (p: Payer, txn: Transaction, m: CreditMark | null) => void;
  busy: boolean;
  open: (ids: string[], label: string) => void;
}

function Payers({ payers, wanted, all, onAll, onMark, credits, onCredit, busy, open }: PayersProps) {
  const [listed, setListed] = useViewState<string | null>("payers.listed", null);
  const [shownWanted, setShownWanted] = useViewState("payers.shownWanted", false);
  const asked = wanted === null ? null : (payers.find((p) => p.key === wanted || p.keys.includes(wanted) || payerKey(p.name) === wanted) ?? null);
  const askedRow = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (!asked || shownWanted) return;
    setShownWanted(true);
    setListed(asked.key);
    // after its credits are drawn
    requestAnimationFrame(() => askedRow.current?.scrollIntoView({ block: "start" }));
  }, [asked, shownWanted, setShownWanted, setListed]);
  const sorted = useMemo(
    () => [...payers].sort((x, y) => Number(countsAsIncome(y.counts)) - Number(countsAsIncome(x.counts)) || y.inr.cmp(x.inr)),
    [payers],
  );
  const income = sorted.filter((p) => countsAsIncome(p.counts)).length;
  const first = sorted.slice(0, income + PAYERS_SHOWN);
  // one that was asked for is shown, wherever it comes in the list
  const shown = all || (asked !== null && !first.includes(asked)) ? sorted : first;
  if (sorted.length === 0) return null;
  return (
    <section className="mt-8">
      <h2 className="text-sm font-semibold">{t("cashflow.payers.title")}</h2>
      <p className="mb-2 text-xs text-neutral-500">{t("cashflow.payers.intro", { payAndBack: t("cashflow.payers.counts.payAndBack"), eachCredit: t("cashflow.payers.eachCredit") })}</p>
      <Table>
        <thead>
          <tr>
            <Th>{t("terms.payer")}</Th>
            <Th>{t("cashflow.payers.firstPayment")}</Th>
            <Th>{t("cashflow.payers.lastPayment")}</Th>
            <Th right>{t("terms.total")}</Th>
            <Th>{t("cashflow.payers.countsAs")}</Th>
          </tr>
        </thead>
        <tbody>
          {shown.map((p) => {
            const dates = p.txns.map((x) => x.tradeDate).sort();
            const pay = new Set(p.pay);
            const back = new Set(p.back);
            return (
              <Fragment key={p.key}>
              <tr ref={p === asked ? askedRow : undefined} className="scroll-mt-28 hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td>
                  <span className="font-medium">{p.name}</span> {countsAsIncome(p.counts) && <Badge tone="green">{t("terms.pay")}</Badge>}
                  {p.why && <span className="ml-1 text-xs text-neutral-500">{t(WHY_KEY[p.why])}</span>}
                  {p.back.length > 0 && (
                    <span className="ml-1 text-xs text-neutral-500">
                      {t("cashflow.payers.paidBack", { amount: fmtMoney(p.backInr, "INR", 0), count: p.back.length })}
                    </span>
                  )}
                </Td>
                <Td>{fmtDate(dates[0])}</Td>
                <Td>{fmtDate(dates[dates.length - 1])}</Td>
                <Td right>
                  <button type="button" className="num underline decoration-neutral-300 underline-offset-2 hover:decoration-current" aria-expanded={listed === p.key} title={t("cashflow.payers.eachCredit")} onClick={() => setListed(listed === p.key ? null : p.key)}>
                    {fmtMoney(p.inr, "INR", 0)}
                  </button>
                </Td>
                <Td>
                  <Select
                    aria-label={t("cashflow.payers.countsAsLabel", { payer: p.name })}
                    className="w-44"
                    disabled={busy}
                    value={p.counts}
                    onChange={(e) => onMark(p, e.target.value as PayerMark)}
                  >
                    <option value="income">{t("terms.pay")}</option>
                    <option value="incomeBack">{t("cashflow.payers.counts.payAndBack")}</option>
                    {/* an own account is not pay already: what Spending says of it is undone there */}
                    {!p.ownOnSpending && <option value="other">{t("cashflow.payers.counts.notPay")}</option>}
                    <option value="own">{t("cashflow.payers.counts.own")}</option>
                  </Select>
                  {p.why === "marked" && (
                    <button type="button" className="ml-2 text-xs text-neutral-500 underline underline-offset-2" disabled={busy} onClick={() => onMark(p, null)}>
                      {t("terms.actions.undo")}
                    </button>
                  )}
                  <button type="button" className="ml-2 text-xs text-neutral-500 underline underline-offset-2" aria-expanded={listed === p.key} onClick={() => setListed(listed === p.key ? null : p.key)}>
                    {listed === p.key ? t("cashflow.payers.hideCredits") : t("cashflow.payers.eachCredit")}
                  </button>
                </Td>
              </tr>
              {listed === p.key &&
                [...p.txns]
                  .sort((x, y) => y.tradeDate.localeCompare(x.tradeDate) || y.amount.cmp(x.amount) || x.id.localeCompare(y.id))
                  .map((txn) => {
                    const said = credits[creditKey(txn)];
                    const now = back.has(txn.id) ? "back" : pay.has(txn.id) ? "pay" : "";
                    const amount = fmtMoney(txn.amount, txn.currency, 2);
                    return (
                      <tr key={txn.id} className="bg-neutral-50/60 text-sm dark:bg-neutral-900/40">
                        <Td>
                          <span className="pl-4 text-neutral-500">{now === "back" ? t("cashflow.payers.credit.back") : now === "pay" ? t("terms.pay") : p.counts === "own" ? t("cashflow.payers.credit.fromOwn") : t("cashflow.payers.counts.notPay")}</span>
                        </Td>
                        <Td>{fmtDate(txn.tradeDate)}</Td>
                        <Td />
                        <Td right>
                          <button type="button" className="num underline decoration-neutral-300 underline-offset-2 hover:decoration-current" onClick={() => open([txn.id], t("cashflow.payers.openCreditLabel", { payer: p.name, date: txn.tradeDate }))}>
                            {amount}
                          </button>
                        </Td>
                        <Td>
                          <Select aria-label={t("cashflow.payers.creditCountsAsLabel", { amount, date: txn.tradeDate, payer: p.name })} className="w-44" disabled={busy} value={now} onChange={(e) => onCredit(p, txn, e.target.value as CreditMark)}>
                            {now === "" && <option value="">{p.counts === "own" ? t("cashflow.payers.counts.own") : t("cashflow.payers.counts.notPay")}</option>}
                            <option value="pay">{t("terms.pay")}</option>
                            <option value="back">{t("cashflow.payers.credit.back")}</option>
                          </Select>
                          {said !== undefined && (
                            <button type="button" className="ml-2 text-xs text-neutral-500 underline underline-offset-2" disabled={busy} onClick={() => onCredit(p, txn, null)}>
                              {t("terms.actions.undo")}
                            </button>
                          )}
                        </Td>
                      </tr>
                    );
                  })}
              </Fragment>
            );
          })}
        </tbody>
      </Table>
      {shown.length < sorted.length && (
        <Button size="sm" className="mt-2" onClick={onAll}>
          {t("terms.actions.showAll", { count: sorted.length })}
        </Button>
      )}
    </section>
  );
}
