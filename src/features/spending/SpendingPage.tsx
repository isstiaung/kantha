import { Fragment, useMemo, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { cashFlowPeriods, payerMarkOf, yearBefore, type CashFlowStep, type PayerMark } from "@/core/cashflow";
import { perform } from "@/core/decisions";
import { ZERO, type Dec } from "@/core/model/decimal";
import { daysBetween, today, type IsoDate } from "@/core/model/dates";
import { biggest, byCategory, byMonth, byParty, categoryLabel, claimSplit, MARKABLE, ownItems, spendTotal, stillOwed, reimbursedBy, type PartyLine, type SpendCategory, type SpendParty } from "@/core/spending";
import { useDbMutation } from "@/app/queries";
import { useSpent } from "./useSpent";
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
/** A payee whose every payment is to be reimbursed, or no longer. */
type Claimed = { payee: string; keys: string[]; claim: boolean };
/** Whose spending the page shows: the owner's own (what is to be reimbursed, and what was, left out), or all of it as Cash flow counts it. */
type Whose = "own" | "all";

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
  const navigate = useNavigate();
  const { spent, analytics, payers, queries } = useSpent();
  const file = useDbMutation((d, p: Filed) => perform(d, "spending.merchant", p));
  const own = useDbMutation((d, p: Own) => perform(d, "spending.own", p));
  const claim = useDbMutation((d, p: Claimed) => perform(d, "spending.claim", p));
  const [whoseSaid, setWhose] = useViewState<Whose | null>("whose", null);
  const [step, setStep] = useViewState<CashFlowStep>("step", "fy");
  /** A period's key, ALL, or null for the period today falls in. */
  const [picked, setPicked] = useViewState<string | null>("picked", null);
  const [openCategory, setOpenCategory] = useViewState<SpendCategory | null>("openCategory", null);
  const [allInCategory, setAllInCategory] = useViewState("allInCategory", false);
  const [allParties, setAllParties] = useViewState("allParties", false);
  const asOf = today();

  // there is a choice only once something is to be reimbursed, or was: until then all of it is the owner's own
  const hasSplit = useMemo(() => spent?.items.some((i) => i.claim || i.back) ?? false, [spent]);
  // until the owner marks something, the page is what it always was: everything, as Cash flow counts it
  const anyClaim = useMemo(() => spent?.items.some((i) => i.claim) ?? false, [spent]);
  const whose: Whose = !hasSplit ? "all" : (whoseSaid ?? (anyClaim ? "own" : "all"));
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
    // the owner's own spending leaves out what is to be reimbursed and what was; every figure below is of these items
    const items = whose === "own" ? ownItems(spent.items) : spent.items;
    const shown = { ...spent, items };
    const total = spendTotal(items, from, to);
    const months = byMonth(items, from, to);
    const byMonthKey = new Map(months.map((m) => [m.month, m]));
    // beside the owner's own, what is to be reimbursed of each month's spending
    const claimByMonth = new Map(whose === "own" ? byMonth(spent.items, from, to).map((m) => [m.month, m.claim]) : []);
    const span = monthsBetween(from, to);
    const bars: MonthBar[] = (range.key === ALL ? span.slice(-CHART_MONTHS) : span).map((month) => ({ month, label: monthLabel(month), inr: byMonthKey.get(month)?.inr ?? ZERO, claim: claimByMonth.get(month) ?? ZERO }));
    const topMonth = months.reduce<(typeof months)[number] | null>((best, m) => (best === null || m.inr.gt(best.inr) ? m : best), null);
    const categories = byCategory(items, from, to);
    const before = range.before ? new Map(byCategory(items, range.before.from, range.before.to).map((c) => [c.category, c.inr])) : null;
    const totalBefore = range.before ? spendTotal(items, range.before.from, range.before.to) : null;
    // what is to be reimbursed: every payee said to be, whenever it was paid, and every payee with a row said to be in these days
    const claimedNow = new Map(byParty({ ...spent, items: spent.items.filter((i) => i.claim) }, from, to).map((l) => [l.party.key, l]));
    // every payment to each of them in these days, marked or not: what "Choose payments" opens, to say which are the owner's own
    const paidNow = new Map(byParty(spent, from, to).map((l) => [l.party.key, l]));
    const ownOf = (key: string) => spent.items.filter((i) => i.party === key && i.rowSaid === "no" && i.date >= from && i.date <= to).length;
    const toBeReimbursed = [...new Set([...[...spent.parties.values()].filter((p) => p.claimAll).map((p) => p.key), ...claimedNow.keys()])]
      .flatMap((key): { party: SpendParty; line: PartyLine | null; paid: PartyLine | null; own: number }[] => {
        const party = spent.parties.get(key);
        return party ? [{ party, line: claimedNow.get(key) ?? null, paid: paidNow.get(key) ?? null, own: ownOf(key) }] : [];
      })
      .sort((a, b) => (b.line?.inr ?? ZERO).cmp(a.line?.inr ?? ZERO) || a.party.name.localeCompare(b.party.name));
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
      parties: byParty(shown, from, to),
      notSpending,
      toBeReimbursed,
      split: claimSplit(spent.items, from, to),
      owed: stillOwed(spent.items, asOf),
      inCategory: openCategory ? byParty(shown, from, to, openCategory) : [],
      biggest: biggest(items, from, to, BIGGEST_SHOWN),
    };
  }, [spent, range, openCategory, whose, asOf]);

  const waiting = loadGate([...queries], { failed: t("spending.page.loadWhat") });
  if (waiting) return waiting;
  if (!spent || !range || !view || !first || (spent.items.length === 0 && spent.aside.length === 0)) {
    return (
      <>
        <PageHeader title={t("terms.spending")} />
        <EmptyState title={t("spending.page.emptyTitle")} hint={t("spending.page.emptyHint")} />
      </>
    );
  }

  // the rows opened from here can each be said to be reimbursed, or the owner's own (`claims`)
  const open: Open = (ids, label) => navigate("/transactions", { state: { ids: [...new Set(ids)], label, claims: true } satisfies TransactionsRowsState });
  const nameOf = (key: string) => spent.parties.get(key)?.name ?? key;
  const stillPay = (party: SpendParty): StringKey | null => {
    const mark = payerMarkOf(party.keys, payers ?? {});
    return mark ? (PAY_KEY[mark] ?? null) : null;
  };
  const top = view.biggest[0] ?? null;
  const shownParties = allParties ? view.parties : view.parties.slice(0, PARTIES_SHOWN);
  const shownInCategory = allInCategory ? view.inCategory : view.inCategory.slice(0, IN_CATEGORY_SHOWN);
  const onFile = (l: PartyLine, category: SpendCategory | null) => file.mutate({ merchant: l.party.name, keys: l.party.keys, category });
  const busy = file.isPending || own.isPending || claim.isPending;
  const pick = (key: string | null) => {
    setPicked(key);
    setOpenCategory(null);
    setAllInCategory(false);
    setAllParties(false);
  };
  const changeOfTotal = changeOn(view.total, view.totalBefore ?? undefined);
  /** What the rows behind a total of the page are, in words: the owner's own spending or all of it, over `period`. */
  const spentLabel = (period: string) => (whose === "own" ? t("spending.labels.ownPeriod", { period }) : t("spending.labels.spentPeriod", { period }));
  const topMonth = view.topMonth;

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
      {hasSplit && (
        <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex items-center gap-1" role="group" aria-label={t("spending.whose.label")}>
            {(["own", "all"] as const).map((w) => (
              <Button key={w} size="sm" variant={whose === w ? "primary" : "secondary"} aria-pressed={whose === w} onClick={() => setWhose(w)}>
                {t(w === "own" ? "spending.whose.own" : "spending.whose.all")}
              </Button>
            ))}
          </div>
          <p className="text-xs text-neutral-600 dark:text-neutral-400">
            {t(whose === "own" ? "spending.whose.ownNote" : "spending.whose.allNote", {
              own: fmtMoney(view.split.own, "INR", 0),
              claim: fmtMoney(view.split.claim, "INR", 0),
              back: fmtMoney(view.split.back, "INR", 0),
            })}{" "}
            {view.owed.gt(0)
              ? t("spending.whose.owed", { amount: fmtMoney(view.owed, "INR", 0) })
              : view.owed.lt(0)
                ? t("spending.whose.overPaid", { amount: fmtMoney(view.owed.neg(), "INR", 0) })
                : t("spending.whose.settled")}
          </p>
        </div>
      )}
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile
          label={
            whose === "own"
              ? range.soFar && range.key !== ALL
                ? t("spending.tiles.ownSoFar", { period: range.label })
                : t("spending.tiles.own", { period: range.label })
              : range.soFar && range.key !== ALL
                ? t("spending.tiles.spentSoFar", { period: range.label })
                : t("spending.tiles.spent", { period: range.label })
          }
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
        <Tile
          label={t("spending.tiles.topMonth")}
          value={topMonth ? monthLabel(topMonth.month) : "—"}
          note={topMonth ? fmtMoney(topMonth.inr, "INR", 0) : ""}
          onOpen={topMonth ? () => open(topMonth.txnIds, spentLabel(monthLabel(topMonth.month))) : undefined}
        />
        <Tile
          label={t("spending.tiles.biggest")}
          value={top ? fmtInrCompact(top.inr) : "—"}
          note={top ? t("spending.tiles.biggestNote", { payee: nameOf(top.party), date: top.date }) : ""}
          onOpen={top ? () => open([top.txnId], t("spending.labels.payeeDate", { payee: nameOf(top.party), date: top.date })) : undefined}
        />
      </div>

      <h2 className="mb-2 text-sm font-semibold">{t("spending.when.title")}</h2>
      <Card className="mb-6 p-4">
        <SpendingChart bars={view.bars} own={whose === "own"} />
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
              <Amount value={view.total} onClick={() => open(view.categories.flatMap((c) => c.txnIds), spentLabel(range.label))} />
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
        {whose === "own" ? t("spending.what.ownNote", { all: t("spending.whose.all") }) : t("spending.what.note")}
      </p>

      <section className="mt-8">
        <h2 className="text-sm font-semibold">{t("spending.who.title")}</h2>
        <p className="mb-1 text-xs text-neutral-500">{t(whose === "own" ? "spending.who.ownIntro" : "spending.who.intro")}</p>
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
                      {l.party.claimAll ? (
                        <Badge tone="amber">{t("spending.claim.badge")}</Badge>
                      ) : (
                        <button
                          type="button"
                          className="ml-2 text-xs text-neutral-500 underline underline-offset-2"
                          aria-label={t("spending.claim.markLabel", { payee: l.party.name })}
                          disabled={busy}
                          onClick={() => claim.mutate({ payee: l.party.name, keys: l.party.keys, claim: true })}
                        >
                          {t("spending.claim.mark")}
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
        <ErrorText error={claim.error} />
      </section>

      <section className="mt-8">
        <h2 className="text-sm font-semibold">{t("spending.claim.title")}</h2>
        <p className="mb-2 text-xs text-neutral-500">{t("spending.claim.intro", { mark: t("spending.claim.mark"), choose: t("spending.claim.choose"), rowNot: t("spending.claim.rowNot"), whose: t("spending.whose.own"), payAndBack: t("cashflow.payers.counts.payAndBack"), back: t("cashflow.payers.credit.back") })}</p>
        {view.toBeReimbursed.length > 0 && (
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
              {view.toBeReimbursed.map(({ party, line, paid, own }) => (
                <tr key={party.key} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                  <Td>
                    <span className="font-medium">{party.name}</span>
                    <div className="text-xs text-neutral-500">
                      {!party.claimAll ? t("spending.claim.somePayments") : own > 0 ? t("spending.claim.everyPaymentBut", { count: own }) : t("spending.claim.everyPayment")}
                    </div>
                  </Td>
                  <Td right>{line?.count ?? 0}</Td>
                  <Td>{line ? fmtDate(line.first) : "—"}</Td>
                  <Td>{line ? fmtDate(line.last) : "—"}</Td>
                  <Td right>
                    {line ? (
                      <Amount value={line.inr} onClick={() => open(line.txnIds, t("spending.labels.payeeClaimPeriod", { payee: party.name, period: range.label }))} />
                    ) : (
                      <span className="num text-neutral-400">{fmtMoney(ZERO, "INR", 0)}</span>
                    )}
                  </Td>
                  <Td>
                    {paid && (
                      <button
                        type="button"
                        className="mr-3 whitespace-nowrap text-xs text-neutral-500 underline underline-offset-2"
                        aria-label={t("spending.claim.chooseLabel", { payee: party.name })}
                        onClick={() => open(paid.txnIds, t("spending.labels.payeePeriod", { payee: party.name, period: range.label }))}
                      >
                        {t("spending.claim.choose")}
                      </button>
                    )}
                    {party.claimAll && (
                      <button
                        type="button"
                        className="text-xs text-neutral-500 underline underline-offset-2"
                        aria-label={t("spending.claim.undoLabel", { payee: party.name })}
                        disabled={busy}
                        onClick={() => claim.mutate({ payee: party.name, keys: party.keys, claim: false })}
                      >
                        {t("terms.actions.undo")}
                      </button>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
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

/** A figure of the page; with `onOpen`, its value opens the rows behind it. */
function Tile({ label, value, note, onOpen }: { label: string; value: string; note: ReactNode; onOpen?: (() => void) | undefined }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-neutral-500">{label}</div>
      <div className="num mt-1 text-2xl font-semibold">
        {onOpen ? (
          <button type="button" className="underline decoration-neutral-300 underline-offset-4 hover:decoration-current dark:decoration-neutral-700" title={t("spending.openTransactions")} onClick={onOpen}>
            {value}
          </button>
        ) : (
          value
        )}
      </div>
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
