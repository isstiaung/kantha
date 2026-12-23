import { Fragment, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { cashFlow, cashFlowPeriods, cashFlowTotals, gainsOf, keptOfIncome, yearBefore, type CashFlowPeriod, type CashFlowStep, type CashFlowTotals, type FlowKind, countsAsIncome, creditKey, type CreditMark, type CreditMarks, type Payer, type PayerMark } from "@/core/cashflow";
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
import { SavingsChart } from "./SavingsChart";

const STEPS: Record<CashFlowStep, string> = { fy: "Financial years", year: "Calendar years", month: "Months" };
const PAYERS_SHOWN = 15;
const MONTHS_SHOWN = 24;

/** A share of income as shown: a dash when nothing was earned, and when more was kept than earned (it came from elsewhere). */
function share(rate: Dec | null): string {
  return rate === null || rate.gt(1) ? "—" : fmtPct(rate.times(100).toNumber());
}
const keptMoreThanEarned = (t: CashFlowTotals) => t.saved.gt(0) && t.saved.gt(t.income);

/** Points between two savings rates, when both are shown. */
function pointsBetween(now: CashFlowTotals, before: CashFlowTotals | null): number | null {
  const a = now.savingsRate;
  const b = before?.savingsRate ?? null;
  return a === null || b === null || a.gt(1) || b.gt(1) ? null : a.minus(b).times(100).toNumber();
}
const fmtPoints = (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(1)} pts`;

interface Row {
  period: CashFlowPeriod;
  totals: CashFlowTotals;
  /** The same days a year earlier; null before the ledger's first day. */
  before: CashFlowTotals | null;
  gains: Dec;
  netWorth: Dec;
}

export function CashFlowPage() {
  const { db } = useDb();
  const navigate = useNavigate();
  const { analytics, isLoading, error } = useAnalytics();
  const links = useQuery({ queryKey: ["cashflow", "transferLinks"] as const, queryFn: () => allTransferLinks(db) });
  const marks = useQuery({ queryKey: ["cashflow", "payers"] as const, queryFn: () => payerMarks(db) });
  const credits = useQuery({ queryKey: ["cashflow", "credits"] as const, queryFn: () => creditMarks(db) });
  const mark = useDbMutation((d, p: { payer: string; keys: string[]; mark: PayerMark | null }) => perform(d, "cashflow.payer", p));
  const markCredit = useDbMutation((d, p: { payer: string; key: string; date: string; amount: string; mark: CreditMark | null }) => perform(d, "cashflow.credit", p));
  const [step, setStep] = useState<CashFlowStep>("fy");
  const [picked, setPicked] = useState<string | null>(null);
  const [allPayers, setAllPayers] = useState(false);
  const [allMonths, setAllMonths] = useState(false);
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
    return periods.map((period) => {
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
  }, [flow, first, periods, netWorth]);
  const all = useMemo(() => (flow && first ? cashFlowTotals(flow.entries, first, asOf) : null), [flow, first, asOf]);

  if (error) return loadGate([{ isPending: false, error }], "the cash flow");
  const waiting = loadGate([links, marks, credits], "the cash flow");
  if (waiting) return waiting;
  if (isLoading) return <div className="text-sm text-neutral-500">Loading…</div>;
  if (!flow || !all || rows.length === 0) {
    return (
      <>
        <PageHeader title="Cash flow" />
        <EmptyState title="No ledger yet" hint="Import a bank statement to see what you earned, spent and saved." />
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
        title="Cash flow"
        subtitle={`What you earned, what you saved of it and what you invested, ${fmtDate(first)} to ${fmtDate(asOf)}`}
        actions={
          <div className="flex gap-1">
            {(Object.keys(STEPS) as CashFlowStep[]).map((s) => (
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
                {STEPS[s]}
              </Button>
            ))}
          </div>
        }
      />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Tile label="Saved of all your income" value={share(all.savingsRate)} note={`${fmtInrCompact(all.saved)} of ${fmtInrCompact(all.income)}`} />
        <Tile label="Net invested of all your income" value={share(all.investedRate)} note={`${fmtInrCompact(all.invested)} put in, less what was taken out`} />
        <Tile label="Net worth to all your income" value={kept === null ? "—" : fmtPct(kept.times(100).toNumber())} note={`${fmtInrCompact(current.netWorth)} today: what you saved and what it gained`} />
        <RateTile row={current} />
        {last && <RateTile row={last} />}
      </div>
      <Card className="mb-4 p-4">
        <SavingsChart bars={(step === "month" ? rows.slice(-MONTHS_SHOWN) : rows).map((r) => ({ label: r.period.label, totals: r.totals, rate: share(r.totals.savingsRate) }))} />
      </Card>
      <Table>
        <thead>
          <tr>
            <Th>{step === "month" ? "Month" : "Year"}</Th>
            <Th right>Income</Th>
            <Th right>Spending</Th>
            <Th right>Saved</Th>
            <Th right>Savings rate</Th>
            <Th right>On a year before</Th>
            <Th right>Put in</Th>
            <Th right>Taken out</Th>
            <Th right>Net invested</Th>
            <Th right>Of income</Th>
            <Th right>Gains</Th>
            <Th right>Net worth</Th>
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
                    title="What the figures are made of"
                    onClick={() => setPicked(picked === r.period.key ? null : r.period.key)}
                  >
                    {r.period.label}
                  </button>
                  {r.period.soFar && <span className="ml-1 text-xs text-neutral-500">so far</span>}
                </Td>
                <Td right>{fmtInrCompact(r.totals.income)}</Td>
                <Td right>{fmtInrCompact(r.totals.spending)}</Td>
                <Td right>{fmtInrCompact(r.totals.saved)}</Td>
                <Td right className="font-medium">
                  {keptMoreThanEarned(r.totals) ? <span title="More was kept than was earned: money that is not income came in. Open the row to see it.">—*</span> : share(r.totals.savingsRate)}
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
          Show all {rows.length} months
        </Button>
      )}
      <p className="mt-2 text-xs text-neutral-500">
        Saved = income − spending. Income is what reached you, less tax you paid yourself. Spending is money out less money that came back (refunds, people paying you back). Net invested is what you put into investments less what you took out (sold, matured or withdrawn). Saved money is either invested or left in the bank. Gains are the rest of the change in net worth: prices,
        exchange rates and units received without paying. A year not over yet is compared with the same days a year before.
        {rows.some((r) => keptMoreThanEarned(r.totals)) && " * More was kept than was earned: money that is not counted as income came in."}
        {flow.unconverted.length > 0 && ` ${flow.unconverted.length} row${flow.unconverted.length === 1 ? " is" : "s are"} left out for want of an exchange rate.`}
      </p>
      <Payers
        payers={flow.payers}
        all={allPayers}
        onAll={() => setAllPayers(true)}
        busy={mark.isPending || markCredit.isPending}
        onMark={(p, m) => mark.mutate({ payer: p.name, keys: p.keys, mark: m })}
        credits={credits.data ?? {}}
        onCredit={(p, t, m) => markCredit.mutate({ payer: p.name, key: creditKey(t), date: t.tradeDate, amount: t.amount.toFixed(2), mark: m })}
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
      label={`Savings rate, ${row.period.label}${row.period.soFar ? " so far" : ""}`}
      value={share(row.totals.savingsRate)}
      note={points === null ? `${fmtInrCompact(row.totals.saved)} saved` : `${fmtPoints(points)} on ${row.period.soFar ? "the same days a year" : "the year"} before`}
    />
  );
}

/** What one period's figures are made of; each opens its rows. */
function Breakdown({ row, open }: { row: Row; open: (ids: string[], label: string) => void }) {
  const t = row.totals;
  const line = (label: string, kind: FlowKind | "putIn" | "takenOut", value: Dec, note?: string) => (
    <tr>
      <Td>
        {label}
        {note && <span className="ml-2 text-xs text-neutral-500">{note}</span>}
      </Td>
      <Td right>
        {t.txnIds[kind].length === 0 ? (
          <span className="text-neutral-400">—</span>
        ) : (
          <button type="button" className="num underline decoration-neutral-300 underline-offset-2 hover:decoration-current" onClick={() => open(t.txnIds[kind], `${label} · ${row.period.label}`)}>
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
        {row.period.label}, {fmtDate(row.period.from)} to {fmtDate(row.period.to)}
      </h2>
      <Table>
        <tbody>
          {line("Pay", "pay", t.pay)}
          {line("Interest", "interest", t.interest)}
          {line("Dividends", "dividends", t.dividends)}
          {line("Tax you paid", "tax", t.tax.neg(), "income tax and GST paid to the government from your bank, less refunds")}
          {sum("Income", t.income)}
          {line("Money out", "out", t.out)}
          {line("Other money in", "otherIn", t.otherIn.neg(), "refunds and people paying you back; also payments into investments whose bank row is not linked, which cancel against money out")}
          {sum("Spending", t.spending)}
          {sum("Saved", t.saved)}
          {line("Put into investments", "putIn", t.putIn)}
          {line("Taken out of investments", "takenOut", t.takenOut.neg(), "sold, matured or withdrawn")}
          {sum("Invested, net", t.invested)}
          {sum("Left in the bank", t.leftInBank)}
          {line("Not counted", "notCounted", t.notCounted, "opening balances, and moves with your own accounts that are not in the app")}
        </tbody>
      </Table>
    </section>
  );
}

const WHY: Record<NonNullable<Payer["why"]>, string> = { marked: "you marked it", "says pay": "the bank's text says it is pay", "every month": "pays every month" };

interface PayersProps {
  payers: Payer[];
  all: boolean;
  onAll: () => void;
  onMark: (p: Payer, m: PayerMark | null) => void;
  credits: CreditMarks;
  onCredit: (p: Payer, t: Transaction, m: CreditMark | null) => void;
  busy: boolean;
  open: (ids: string[], label: string) => void;
}

function Payers({ payers, all, onAll, onMark, credits, onCredit, busy, open }: PayersProps) {
  const [listed, setListed] = useState<string | null>(null);
  const sorted = useMemo(
    () => [...payers].sort((x, y) => Number(countsAsIncome(y.counts)) - Number(countsAsIncome(x.counts)) || y.inr.cmp(x.inr)),
    [payers],
  );
  const income = sorted.filter((p) => countsAsIncome(p.counts)).length;
  const shown = all ? sorted : sorted.slice(0, income + PAYERS_SHOWN);
  if (sorted.length === 0) return null;
  return (
    <section className="mt-8">
      <h2 className="text-sm font-semibold">Who pays you</h2>
      <p className="mb-2 text-xs text-neutral-500">Someone who pays by bank transfer three months in a row, or whose payment says it is pay, counts as income. A credit that names nobody is listed by its text. Change any that is wrong; it stays that way. A payer who also pays back what you spent for them (expenses, invoices you passed on): choose "Income, and pays me back", and its regular amount (one it paid in two or more months) stays pay while its one-off amounts come off your spending instead. A bonus or a first payment at a new rate is a one-off amount too: "Each credit" lists a payer's credits, to say of any one whether it was pay or money paid back.</p>
      <Table>
        <thead>
          <tr>
            <Th>Payer</Th>
            <Th>From</Th>
            <Th>To</Th>
            <Th right>Total</Th>
            <Th>Counts as</Th>
          </tr>
        </thead>
        <tbody>
          {shown.map((p) => {
            const dates = p.txns.map((t) => t.tradeDate).sort();
            const pay = new Set(p.pay);
            const back = new Set(p.back);
            return (
              <Fragment key={p.key}>
              <tr className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td>
                  <span className="font-medium">{p.name}</span> {countsAsIncome(p.counts) && <Badge tone="green">income</Badge>}
                  {p.why && <span className="ml-1 text-xs text-neutral-500">{WHY[p.why]}</span>}
                  {p.back.length > 0 && (
                    <span className="ml-1 text-xs text-neutral-500">
                      {fmtMoney(p.backInr, "INR", 0)} of it paid back to you, in {p.back.length} credit{p.back.length === 1 ? "" : "s"}
                    </span>
                  )}
                </Td>
                <Td>{fmtDate(dates[0])}</Td>
                <Td>{fmtDate(dates[dates.length - 1])}</Td>
                <Td right>
                  <button type="button" className="num underline decoration-neutral-300 underline-offset-2 hover:decoration-current" onClick={() => open(p.txns.map((t) => t.id), `From ${p.name}`)}>
                    {fmtMoney(p.inr, "INR", 0)}
                  </button>
                </Td>
                <Td>
                  <Select
                    aria-label={`What ${p.name} counts as`}
                    className="w-44"
                    disabled={busy}
                    value={p.counts}
                    onChange={(e) => onMark(p, e.target.value as PayerMark)}
                  >
                    <option value="income">Income</option>
                    <option value="incomeBack">Income, and pays me back</option>
                    <option value="other">Not income</option>
                    <option value="own">My own account</option>
                  </Select>
                  {p.why === "marked" && (
                    <button type="button" className="ml-2 text-xs text-neutral-500 underline underline-offset-2" disabled={busy} onClick={() => onMark(p, null)}>
                      Undo
                    </button>
                  )}
                  <button type="button" className="ml-2 text-xs text-neutral-500 underline underline-offset-2" aria-expanded={listed === p.key} onClick={() => setListed(listed === p.key ? null : p.key)}>
                    {listed === p.key ? "Hide credits" : "Each credit"}
                  </button>
                </Td>
              </tr>
              {listed === p.key &&
                [...p.txns]
                  .sort((x, y) => y.tradeDate.localeCompare(x.tradeDate) || y.amount.cmp(x.amount) || x.id.localeCompare(y.id))
                  .map((t) => {
                    const said = credits[creditKey(t)];
                    const now = back.has(t.id) ? "back" : pay.has(t.id) ? "pay" : "";
                    return (
                      <tr key={t.id} className="bg-neutral-50/60 text-sm dark:bg-neutral-900/40">
                        <Td>
                          <span className="pl-4 text-neutral-500">{now === "back" ? "Paid back to you" : now === "pay" ? "Pay" : p.counts === "own" ? "From your own account" : "Not income"}</span>
                        </Td>
                        <Td>{fmtDate(t.tradeDate)}</Td>
                        <Td />
                        <Td right>
                          <button type="button" className="num underline decoration-neutral-300 underline-offset-2 hover:decoration-current" onClick={() => open([t.id], `From ${p.name}, ${fmtDate(t.tradeDate)}`)}>
                            {fmtMoney(t.amount, t.currency, 2)}
                          </button>
                        </Td>
                        <Td>
                          <Select aria-label={`What ${fmtMoney(t.amount, t.currency, 2)} of ${fmtDate(t.tradeDate)} from ${p.name} counts as`} className="w-44" disabled={busy} value={now} onChange={(e) => onCredit(p, t, e.target.value as CreditMark)}>
                            {now === "" && <option value="">{p.counts === "own" ? "My own account" : "Not income"}</option>}
                            <option value="pay">Pay</option>
                            <option value="back">Paid back to me</option>
                          </Select>
                          {said !== undefined && (
                            <button type="button" className="ml-2 text-xs text-neutral-500 underline underline-offset-2" disabled={busy} onClick={() => onCredit(p, t, null)}>
                              Undo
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
          Show all {sorted.length}
        </Button>
      )}
    </section>
  );
}
