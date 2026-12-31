import { Fragment, useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { cashFlow, cashFlowPeriods, payerMarkOf, yearBefore, type CashFlowStep, type PayerMark } from "@/core/cashflow";
import { creditMarks, payerMarks } from "@/core/cashflow/marks";
import { allTransferLinks } from "@/core/credits";
import { perform } from "@/core/decisions";
import { ZERO, type Dec } from "@/core/model/decimal";
import { daysBetween, today, type IsoDate } from "@/core/model/dates";
import { biggest, byCategory, byMonth, byParty, categoryLabel, MARKABLE, spending, spendTotal, reimbursedBy, type PartyLine, type SpendCategory, type Spending, type SpendParty } from "@/core/spending";
import { merchantMarks } from "@/core/spending/marks";
import { useDb } from "@/app/DbProvider";
import { useDbMutation } from "@/app/queries";
import { useAnalytics } from "@/features/returns/useAnalytics";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";
import { Badge, Button, Card, EmptyState, ErrorText, loadGate, PageHeader, Select, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtInrCompact, fmtMoney, fmtPct } from "@/ui/format";
import { t, type StringKey } from "@/strings";
import { month as monthLabel, percentChange } from "@/strings/format";
import { SpendingChart, type MonthBar } from "./SpendingChart";
import { useViewState } from "@/app/viewState";
import type { CashFlowOpenState } from "@/features/cashflow/CashFlowPage";

const STEP_KEY: Record<CashFlowStep, StringKey> = { fy: "cashflow.steps.fy", year: "cashflow.steps.year", month: "cashflow.steps.month" };
const ALL = "all";
const PARTIES_SHOWN = 25;
const IN_CATEGORY_SHOWN = 15;
const BIGGEST_SHOWN = 20;
const CHART_MONTHS = 24;

type Filed = { merchant: string; keys: string[]; category: SpendCategory | null };
/** A payee that is no spending: your own account or investment that the app does not have. */
type Own = { payee: string; keys: string[]; own: boolean };
/** The choice in a payee's category list that says so; no category has this name. */
const NOT_SPENDING = "notSpending";
/** What money from a payee may still count as, as said on Cash flow, though what is sent there is no spending. */
const PAY_KEY: Partial<Record<PayerMark, StringKey>> = { income: "terms.pay", incomeBack: "cashflow.payers.counts.payAndBack" };
type Open = (ids: string[], label: string) => void;

/** Every calendar month from one day's to another's, oldest first. */
function monthsBetween(from: IsoDate, to: IsoDate): string[] {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const end = to.slice(0, 7);
  for (;;) {
    const month = `${y}-${String(m).padStart(2, "0")}`;
    if (month > end) return out;
    out.push(month);
    if (++m > 12) {
      m = 1;
      y++;
    }
  }
}

/** A change on the year before as a share of it; null when there was nothing to compare with. */
function changeOn(now: Dec, before: Dec | undefined): number | null {
  return before === undefined || !before.gt(0) ? null : now.minus(before).div(before).times(100).toNumber();
}
const fmtChange = (n: number): string => percentChange(n);

export function SpendingPage() {
  const { db } = useDb();
  const navigate = useNavigate();
  const { analytics, queries } = useAnalytics();
  const links = useQuery({ queryKey: ["cashflow", "transferLinks"] as const, queryFn: () => allTransferLinks(db) });
  const payers = useQuery({ queryKey: ["cashflow", "payers"] as const, queryFn: () => payerMarks(db) });
  const credits = useQuery({ queryKey: ["cashflow", "credits"] as const, queryFn: () => creditMarks(db) });
  const marks = useQuery({ queryKey: ["spending", "merchants"] as const, queryFn: () => merchantMarks(db) });
  const file = useDbMutation((d, p: Filed) => perform(d, "spending.merchant", p));
  const own = useDbMutation((d, p: Own) => perform(d, "spending.own", p));
  const [step, setStep] = useViewState<CashFlowStep>("step", "fy");
  /** A period's key, ALL, or null for the period today falls in. */
  const [picked, setPicked] = useViewState<string | null>("picked", null);
  const [openCategory, setOpenCategory] = useViewState<SpendCategory | null>("openCategory", null);
  const [allInCategory, setAllInCategory] = useViewState("allInCategory", false);
  const [allParties, setAllParties] = useViewState("allParties", false);
  const asOf = today();

  const spent = useMemo<Spending | null>(() => {
    if (!analytics || !links.data || !payers.data || !credits.data || !marks.data) return null;
    const { accounts, transactions } = analytics.input;
    const flow = cashFlow({ accounts, transactions, links: links.data, marks: payers.data, credits: credits.data, rate: (c, d) => analytics.ctx.fx.rate(c, analytics.ctx.baseCurrency, d) });
    return spending({ accounts, transactions, links: links.data, entries: flow.entries, marks: marks.data });
  }, [analytics, links.data, payers.data, credits.data, marks.data]);
  const first = analytics?.earliest ?? null;
  const periods = useMemo(() => (first ? cashFlowPeriods(step, first, asOf) : []), [first, step, asOf]);

  const range = useMemo(() => {
    if (!first || periods.length === 0) return null;
    if (picked === ALL) return { key: ALL, label: t("spending.page.allTime"), from: first, to: asOf, soFar: true, before: null as { from: IsoDate; to: IsoDate } | null };
    const p = periods.find((x) => x.key === picked) ?? periods[periods.length - 1]!;
    const prior = yearBefore(p);
    return { key: p.key, label: step === "month" ? monthLabel(p.label) : p.label, from: p.from < first ? first : p.from, to: p.to, soFar: p.soFar, before: prior.to >= first ? prior : null };
  }, [first, periods, picked, asOf, step]);

  const view = useMemo(() => {
    if (!spent || !range) return null;
    const { from, to } = range;
    const total = spendTotal(spent.items, from, to);
    const months = byMonth(spent.items, from, to);
    const byMonthKey = new Map(months.map((m) => [m.month, m]));
    const span = monthsBetween(from, to);
    const bars: MonthBar[] = (range.key === ALL ? span.slice(-CHART_MONTHS) : span).map((month) => ({ month, label: monthLabel(month), inr: byMonthKey.get(month)?.inr ?? ZERO }));
    const topMonth = months.reduce<(typeof months)[number] | null>((best, m) => (best === null || m.inr.gt(best.inr) ? m : best), null);
    const categories = byCategory(spent.items, from, to);
    const before = range.before ? new Map(byCategory(spent.items, range.before.from, range.before.to).map((c) => [c.category, c.inr])) : null;
    const totalBefore = range.before ? spendTotal(spent.items, range.before.from, range.before.to) : null;
    // payees that are no spending: every one of them, whenever its transactions were, with what falls in these days
    const asideNow = new Map(byParty({ ...spent, items: spent.aside }, from, to).map((l) => [l.party.key, l]));
    const notSpending = [...new Set(spent.aside.map((i) => i.party))]
      .flatMap((key): { party: SpendParty; line: PartyLine | null }[] => {
        const party = spent.parties.get(key);
        return party ? [{ party, line: asideNow.get(key) ?? null }] : [];
      })
      .sort((a, b) => (b.line?.inr ?? ZERO).cmp(a.line?.inr ?? ZERO) || Number(b.line !== null) - Number(a.line !== null) || a.party.name.localeCompare(b.party.name));
    return {
      total,
      perMonth: total.div((daysBetween(from, to) + 1) / (365.25 / 12)),
      bars,
      topMonth,
      categories,
      before,
      totalBefore,
      parties: byParty(spent, from, to),
      notSpending,
      inCategory: openCategory ? byParty(spent, from, to, openCategory) : [],
      biggest: biggest(spent.items, from, to, BIGGEST_SHOWN),
    };
  }, [spent, range, openCategory]);

  const waiting = loadGate([...queries, links, payers, credits, marks], { failed: t("spending.page.loadWhat") });
  if (waiting) return waiting;
  if (!spent || !range || !view || !first || (spent.items.length === 0 && spent.aside.length === 0)) {
    return (
      <>
        <PageHeader title={t("terms.spending")} />
        <EmptyState title={t("spending.page.emptyTitle")} hint={t("spending.page.emptyHint")} />
      </>
    );
  }

  const open: Open = (ids, label) => navigate("/transactions", { state: { ids: [...new Set(ids)], label } satisfies TransactionsRowsState });
  const nameOf = (key: string) => spent.parties.get(key)?.name ?? key;
  const stillPay = (party: SpendParty): StringKey | null => {
    const mark = payerMarkOf(party.keys, payers.data ?? {});
    return mark ? (PAY_KEY[mark] ?? null) : null;
  };
  const top = view.biggest[0] ?? null;
  const shownParties = allParties ? view.parties : view.parties.slice(0, PARTIES_SHOWN);
  const shownInCategory = allInCategory ? view.inCategory : view.inCategory.slice(0, IN_CATEGORY_SHOWN);
  const onFile = (l: PartyLine, category: SpendCategory | null) => file.mutate({ merchant: l.party.name, keys: l.party.keys, category });
  const busy = file.isPending || own.isPending;
  const pick = (key: string | null) => {
    setPicked(key);
    setOpenCategory(null);
    setAllInCategory(false);
    setAllParties(false);
  };
  const changeOfTotal = changeOn(view.total, view.totalBefore ?? undefined);

  return (
    <>
      <PageHeader
        title={t("terms.spending")}
        subtitle={t("spending.page.subtitle", { from: range.from, to: range.to })}
        actions={
          <div className="flex flex-wrap items-center gap-1">
            {(Object.keys(STEP_KEY) as CashFlowStep[]).map((s) => (
              <Button
                key={s}
                size="sm"
                variant={step === s ? "primary" : "secondary"}
                aria-pressed={step === s}
                onClick={() => {
                  setStep(s);
                  pick(picked === ALL ? ALL : null);
                }}
              >
                {t(STEP_KEY[s])}
              </Button>
            ))}
            <Select aria-label={t("terms.period")} className="ml-2 w-44" value={range.key} onChange={(e) => pick(e.target.value)}>
              {[...periods].reverse().map((p) => {
                const period = step === "month" ? monthLabel(p.label) : p.label;
                return (
                  <option key={p.key} value={p.key}>
                    {p.soFar ? t("cashflow.period.labelSoFar", { period }) : period}
                  </option>
                );
              })}
              <option value={ALL}>{t("spending.page.allTime")}</option>
            </Select>
          </div>
        }
      />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile
          label={range.soFar && range.key !== ALL ? t("spending.tiles.spentSoFar", { period: range.label }) : t("spending.tiles.spent", { period: range.label })}
          value={fmtInrCompact(view.total)}
          note={
            changeOfTotal === null
              ? fmtMoney(view.total, "INR", 0)
              : range.soFar
                ? t("cashflow.period.onSameDaysBefore", { change: fmtChange(changeOfTotal) })
                : t("cashflow.period.onYearBefore", { change: fmtChange(changeOfTotal) })
          }
        />
        <Tile label={t("spending.tiles.perMonth")} value={fmtInrCompact(view.perMonth)} note={t("spending.tiles.perMonthNote")} />
        <Tile label={t("spending.tiles.topMonth")} value={view.topMonth ? monthLabel(view.topMonth.month) : "—"} note={view.topMonth ? fmtMoney(view.topMonth.inr, "INR", 0) : ""} />
        <Tile label={t("spending.tiles.biggest")} value={top ? fmtInrCompact(top.inr) : "—"} note={top ? t("spending.tiles.biggestNote", { payee: nameOf(top.party), date: top.date }) : ""} />
      </div>

      <h2 className="mb-2 text-sm font-semibold">{t("spending.when.title")}</h2>
      <Card className="mb-6 p-4">
        <SpendingChart bars={view.bars} />
        {range.key === ALL && <p className="mt-1 text-xs text-neutral-500">{t("spending.when.lastMonths", { count: view.bars.length })}</p>}
      </Card>

      <h2 className="mb-2 text-sm font-semibold">{t("spending.what.title")}</h2>
      <Table>
        <thead>
          <tr>
            <Th>{t("spending.category")}</Th>
            <Th right>{t("terms.amount")}</Th>
            <Th right>{t("spending.what.ofTotal")}</Th>
            <Th right>{t("terms.transactions")}</Th>
            <Th right>{t("cashflow.period.changeHeader")}</Th>
          </tr>
        </thead>
        <tbody>
          {view.categories.map((c) => {
            const change = view.before ? changeOn(c.inr, view.before.get(c.category)) : null;
            const isOpen = openCategory === c.category;
            return (
              <Fragment key={c.category}>
                <tr className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                  <Td>
                    <button
                      type="button"
                      className="font-medium underline decoration-neutral-300 underline-offset-2 hover:decoration-current"
                      aria-expanded={isOpen}
                      title={t("spending.what.open")}
                      onClick={() => {
                        setOpenCategory(isOpen ? null : c.category);
                        setAllInCategory(false);
                      }}
                    >
                      {categoryLabel(c.category)}
                    </button>
                  </Td>
                  <Td right>
                    <Amount value={c.inr} onClick={() => open(c.txnIds, t("spending.labels.categoryPeriod", { category: categoryLabel(c.category), period: range.label }))} />
                  </Td>
                  <Td right>{view.total.gt(0) && c.inr.gt(0) ? fmtPct(c.inr.div(view.total).times(100).toNumber()) : "—"}</Td>
                  <Td right>{c.count}</Td>
                  <Td right className={change === null ? "text-neutral-400" : ""}>
                    {change === null ? "—" : fmtChange(change)}
                  </Td>
                </tr>
                {isOpen && (
                  <tr>
                    <Td colSpan={5}>
                      <section className="my-2 max-w-3xl">
                        <Table>
                          <thead>
                            <tr>
                              <Th>{t("spending.what.whoHeader", { category: categoryLabel(c.category) })}</Th>
                              <Th right>{t("terms.transactions")}</Th>
                              <Th right>{t("terms.amount")}</Th>
                            </tr>
                          </thead>
                          <tbody>
                            {shownInCategory.map((l) => (
                              <tr key={l.party.key}>
                                <Td>{l.party.name}</Td>
                                <Td right>{l.count}</Td>
                                <Td right>
                                  <Amount value={l.inr} onClick={() => open(l.txnIds, t("spending.labels.payeeCategoryPeriod", { payee: l.party.name, category: categoryLabel(c.category), period: range.label }))} />
                                </Td>
                              </tr>
                            ))}
                          </tbody>
                        </Table>
                        {shownInCategory.length < view.inCategory.length && (
                          <Button size="sm" className="mt-2" onClick={() => setAllInCategory(true)}>
                            {t("terms.actions.showAll", { count: view.inCategory.length })}
                          </Button>
                        )}
                      </section>
                    </Td>
                  </tr>
                )}
              </Fragment>
            );
          })}
          <tr className="font-medium">
            <Td>{t("spending.spent")}</Td>
            <Td right>
              <span className="num">{fmtMoney(view.total, "INR", 0)}</span>
            </Td>
            <Td right />
            <Td right>{view.categories.reduce((n, c) => n + c.count, 0)}</Td>
            <Td right className={changeOfTotal === null ? "text-neutral-400" : ""}>
              {changeOfTotal === null ? "—" : fmtChange(changeOfTotal)}
            </Td>
          </tr>
        </tbody>
      </Table>
      <p className="mt-2 text-xs text-neutral-500">
        {t("spending.what.note")}
      </p>

      <section className="mt-8">
        <h2 className="text-sm font-semibold">{t("spending.who.title")}</h2>
        <p className="mb-1 text-xs text-neutral-500">{t("spending.who.intro")}</p>
        <p className="mb-2 text-xs text-neutral-500">{t("spending.who.notSpendingHint", { option: t("spending.who.notSpending"), pay: t("terms.pay") })}</p>
        <Table>
          <thead>
            <tr>
              <Th>{t("terms.payee")}</Th>
              <Th>{t("spending.category")}</Th>
              <Th right>{t("terms.transactions")}</Th>
              <Th>{t("cashflow.payers.firstPayment")}</Th>
              <Th>{t("cashflow.payers.lastPayment")}</Th>
              <Th right>{t("terms.total")}</Th>
            </tr>
          </thead>
          <tbody>
            {shownParties.map((l) => (
              <tr key={l.party.key} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td>
                  <span className="font-medium">{l.party.name}</span> {l.party.marked && <Badge tone="blue">{t("spending.who.filedByYou")}</Badge>}
                </Td>
                <Td>
                  {l.party.fixed ? (
                    <>
                      <span className="text-neutral-500">{categoryLabel(l.category)}</span>
                      {/* which of a payer's credits are pay and which are reimbursements is said on Cash flow: straight to that payer there */}
                      {reimbursedBy(l.party) !== null && (
                        <button
                          type="button"
                          className="ml-2 text-xs text-neutral-500 underline underline-offset-2"
                          onClick={() => navigate("/cash-flow", { state: { payer: reimbursedBy(l.party)! } satisfies CashFlowOpenState })}
                        >
                          {t("spending.who.changeReimbursements")}
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <Select
                        aria-label={t("spending.who.filedUnderLabel", { payee: l.party.name })}
                        className="w-64"
                        disabled={busy}
                        value={l.category}
                        onChange={(e) => (e.target.value === NOT_SPENDING ? own.mutate({ payee: l.party.name, keys: l.party.keys, own: true }) : onFile(l, e.target.value as SpendCategory))}
                      >
                        {!MARKABLE.includes(l.category) && <option value={l.category}>{categoryLabel(l.category)}</option>}
                        {MARKABLE.map((c) => (
                          <option key={c} value={c}>
                            {categoryLabel(c)}
                          </option>
                        ))}
                        <option value={NOT_SPENDING}>{t("spending.who.notSpending")}</option>
                      </Select>
                      {l.party.marked && (
                        <button type="button" className="ml-2 text-xs text-neutral-500 underline underline-offset-2" disabled={busy} onClick={() => onFile(l, null)}>
                          {t("terms.actions.undo")}
                        </button>
                      )}
                    </>
                  )}
                </Td>
                <Td right>{l.count}</Td>
                <Td>{fmtDate(l.first)}</Td>
                <Td>{fmtDate(l.last)}</Td>
                <Td right>
                  <Amount value={l.inr} onClick={() => open(l.txnIds, t("spending.labels.payeePeriod", { payee: l.party.name, period: range.label }))} />
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
        {shownParties.length < view.parties.length && (
          <Button size="sm" className="mt-2" onClick={() => setAllParties(true)}>
            {t("terms.actions.showAll", { count: view.parties.length })}
          </Button>
        )}
        <ErrorText error={file.error} />
        <ErrorText error={own.error} />
      </section>

      {view.notSpending.length > 0 && (
        <section className="mt-8">
          <h2 className="text-sm font-semibold">{t("spending.own.title")}</h2>
          <p className="mb-2 text-xs text-neutral-500">{t("spending.own.intro", { notCounted: t("cashflow.breakdown.notCounted") })}</p>
          <Table>
            <thead>
              <tr>
                <Th>{t("terms.payee")}</Th>
                <Th right>{t("terms.transactions")}</Th>
                <Th>{t("cashflow.payers.firstPayment")}</Th>
                <Th>{t("cashflow.payers.lastPayment")}</Th>
                <Th right>{t("terms.total")}</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {view.notSpending.map(({ party, line }) => (
                <tr key={party.key} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                  <Td>
                    <span className="font-medium">{party.name}</span>
                    {stillPay(party) && <div className="text-xs text-neutral-500">{t("spending.own.stillPay", { countsAs: t(stillPay(party)!) })}</div>}
                  </Td>
                  <Td right>{line?.count ?? 0}</Td>
                  <Td>{line ? fmtDate(line.first) : "—"}</Td>
                  <Td>{line ? fmtDate(line.last) : "—"}</Td>
                  <Td right>
                    {line ? (
                      <Amount value={line.inr} onClick={() => open(line.txnIds, t("spending.labels.payeeNotSpendingPeriod", { payee: party.name, period: range.label }))} />
                    ) : (
                      <span className="num text-neutral-400">{fmtMoney(ZERO, "INR", 0)}</span>
                    )}
                  </Td>
                  <Td>
                    <button
                      type="button"
                      className="text-xs text-neutral-500 underline underline-offset-2"
                      aria-label={t("spending.own.undoLabel", { payee: party.name })}
                      disabled={busy}
                      onClick={() => own.mutate({ payee: party.name, keys: party.ownBy, own: false })}
                    >
                      {t("terms.actions.undo")}
                    </button>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      )}

      {view.biggest.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-2 text-sm font-semibold">{t("spending.biggest.title")}</h2>
          <Table>
            <thead>
              <tr>
                <Th>{t("terms.date")}</Th>
                <Th>{t("terms.payee")}</Th>
                <Th>{t("spending.category")}</Th>
                <Th right>{t("terms.amount")}</Th>
              </tr>
            </thead>
            <tbody>
              {view.biggest.map((i, n) => (
                <tr key={`${i.txnId}:${n}`} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                  <Td>{fmtDate(i.date)}</Td>
                  <Td>{nameOf(i.party)}</Td>
                  <Td>{categoryLabel(i.category)}</Td>
                  <Td right>
                    <Amount value={i.inr} onClick={() => open([i.txnId], t("spending.labels.payeeDate", { payee: nameOf(i.party), date: i.date }))} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          <p className="mt-2 text-xs text-neutral-500">{t("spending.biggest.note")}</p>
        </section>
      )}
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

/** An amount that opens its rows. */
function Amount({ value, onClick }: { value: Dec; onClick: () => void }) {
  return (
    <button type="button" className="num underline decoration-neutral-300 underline-offset-2 hover:decoration-current" title={t("spending.openTransactions")} onClick={onClick}>
      {fmtMoney(value, "INR", 0)}
    </button>
  );
}
