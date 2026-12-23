import { Fragment, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { cashFlow, cashFlowPeriods, yearBefore, type CashFlowStep } from "@/core/cashflow";
import { creditMarks, payerMarks } from "@/core/cashflow/marks";
import { allTransferLinks } from "@/core/credits";
import { perform } from "@/core/decisions";
import { ZERO, type Dec } from "@/core/model/decimal";
import { daysBetween, today, type IsoDate } from "@/core/model/dates";
import { biggest, byCategory, byMonth, byParty, CATEGORY_LABEL, MARKABLE, spending, spendTotal, type PartyLine, type SpendCategory, type Spending } from "@/core/spending";
import { merchantMarks } from "@/core/spending/marks";
import { useDb } from "@/app/DbProvider";
import { useDbMutation } from "@/app/queries";
import { useAnalytics } from "@/features/returns/useAnalytics";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";
import { Badge, Button, Card, EmptyState, ErrorText, loadGate, PageHeader, Select, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtInrCompact, fmtMoney, fmtPct } from "@/ui/format";
import { SpendingChart, type MonthBar } from "./SpendingChart";

const STEPS: Record<CashFlowStep, string> = { fy: "Financial years", year: "Calendar years", month: "Months" };
const ALL = "all";
const PARTIES_SHOWN = 25;
const IN_CATEGORY_SHOWN = 15;
const BIGGEST_SHOWN = 20;
const CHART_MONTHS = 24;
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

type Filed = { merchant: string; keys: string[]; category: SpendCategory | null };
type Open = (ids: string[], label: string) => void;

const monthLabel = (month: string): string => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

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
const fmtChange = (n: number): string => `${n > 0 ? "+" : ""}${fmtPct(n)}`;

export function SpendingPage() {
  const { db } = useDb();
  const navigate = useNavigate();
  const { analytics, isLoading, error } = useAnalytics();
  const links = useQuery({ queryKey: ["cashflow", "transferLinks"] as const, queryFn: () => allTransferLinks(db) });
  const payers = useQuery({ queryKey: ["cashflow", "payers"] as const, queryFn: () => payerMarks(db) });
  const credits = useQuery({ queryKey: ["cashflow", "credits"] as const, queryFn: () => creditMarks(db) });
  const marks = useQuery({ queryKey: ["spending", "merchants"] as const, queryFn: () => merchantMarks(db) });
  const file = useDbMutation((d, p: Filed) => perform(d, "spending.merchant", p));
  const [step, setStep] = useState<CashFlowStep>("fy");
  /** A period's key, ALL, or null for the period today falls in. */
  const [picked, setPicked] = useState<string | null>(null);
  const [openCategory, setOpenCategory] = useState<SpendCategory | null>(null);
  const [allInCategory, setAllInCategory] = useState(false);
  const [allParties, setAllParties] = useState(false);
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
    if (picked === ALL) return { key: ALL, label: "All time", from: first, to: asOf, soFar: true, before: null as { from: IsoDate; to: IsoDate } | null };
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
    return {
      total,
      perMonth: total.div((daysBetween(from, to) + 1) / (365.25 / 12)),
      bars,
      topMonth,
      categories,
      before,
      totalBefore,
      parties: byParty(spent, from, to),
      inCategory: openCategory ? byParty(spent, from, to, openCategory) : [],
      biggest: biggest(spent.items, from, to, BIGGEST_SHOWN),
    };
  }, [spent, range, openCategory]);

  if (error) return loadGate([{ isPending: false, error }], "your spending");
  const waiting = loadGate([links, payers, credits, marks], "your spending");
  if (waiting) return waiting;
  if (isLoading) return <div className="text-sm text-neutral-500">Loading…</div>;
  if (!spent || !range || !view || !first || spent.items.length === 0) {
    return (
      <>
        <PageHeader title="Spending" />
        <EmptyState title="Nothing spent yet" hint="Import a bank or card statement to see who you paid, what on and when." />
      </>
    );
  }

  const open: Open = (ids, label) => navigate("/transactions", { state: { ids: [...new Set(ids)], label } satisfies TransactionsRowsState });
  const nameOf = (key: string) => spent.parties.get(key)?.name ?? key;
  const top = view.biggest[0] ?? null;
  const shownParties = allParties ? view.parties : view.parties.slice(0, PARTIES_SHOWN);
  const shownInCategory = allInCategory ? view.inCategory : view.inCategory.slice(0, IN_CATEGORY_SHOWN);
  const onFile = (l: PartyLine, category: SpendCategory | null) => file.mutate({ merchant: l.party.name, keys: l.party.keys, category });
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
        title="Spending"
        subtitle={`Who you paid, what on and when, ${fmtDate(range.from)} to ${fmtDate(range.to)}`}
        actions={
          <div className="flex flex-wrap items-center gap-1">
            {(Object.keys(STEPS) as CashFlowStep[]).map((s) => (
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
                {STEPS[s]}
              </Button>
            ))}
            <Select aria-label="Period" className="ml-2 w-44" value={range.key} onChange={(e) => pick(e.target.value)}>
              {[...periods].reverse().map((p) => (
                <option key={p.key} value={p.key}>
                  {step === "month" ? monthLabel(p.label) : p.label}
                  {p.soFar ? " so far" : ""}
                </option>
              ))}
              <option value={ALL}>All time</option>
            </Select>
          </div>
        }
      />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile
          label={`Spent, ${range.label}${range.soFar && range.key !== ALL ? " so far" : ""}`}
          value={fmtInrCompact(view.total)}
          note={changeOfTotal === null ? fmtMoney(view.total, "INR", 0) : `${fmtChange(changeOfTotal)} on ${range.soFar ? "the same days a year" : "the year"} before`}
        />
        <Tile label="A month, on average" value={fmtInrCompact(view.perMonth)} note="the total spread evenly over these days" />
        <Tile label="The month you spent most" value={view.topMonth ? monthLabel(view.topMonth.month) : "—"} note={view.topMonth ? fmtMoney(view.topMonth.inr, "INR", 0) : ""} />
        <Tile label="The biggest single spend" value={top ? fmtInrCompact(top.inr) : "—"} note={top ? `${nameOf(top.party)}, ${fmtDate(top.date)}` : ""} />
      </div>

      <h2 className="mb-2 text-sm font-semibold">When</h2>
      <Card className="mb-6 p-4">
        <SpendingChart bars={view.bars} />
        {range.key === ALL && <p className="mt-1 text-xs text-neutral-500">The last {view.bars.length} months.</p>}
      </Card>

      <h2 className="mb-2 text-sm font-semibold">What on</h2>
      <Table>
        <thead>
          <tr>
            <Th>Category</Th>
            <Th right>Amount</Th>
            <Th right>Of the total</Th>
            <Th right>Rows</Th>
            <Th right>On a year before</Th>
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
                      title="Who the money went to"
                      onClick={() => {
                        setOpenCategory(isOpen ? null : c.category);
                        setAllInCategory(false);
                      }}
                    >
                      {CATEGORY_LABEL[c.category]}
                    </button>
                  </Td>
                  <Td right>
                    <Amount value={c.inr} onClick={() => open(c.txnIds, `${CATEGORY_LABEL[c.category]} · ${range.label}`)} />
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
                              <Th>{CATEGORY_LABEL[c.category]}: who</Th>
                              <Th right>Rows</Th>
                              <Th right>Amount</Th>
                            </tr>
                          </thead>
                          <tbody>
                            {shownInCategory.map((l) => (
                              <tr key={l.party.key}>
                                <Td>{l.party.name}</Td>
                                <Td right>{l.count}</Td>
                                <Td right>
                                  <Amount value={l.inr} onClick={() => open(l.txnIds, `${l.party.name} · ${CATEGORY_LABEL[c.category]} · ${range.label}`)} />
                                </Td>
                              </tr>
                            ))}
                          </tbody>
                        </Table>
                        {shownInCategory.length < view.inCategory.length && (
                          <Button size="sm" className="mt-2" onClick={() => setAllInCategory(true)}>
                            Show all {view.inCategory.length}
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
            <Td>Spent</Td>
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
        Adds up to Spending on the Cash flow page for the same days. A card's bill is not counted; its purchases are. Where a card's statements are missing, what it came to owe in those months counts as spending on the day before its next statement. An amount with a minus sign is money that came back: a payment into a card that no bank account here made (someone else paid it, or its bank debit is waiting on Transfers), cashback, or refunds larger than what was spent.
      </p>

      <section className="mt-8">
        <h2 className="text-sm font-semibold">Who</h2>
        <p className="mb-2 text-xs text-neutral-500">Everyone you paid in these days, the most first, less what they paid back. Change a category that is wrong; every payment to them follows, and it stays that way.</p>
        <Table>
          <thead>
            <tr>
              <Th>Paid to</Th>
              <Th>Category</Th>
              <Th right>Rows</Th>
              <Th>From</Th>
              <Th>To</Th>
              <Th right>Total</Th>
            </tr>
          </thead>
          <tbody>
            {shownParties.map((l) => (
              <tr key={l.party.key} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td>
                  <span className="font-medium">{l.party.name}</span> {l.party.marked && <Badge tone="blue">you filed it</Badge>}
                </Td>
                <Td>
                  {l.party.fixed ? (
                    <span className="text-neutral-500">{CATEGORY_LABEL[l.category]}</span>
                  ) : (
                    <>
                      <Select aria-label={`What ${l.party.name} is filed under`} className="w-64" disabled={file.isPending} value={l.category} onChange={(e) => onFile(l, e.target.value as SpendCategory)}>
                        {!MARKABLE.includes(l.category) && <option value={l.category}>{CATEGORY_LABEL[l.category]}</option>}
                        {MARKABLE.map((c) => (
                          <option key={c} value={c}>
                            {CATEGORY_LABEL[c]}
                          </option>
                        ))}
                      </Select>
                      {l.party.marked && (
                        <button type="button" className="ml-2 text-xs text-neutral-500 underline underline-offset-2" disabled={file.isPending} onClick={() => onFile(l, null)}>
                          Undo
                        </button>
                      )}
                    </>
                  )}
                </Td>
                <Td right>{l.count}</Td>
                <Td>{fmtDate(l.first)}</Td>
                <Td>{fmtDate(l.last)}</Td>
                <Td right>
                  <Amount value={l.inr} onClick={() => open(l.txnIds, `${l.party.name} · ${range.label}`)} />
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
        {shownParties.length < view.parties.length && (
          <Button size="sm" className="mt-2" onClick={() => setAllParties(true)}>
            Show all {view.parties.length}
          </Button>
        )}
        <ErrorText error={file.error} />
      </section>

      {view.biggest.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-2 text-sm font-semibold">Biggest single spends</h2>
          <Table>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th>Paid to</Th>
                <Th>Category</Th>
                <Th right>Amount</Th>
              </tr>
            </thead>
            <tbody>
              {view.biggest.map((i, n) => (
                <tr key={`${i.txnId}:${n}`} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                  <Td>{fmtDate(i.date)}</Td>
                  <Td>{nameOf(i.party)}</Td>
                  <Td>{CATEGORY_LABEL[i.category]}</Td>
                  <Td right>
                    <Amount value={i.inr} onClick={() => open([i.txnId], `${nameOf(i.party)} · ${fmtDate(i.date)}`)} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          <p className="mt-2 text-xs text-neutral-500">Card spending with no statement in the app is left out here: it is many purchases, not one.</p>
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
    <button type="button" className="num underline decoration-neutral-300 underline-offset-2 hover:decoration-current" title="Open the rows" onClick={onClick}>
      {fmtMoney(value, "INR", 0)}
    </button>
  );
}
