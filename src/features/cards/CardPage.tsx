// One credit card: what it gave and what it cost over the days chosen, read from its statements. Every figure is printed by a
// statement, added up from the card's transactions, or worked out from the rule its issuer publishes where no statement
// prints what was earned; each section says which under it.
import { useMemo, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { cardOver, cardRules, moneyLines, type CardEarning, type CardPrints, type CardRead, type CardStatement, type CardView, type CardWorked, type MoneyKind, type NoEarnWhy, type ProgrammePoints, type StatementPoints } from "@/core/cards";
import { EARN_CLASSES, type CardRule, type EarnClass, type EarnRule, type Rate } from "@/core/cards/rules";
import { FEE_KINDS } from "@/core/spending/fees";
import { categoryLabel, type Spending } from "@/core/spending";
import { D, type Dec } from "@/core/model/decimal";
import { localDate } from "@/core/model/dates";
import { useViewState } from "@/app/viewState";
import { ToTransactions } from "@/features/accounts/ToTransactions";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";
import { asWritten, t, type StringKey } from "@/strings";
import { days as daysLabel, list, money, quantity } from "@/strings/format";
import { Badge, Card, EmptyState, loadGate, LongName, PageHeader, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney } from "@/ui/format";
import { fmtPer100, fmtUnits, hundred, NotRead, PRINTS_BADGE, printsTone, programmeName, rowsOf, Source, useCards, useChosenDays } from "./parts";

const PRINTS_SAYS: Record<CardPrints, StringKey> = {
  rows: "cards.prints.says.rows",
  summary: "cards.prints.says.summary",
  balance: "cards.prints.says.balance",
  nothing: "cards.prints.says.nothing",
  notRead: "cards.prints.says.notRead",
  noStatements: "cards.prints.says.noStatements",
};

const KIND_KEY: Record<MoneyKind, StringKey> = {
  purchases: "cards.money.kinds.purchases",
  refunds: "cards.money.kinds.refunds",
  membership: "cards.money.kinds.membership",
  forex: "cards.money.kinds.forex",
  interest: "cards.money.kinds.interest",
  tax: "cards.money.kinds.tax",
  other: "cards.money.kinds.other",
  waived: "cards.money.kinds.waived",
  given: "cards.money.kinds.given",
  paidForYou: "cards.money.kinds.paidForYou",
  unseen: "cards.money.kinds.unseen",
  rest: "cards.money.kinds.rest",
};

const CLASS_KEY: Record<EarnClass, StringKey> = { fuel: "cards.worked.classes.fuel", insurance: "cards.worked.classes.insurance", utilities: "cards.worked.classes.utilities", telecom: "cards.worked.classes.telecom" };
const WHY_KEY: Record<NoEarnWhy, StringKey> = { fuel: "cards.worked.why.fuel", insurance: "cards.worked.why.insurance", utilities: "cards.worked.why.utilities", telecom: "cards.worked.why.telecom", small: "cards.worked.why.small" };

const GIVEN_KEY = { cashback: "cards.given.kinds.cashback", fuelWaiver: "cards.given.kinds.fuelWaiver" } as const satisfies Record<string, StringKey>;

const PAYEES_SHOWN = 15;
const ROW = "hover:bg-neutral-50 dark:hover:bg-neutral-900/60";
const H2 = "mb-2 text-sm font-semibold";
const H3 = "mb-2 mt-4 text-xs font-semibold text-neutral-600 dark:text-neutral-400";
const LINKED = "underline decoration-neutral-300 underline-offset-2 hover:decoration-current dark:decoration-neutral-600";
const NONE = "text-neutral-400";

/** What a card and its days are to every part of the page. */
interface Shown {
  card: CardRead;
  view: CardView;
  /** The days in words. */
  period: string;
}

export function CardPage() {
  const { id } = useParams();
  const { cards, spent, queries } = useCards();
  const card = useMemo(() => cards?.find((c) => c.account.id === id) ?? null, [cards, id]);
  const days = useChosenDays(card?.first ?? null);
  const { range } = days;
  const view = useMemo(() => (card ? cardOver(card, range.from, range.to) : null), [card, range.from, range.to]);

  const waiting = loadGate([...queries], { failed: t("cards.page.loadWhat") });
  if (waiting) return waiting;
  if (!card || !view || !spent) {
    return (
      <>
        <PageHeader title={t("cards.page.notFoundTitle")} />
        <EmptyState
          title={t("cards.page.notFoundHint")}
          action={
            <Link to="/cards" className={`text-xs ${LINKED}`}>
              {t("cards.page.toCards")}
            </Link>
          }
        />
      </>
    );
  }

  const shown: Shown = { card, view, period: days.label };
  const product = card.products.at(-1)?.product ?? null;
  const { institution } = card.account;
  const pointsCounted = card.statements.some((s) => s.rewards.some((r) => r.unit === "points"));
  return (
    <>
      <PageHeader
        title={card.account.name}
        subtitle={product ? t("cards.page.cardSubtitleNamed", { product, institution, from: range.from, to: range.to }) : t("cards.page.cardSubtitle", { institution, from: range.from, to: range.to })}
        actions={days.control}
      />
      <Prints {...shown} />
      <PointsTiles {...shown} />
      {view.points.map((p) => (
        <Programme key={p.key} p={p} {...shown} />
      ))}
      {view.earning && <Earning earning={view.earning} spent={spent} {...shown} />}
      {view.worked.map((w) => (
        <Worked key={w.programme} worked={w} spent={spent} {...shown} />
      ))}
      <Given {...shown} />
      <h2 className="mb-2 text-sm font-semibold">{t("cards.tiles.moneyTitle")}</h2>
      <Tiles {...shown} />
      {pointsCounted && <p className="-mt-2 mb-6 text-xs text-neutral-500">{t("cards.tiles.pointsApart")}</p>}
      <Return {...shown} />
      <Money {...shown} />
      <Statements {...shown} />
    </>
  );
}

/** A figure that opens the transactions behind it; plain where there are none. */
function Figure({ value, ids, what, card, period }: { value: string; ids: readonly string[]; what: string; card: CardRead; period: string }) {
  if (ids.length === 0) return <span className="num">{value}</span>;
  return (
    <ToTransactions rows={rowsOf(ids, what, card, period)} name={what} className="num">
      {value}
    </ToTransactions>
  );
}

/** The day of a stored moment on this computer's own calendar. */
function dayOf(moment: string): string {
  const at = new Date(moment);
  return Number.isNaN(at.getTime()) ? moment.slice(0, 10) : localDate(at);
}

/** A statement's line leads to its import: the transactions that statement brought. */
function ToImport({ statement, children }: { statement: CardStatement; children: ReactNode }) {
  const label = t("transactions.labels.import", { file: asWritten(statement.filename), date: dayOf(statement.importedAt) });
  const rows: TransactionsRowsState = { importBatchIds: [...statement.batchIds], label };
  return (
    <Link to="/transactions" state={rows} title={t("cards.statements.openImport")} className={`${LINKED} whitespace-nowrap`}>
      {children}
    </Link>
  );
}

/** What the card's statements print, in a sentence, and how many of them are dated in the days. */
function Prints({ card, view }: Shown) {
  const names = card.products.map((p) => (p.from === p.to ? t("cards.prints.nameOnce", { product: p.product, date: p.from }) : t("cards.prints.nameRun", { product: p.product, from: p.from, to: p.to })));
  if (card.prints === "notRead") return <NotRead>{t(PRINTS_SAYS.notRead)}</NotRead>;
  const worked = (card.prints === "nothing" || card.prints === "balance") && cardRules(card).length > 0;
  return (
    <Card className="mb-4 p-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <Badge tone={printsTone(card.prints)}>{t(PRINTS_BADGE[card.prints])}</Badge>
        {worked && <Badge tone="amber">{t("cards.prints.badge.worked")}</Badge>}
        <span>{t(worked ? (card.prints === "balance" ? "cards.prints.says.balanceWorked" : "cards.prints.says.nothingWorked") : PRINTS_SAYS[card.prints])}</span>
      </div>
      {card.statements.length > 0 && (
        <p className="mt-1 text-xs text-neutral-500">
          {t("cards.prints.statements", { count: view.statements.length })}
          {names.length > 1 && <> {t("cards.prints.names", { names: list(names) })}</>}
        </p>
      )}
    </Card>
  );
}

function Tile({ label, value, note }: { label: string; value: ReactNode; note: string }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-neutral-500">{label}</div>
      <div className="num mt-1 text-2xl font-semibold">{value}</div>
      <div className="mt-1 text-xs text-neutral-500">{note}</div>
    </Card>
  );
}

/**
 * What the card earned, first on the page: a tile a programme with what the statements dated in the days say was earned and the
 * latest balance, or the balance alone where that is all they print; and what was redeemed, where any was.
 */
function PointsTiles({ card, view }: Shown) {
  if (view.points.length === 0 && view.worked.length === 0) return null;
  const rate = view.earning?.total.per100 ?? null;
  const tiles: ReactNode[] = [];
  for (const p of view.points) {
    const programme = programmeName(p);
    const balance = p.balance ? { balance: fmtUnits(p.balance.value, p.unit), date: p.balance.on } : null;
    if (p.balanceOnly) {
      if (balance) tiles.push(<Tile key={`${p.key}:b`} label={t("cards.tiles.balance", { programme })} value={balance.balance} note={t("cards.tiles.balanceNote", { date: balance.date })} />);
      continue;
    }
    const beside = view.points.length === 1 && rate !== null && view.earning?.programme?.unit === p.unit ? t("cards.tiles.earnedPer100", { rate: fmtPer100(rate, p.unit), hundred: hundred() }) : null;
    const note = p.earned === null ? t("cards.tiles.noneEarned") : p.unit === "money" ? t("cards.tiles.inRupees") : balance ? t("cards.tiles.earnedNote", { ...balance }) : t("cards.tiles.earnedOnly");
    tiles.push(<Tile key={`${p.key}:e`} label={t("cards.tiles.earned", { programme })} value={fmtUnits(p.earned, p.unit)} note={beside ? `${note}. ${beside}` : note} />);
    if (p.unit === "points" && ((p.redeemed !== null && !p.redeemed.isZero()) || (p.adjusted !== null && !p.adjusted.isZero())))
      tiles.push(<Tile key={`${p.key}:r`} label={t("cards.tiles.redeemed", { programme })} value={fmtUnits(p.redeemed, p.unit)} note={t("cards.tiles.redeemedNote", { adjusted: fmtUnits(p.adjusted, p.unit) })} />);
  }
  // what the issuer's rule gives, where no statement prints what was earned: named as worked out on the tile itself
  for (const w of view.worked) {
    const note = t("cards.tiles.workedNote", { issuer: card.account.institution });
    const per = w.total.per100 === null ? null : t("cards.tiles.workedPer100", { rate: fmtPer100(w.total.per100, "points"), hundred: hundred() });
    tiles.push(<Tile key={`worked:${w.programme}`} label={t("cards.tiles.worked", { programme: w.programme })} value={fmtUnits(w.total.points, "points")} note={per ? `${note}. ${per}` : note} />);
  }
  if (tiles.length === 0) return null;
  return <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">{tiles}</div>;
}

const chargeIds = (view: CardView): string[] => [...FEE_KINDS.flatMap((k) => view.money.charges[k].txnIds), ...view.money.waived.txnIds];

function Tiles({ card, view, period }: Shown) {
  const { ret, money } = view;
  const per = (v: Dec | undefined): string => (v === undefined ? t("terms.format.none") : t("cards.tiles.per100", { amount: fmtMoney(v, "INR", 2), hundred: hundred() }));
  return (
    <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Tile
        label={t("cards.tiles.spent")}
        value={<Figure value={fmtMoney(ret.spent, "INR", 0)} ids={[...money.purchases.txnIds, ...money.refunds.txnIds]} what={t("cards.tiles.spentNote")} card={card} period={period} />}
        note={t("cards.tiles.spentNote")}
      />
      <Tile label={t("cards.tiles.back")} value={fmtMoney(ret.back, "INR", 0)} note={per(ret.per100?.back)} />
      <Tile label={t("cards.tiles.cost")} value={<Figure value={fmtMoney(ret.cost, "INR", 0)} ids={chargeIds(view)} what={t("cards.tiles.cost")} card={card} period={period} />} note={per(ret.per100?.cost)} />
      <Tile label={t("cards.tiles.net")} value={<span className={ret.net.lt(0) ? "text-red-700 dark:text-red-400" : ""}>{fmtMoney(ret.net, "INR", 0)}</span>} note={ret.per100 ? per(ret.per100.net) : t("cards.tiles.netNote")} />
    </div>
  );
}

/** The return in rupees, each line with where its figure comes from. */
function Return({ card, view, period }: Shown) {
  const { ret, money } = view;
  const per = (v: Dec | undefined): string => (v === undefined ? t("terms.format.none") : fmtMoney(v, "INR", 2));
  const fromRows = t("cards.ret.fromTransactions");
  const lines: { key: string; what: string; value: ReactNode; per100?: string; from: string; strong?: boolean }[] = [
    { key: "credits", what: t("cards.ret.credits"), value: <Figure value={fmtMoney(ret.credits, "INR", 2)} ids={money.given.txnIds} what={t("cards.ret.credits")} card={card} period={period} />, from: fromRows },
    ...(ret.printedOn > 0 ? [{ key: "printed", what: t("cards.ret.printed"), value: fmtMoney(ret.printed, "INR", 2), from: t("cards.ret.fromStatements", { count: ret.printedOn }) }] : []),
    { key: "back", what: t("cards.ret.back"), value: fmtMoney(ret.back, "INR", 2), per100: per(ret.per100?.back), from: t("cards.ret.fromLines"), strong: true },
    { key: "charged", what: t("cards.ret.charged"), value: <Figure value={fmtMoney(money.charged, "INR", 2)} ids={FEE_KINDS.flatMap((k) => money.charges[k].txnIds)} what={t("cards.ret.charged")} card={card} period={period} />, from: fromRows },
    { key: "waived", what: t("cards.ret.waived"), value: <Figure value={fmtMoney(money.waived.inr.neg(), "INR", 2)} ids={money.waived.txnIds} what={t("cards.ret.waived")} card={card} period={period} />, from: fromRows },
    { key: "cost", what: t("cards.ret.cost"), value: fmtMoney(ret.cost, "INR", 2), per100: per(ret.per100?.cost), from: t("cards.ret.fromLines"), strong: true },
    { key: "net", what: t("cards.ret.net"), value: fmtMoney(ret.net, "INR", 2), per100: per(ret.per100?.net), from: t("cards.ret.fromLines"), strong: true },
  ];
  return (
    <section className="mb-8">
      <h2 className={H2}>{t("cards.ret.title")}</h2>
      <Table>
        <thead>
          <tr>
            <Th>{t("cards.ret.what")}</Th>
            <Th right>{t("terms.amount")}</Th>
            <Th right>{t("cards.ret.per100", { hundred: hundred() })}</Th>
            <Th>{t("cards.ret.from")}</Th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.key} className={`${ROW} ${l.strong ? "font-medium" : ""}`}>
              <Td>{l.what}</Td>
              <Td right>{l.value}</Td>
              <Td right>{l.per100 ?? ""}</Td>
              <Td className="text-xs font-normal text-neutral-500">{l.from}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
      {ret.per100 === null && <p className="mt-2 text-xs text-neutral-500">{t("cards.ret.nothingSpent", { hundred: hundred() })}</p>}
      <Source>{t("cards.ret.source")}</Source>
    </section>
  );
}

/** Every line Spending counts on the card, adding up to its total. */
function Money({ card, view, period }: Shown) {
  const lines = moneyLines(view.money).filter((l) => l.line.count > 0);
  return (
    <section className="mb-8">
      <h2 className={H2}>{t("cards.money.title")}</h2>
      <Table>
        <thead>
          <tr>
            <Th>{t("cards.money.line")}</Th>
            <Th right>{t("terms.transactions")}</Th>
            <Th right>{t("terms.amount")}</Th>
          </tr>
        </thead>
        <tbody>
          {lines.map(({ kind, line }) => (
            <tr key={kind} className={ROW}>
              <Td>{t(KIND_KEY[kind])}</Td>
              <Td right>{line.count}</Td>
              <Td right>
                <Figure value={fmtMoney(line.inr, "INR", 2)} ids={line.txnIds} what={t(KIND_KEY[kind])} card={card} period={period} />
              </Td>
            </tr>
          ))}
          <tr className="font-medium">
            <Td>{t("cards.money.total")}</Td>
            <Td right>{lines.reduce((n, l) => n + l.line.count, 0)}</Td>
            <Td right>
              <Figure value={fmtMoney(view.money.total, "INR", 2)} ids={lines.flatMap((l) => l.line.txnIds)} what={t("cards.labels.allWhat")} card={card} period={period} />
            </Td>
          </tr>
        </tbody>
      </Table>
      <Source>{t("cards.money.source")}</Source>
    </section>
  );
}

/** A printed figure of a statement, or a dash where it prints none. */
const printedOr = (v: Dec | null, unit: ProgrammePoints["unit"]): ReactNode => (v === null ? <span className={NONE}>{t("terms.format.none")}</span> : fmtUnits(v, unit));

/** One programme: what the statements print of it, and each statement's own figures. */
function Programme({ p, card, view, period }: Shown & { p: ProgrammePoints }) {
  const name = programmeName(p);
  const total = p.statements.length;
  const missing = total - p.printedOn;
  if (p.printedOn === 0) {
    return (
      <section className="mb-8">
        <h2 className={H2}>{name}</h2>
        <p className="text-sm">{t("cards.points.nonePrinted", { count: total, from: p.span.from, to: p.span.to })}</p>
      </section>
    );
  }
  return (
    <section className="mb-8">
      <h2 className={H2}>{name}</h2>
      {p.balanceOnly ? <BalanceOnly p={p} /> : <Earned p={p} card={card} view={view} period={period} />}
      {missing > 0 && <p className="mt-2 text-xs text-amber-800 dark:text-amber-300">{t("cards.points.missing", { missing, total })}</p>}
      <Source>{t(p.balanceOnly ? "cards.points.balanceOnly.source" : "cards.points.source")}</Source>
    </section>
  );
}

/** A statement's own day and, where it says so, the days its earned figure is for. */
function StatementDay({ s }: { s: StatementPoints }) {
  return (
    <>
      <ToImport statement={s.statement}>{fmtDate(s.statement.date)}</ToImport>
      {s.earnedOver && <div className="whitespace-nowrap text-xs text-neutral-500">{t("cards.points.earnedOver", { from: s.earnedOver.from, to: s.earnedOver.to })}</div>}
    </>
  );
}

/** A programme whose statements print only a balance: the balances by day, and how each moved. */
function BalanceOnly({ p }: { p: ProgrammePoints }) {
  const said = p.balance
    ? p.moved === null || p.moved.since === p.balance.on
      ? t("cards.points.balanceOnly.only", { balance: fmtUnits(p.balance.value, p.unit), date: p.balance.on })
      : t(p.moved.by.gt(0) ? "cards.points.balanceOnly.rose" : p.moved.by.lt(0) ? "cards.points.balanceOnly.fell" : "cards.points.balanceOnly.same", {
          balance: fmtUnits(p.balance.value, p.unit),
          date: p.balance.on,
          change: fmtUnits(p.moved.by.abs(), p.unit),
          since: p.moved.since,
        })
    : null;
  return (
    <>
      <p className="mb-2 max-w-4xl text-sm">
        {t("cards.points.balanceOnly.says")}
        {said && <> {said}</>}
      </p>
      <Table>
        <thead>
          <tr>
            <Th>{t("cards.points.statement")}</Th>
            <Th>{t("cards.points.balanceOnly.balanceOn")}</Th>
            <Th right>{t("cards.points.closing")}</Th>
            <Th right>{t("cards.points.balanceOnly.moved")}</Th>
          </tr>
        </thead>
        <tbody>
          {p.statements.map((s) => (
            <tr key={s.statement.date} className={ROW}>
              <Td>
                <StatementDay s={s} />
              </Td>
              {s.closing === null ? (
                <Td colSpan={3} className={`text-xs ${NONE}`}>
                  {t("cards.points.noFigures")}
                </Td>
              ) : (
                <>
                  <Td>{fmtDate(s.balanceOn)}</Td>
                  <Td right>{fmtUnits(s.closing, p.unit)}</Td>
                  <Td right className={s.moved === null ? `text-xs ${NONE}` : ""}>
                    {s.moved === null ? t("cards.points.balanceOnly.noneBefore") : fmtUnits(s.moved, p.unit)}
                  </Td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </Table>
    </>
  );
}

/** A programme whose statements print what it earned. */
function Earned({ p, card, period }: Shown & { p: ProgrammePoints }) {
  const name = programmeName(p);
  const printed = t("cards.points.printed");
  const earnedOn = p.statements.filter((s) => s.earned !== null).length;
  const lines: { key: string; what: string; value: ReactNode; from: string; sub?: boolean }[] = [
    { key: "earned", what: t("cards.points.earned"), value: p.earned === null ? t("cards.points.notPrinted") : fmtUnits(p.earned, p.unit), from: p.earned === null ? "" : t("cards.points.earnedFrom", { count: earnedOn }) },
    ...(p.beside !== null
      ? [{ key: "beside", what: t("cards.points.beside"), value: <Figure value={fmtUnits(p.beside, p.unit)} ids={p.besideTxnIds} what={t("cards.labels.besideWhat", { programme: name })} card={card} period={period} />, from: t("cards.points.besideFrom", { count: p.besideTxnIds.length }), sub: true }]
      : []),
    ...(p.bonus !== null ? [{ key: "bonus", what: t("cards.points.bonus"), value: fmtUnits(p.bonus, p.unit), from: t("cards.points.bonusFrom"), sub: true }] : []),
    ...p.bonusByLabel.map((b) => ({ key: `bonus:${b.label}`, what: t("cards.points.bonusLine", { label: b.label }), value: fmtUnits(b.points, p.unit), from: t("cards.points.bonusLineFrom"), sub: true })),
    ...(p.redeemed !== null ? [{ key: "redeemed", what: t("cards.points.redeemed"), value: fmtUnits(p.redeemed, p.unit), from: printed }] : []),
    ...(p.adjusted !== null ? [{ key: "adjusted", what: t("cards.points.adjusted"), value: fmtUnits(p.adjusted, p.unit), from: printed }] : []),
    ...(p.balance ? [{ key: "balance", what: t("cards.points.balance", { date: p.balance.on }), value: fmtUnits(p.balance.value, p.unit), from: t(p.balance.dayPrinted ? "cards.points.balanceFromDay" : "cards.points.balanceFromStatement") }] : []),
    ...(p.expiring ? [{ key: "expiring", what: t("cards.points.expiring"), value: fmtUnits(p.expiring.value, p.unit), from: t("cards.points.printedOn", { date: p.expiring.date }) }] : []),
    ...(p.earnedInAll ? [{ key: "inAll", what: t("cards.points.inAll"), value: fmtUnits(p.earnedInAll.value, p.unit), from: t("cards.points.printedOn", { date: p.earnedInAll.date }) }] : []),
  ];
  const check =
    p.checked === 0
      ? t("cards.points.check.none")
      : p.agree === p.checked
        ? t("cards.points.check.all", { count: p.checked })
        : p.agree === 0
          ? t("cards.points.check.noneAgree", { count: p.checked })
          : t("cards.points.check.some", { agree: p.agree, checked: p.checked });
  return (
    <>
      {p.unit === "money" && <p className="mb-2 text-xs text-neutral-500">{t("cards.points.inRupees")}</p>}
      <Table className="max-w-4xl">
        <thead>
          <tr>
            <Th>{t("cards.points.figure")}</Th>
            <Th right>{t("cards.points.value")}</Th>
            <Th>{t("cards.points.from")}</Th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.key} className={ROW}>
              <Td className={l.sub ? "pl-8 text-neutral-600 dark:text-neutral-400" : "font-medium"}>{l.what}</Td>
              <Td right>{l.value}</Td>
              <Td className="text-xs text-neutral-500">{l.from}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
      <div className="mt-2 flex max-w-4xl flex-col gap-1 text-xs text-neutral-600 dark:text-neutral-400">
        <p className={p.checked > 0 && p.agree < p.checked ? "text-amber-800 dark:text-amber-300" : ""}>{check}</p>
        {p.earnedFromTable > 0 && <p>{t("cards.points.tableNote", { count: p.earnedFromTable })}</p>}
        {p.bonusFromLines > 0 && <p>{t("cards.points.bonusFromLines", { count: p.bonusFromLines })}</p>}
        {p.bonusLinesDiffer > 0 && <p>{t("cards.points.bonusLinesDiffer", { count: p.bonusLinesDiffer })}</p>}
      </div>

      <h3 className={H3}>{t("cards.points.byStatement")}</h3>
      <Table>
        <thead>
          <tr>
            <Th>{t("cards.points.statement")}</Th>
            <Th right>{t("cards.points.opening")}</Th>
            <Th right>{t("cards.points.earned")}</Th>
            <Th right>{t("cards.points.besideCol")}</Th>
            <Th right>{t("cards.points.bonusCol")}</Th>
            <Th>{t("cards.points.bonusLinesCol")}</Th>
            <Th right>{t("cards.points.redeemed")}</Th>
            <Th right>{t("cards.points.adjusted")}</Th>
            <Th right>{t("cards.points.closing")}</Th>
            <Th>{t("cards.points.checkCol")}</Th>
          </tr>
        </thead>
        <tbody>
          {p.statements.map((s) => (
            <tr key={s.statement.date} className={ROW}>
              <Td>
                <StatementDay s={s} />
              </Td>
              {!s.printed ? (
                <Td colSpan={9} className={`text-xs ${NONE}`}>
                  {t("cards.points.noFigures")}
                </Td>
              ) : (
                <>
                  <Td right>{printedOr(s.opening, p.unit)}</Td>
                  <Td right>
                    {printedOr(s.earned, p.unit)}
                    {s.earnedFrom === "table" && (
                      <div>
                        <Badge>{t("cards.points.tableTotal")}</Badge>
                      </div>
                    )}
                  </Td>
                  <Td right>
                    {s.beside === null ? (
                      <span className={NONE}>{t("terms.format.none")}</span>
                    ) : (
                      <Figure value={fmtUnits(s.beside, p.unit)} ids={s.besideTxnIds} what={t("cards.labels.besideWhat", { programme: name })} card={card} period={fmtDate(s.statement.date)} />
                    )}
                  </Td>
                  <Td right>
                    {printedOr(s.bonus, p.unit)}
                    {s.bonusFrom === "lines" && (
                      <div>
                        <Badge>{t("cards.points.linesAdded")}</Badge>
                      </div>
                    )}
                  </Td>
                  <Td className="text-xs">
                    {s.bonusLines.length === 0 ? (
                      <span className={NONE}>{t("terms.format.none")}</span>
                    ) : (
                      <div className="flex min-w-40 max-w-72 flex-col whitespace-normal break-words">
                        {s.bonusLines.map((b, n) => (
                          <span key={n}>{t("cards.points.bonusLinePrinted", { label: b.label, points: fmtUnits(b.points, p.unit) })}</span>
                        ))}
                      </div>
                    )}
                  </Td>
                  <Td right>{printedOr(s.redeemed, p.unit)}</Td>
                  <Td right>{printedOr(s.adjusted, p.unit)}</Td>
                  <Td right>{printedOr(s.closing, p.unit)}</Td>
                  <Td className="text-xs">
                    {s.agrees === null ? (
                      <span className={NONE}>{t("cards.points.notCompared")}</span>
                    ) : s.agrees ? (
                      t("cards.points.agrees")
                    ) : (
                      <span className="text-amber-800 dark:text-amber-300">{t("cards.points.differs", { difference: fmtUnits(s.difference!.abs(), p.unit) })}</span>
                    )}
                  </Td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </Table>
    </>
  );
}

/** Where the card earned: by payee and by category, and the purchases that earned nothing. */
function Earning({ earning, spent, card, view, period }: Shown & { earning: CardEarning; spent: Spending }) {
  const [allPayees, setAllPayees] = useViewState("allPayees", false);
  const unit = earning.programme?.unit ?? "points";
  // the bonus the statements print apart from the purchases, in the same unit: no purchase's rate below holds any of it
  const bonus = view.points.filter((p) => p.unit === unit && !p.balanceOnly && p.bonus !== null).reduce<Dec | null>((s, p) => (s === null ? p.bonus : s.plus(p.bonus!)), null);
  const pointsHead = t(unit === "money" ? "cards.earning.earned" : "cards.earning.points");
  const nameOf = (key: string) => spent.parties.get(key)?.name ?? key;
  const payees = allPayees ? earning.byParty : earning.byParty.slice(0, PAYEES_SHOWN);
  const { total, none, outside } = earning;
  const head = (first: string) => (
    <thead>
      <tr>
        <Th>{first}</Th>
        <Th right>{t("terms.transactions")}</Th>
        <Th right>{t("cards.earning.spent")}</Th>
        <Th right>{pointsHead}</Th>
        <Th right>{t("cards.earning.per100", { hundred: hundred() })}</Th>
      </tr>
    </thead>
  );
  const line = (key: string, name: ReactNode, what: string, l: CardEarning["total"]) => (
    <tr key={key} className={ROW}>
      <Td>{name}</Td>
      <Td right>{l.count}</Td>
      <Td right>
        <Figure value={fmtMoney(l.spent, "INR", 0)} ids={l.txnIds} what={what} card={card} period={period} />
      </Td>
      <Td right>{fmtUnits(l.points, unit)}</Td>
      <Td right>{fmtPer100(l.per100, unit)}</Td>
    </tr>
  );
  return (
    <section className="mb-8">
      <h2 className={H2}>{t("cards.earning.title")}</h2>
      <p className="mb-2 max-w-4xl text-sm">
        {total.per100 === null
          ? t(unit === "money" ? "cards.earning.summaryMoneyNoRate" : "cards.earning.summaryPointsNoRate", { spent: money(total.spent), points: fmtUnits(total.points, unit) })
          : t(unit === "money" ? "cards.earning.summaryMoney" : "cards.earning.summaryPoints", { spent: money(total.spent), points: fmtUnits(total.points, unit), per100: fmtPer100(total.per100, unit), hundred: hundred() })}
      </p>
      {bonus !== null && !bonus.isZero() && <p className="mb-3 max-w-4xl rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">{t("cards.earning.bonusApart", { bonus: fmtUnits(bonus, unit) })}</p>}
      {earning.byParty.length > 0 && (
        <>
          <h3 className={H3}>{t("cards.earning.byPayee")}</h3>
          <Table>
            {head(t("terms.payee"))}
            <tbody>{payees.map((l) => line(l.key, <LongName text={nameOf(l.key)} />, nameOf(l.key), l))}</tbody>
          </Table>
          {earning.byParty.length > PAYEES_SHOWN && (
            <button type="button" className="mt-2 text-xs text-neutral-600 underline underline-offset-2 dark:text-neutral-400" onClick={() => setAllPayees(!allPayees)}>
              {allPayees ? t("cards.earning.showFewer") : t("cards.earning.showAll", { count: earning.byParty.length })}
            </button>
          )}
          <h3 className={H3}>{t("cards.earning.byCategory")}</h3>
          <Table className="max-w-4xl">
            {head(t("spending.category"))}
            <tbody>{earning.byCategory.map((l) => line(l.key, categoryLabel(l.key), categoryLabel(l.key), l))}</tbody>
          </Table>
          <h3 className={H3}>{t("cards.earning.none.title")}</h3>
          {none.count === 0 ? (
            <p className="text-sm">{t("cards.earning.none.allEarned")}</p>
          ) : (
            <>
              <p className="mb-2 text-sm">{t("cards.earning.none.says", { count: none.count, spent: money(none.spent) })}</p>
              <Table className="max-w-2xl">
                <thead>
                  <tr>
                    <Th>{t("spending.category")}</Th>
                    <Th right>{t("cards.earning.none.purchases")}</Th>
                    <Th right>{t("cards.earning.spent")}</Th>
                  </tr>
                </thead>
                <tbody>
                  {none.byCategory.map((n) => (
                    <tr key={n.category} className={ROW}>
                      <Td>{categoryLabel(n.category)}</Td>
                      <Td right>{n.count}</Td>
                      <Td right>
                        <Figure value={fmtMoney(n.spent, "INR", 0)} ids={n.txnIds} what={t("cards.labels.noneCategoryWhat", { category: categoryLabel(n.category) })} card={card} period={period} />
                      </Td>
                    </tr>
                  ))}
                  {none.byCategory.length > 1 && (
                    <tr className="font-medium">
                      <Td>{t("cards.earning.none.title")}</Td>
                      <Td right>{none.count}</Td>
                      <Td right>
                        <Figure value={fmtMoney(none.spent, "INR", 0)} ids={none.txnIds} what={t("cards.labels.noneWhat")} card={card} period={period} />
                      </Td>
                    </tr>
                  )}
                </tbody>
              </Table>
            </>
          )}
        </>
      )}
      {outside.count > 0 && (
        <p className="mt-2 max-w-4xl text-xs text-neutral-600 dark:text-neutral-400">
          <ToTransactions rows={rowsOf(outside.txnIds, t("cards.labels.outsideWhat"), card, period)} name={t("cards.labels.outsideWhat")}>
            {t("cards.earning.outside", { count: outside.count, points: fmtUnits(outside.points, unit) })}
          </ToTransactions>
        </p>
      )}
      <Source>{t("cards.earning.source")}</Source>
    </section>
  );
}

/** A rate in words: "1 point for every whole ₹50", with its limit for a month where it has one. */
function rateSaid(r: Rate | null): string {
  if (r === null) return t("cards.worked.nothing");
  const per = money(D(r.per));
  return r.capAMonth === undefined ? t("cards.worked.rate", { count: r.points, per }) : t("cards.worked.rateCapped", { count: r.points, per, cap: quantity(D(r.capAMonth), 0) });
}

/** The days a rule holds for, after the card's name. */
function ruleDays(product: string, e: EarnRule): string {
  if (e.from !== undefined && e.to !== undefined) return t("cards.worked.ruleBetween", { product, from: e.from, to: e.to });
  if (e.from !== undefined) return t("cards.worked.ruleFrom", { product, from: e.from });
  if (e.to !== undefined) return t("cards.worked.ruleTo", { product, to: e.to });
  return t("cards.worked.ruleAllDays", { product });
}

/** The rule as its issuer publishes it, a line a kind of purchase, so that what a figure was worked out by is on the page beside it. */
function RuleUsed({ rule }: { rule: CardRule }) {
  return (
      <Table className="mb-2 max-w-4xl">
        <thead>
          <tr>
            <Th>{t("cards.worked.ruleCard")}</Th>
            <Th>{t("cards.worked.ruleWhat")}</Th>
            <Th>{t("cards.worked.ruleEarns")}</Th>
          </tr>
        </thead>
        <tbody>
          {rule.rules.flatMap((e, i) => {
            const classes = EARN_CLASSES.filter((c) => e.classes !== undefined && c in e.classes);
            const rows: [string, string][] = [
              ...classes.map((c): [string, string] => [t(CLASS_KEY[c]), rateSaid(e.classes![c] ?? null)]),
              ...(e.overseasTimes !== undefined ? [[t("cards.worked.overseas"), t("cards.worked.times", { times: quantity(D(e.overseasTimes), 0) })] as [string, string]] : []),
              [t(classes.length > 0 || e.overseasTimes !== undefined ? "cards.worked.base" : "cards.worked.baseOnly"), rateSaid(e.base)],
            ];
            return rows.map(([what, earns], j) => (
              <tr key={`${i}:${j}`} className={ROW}>
                <Td>{j === 0 ? ruleDays(rule.names[0]!, e) : ""}</Td>
                <Td>{what}</Td>
                <Td>{earns}</Td>
              </tr>
            ));
          })}
        </tbody>
      </Table>
  );
}

/**
 * What the card earned by the rule its issuer publishes, where no statement prints it: the figure, the rule it was worked out
 * by, where it earned and what the rule gives nothing for. Set apart from everything printed, and named as worked out.
 */
function Worked({ worked, spent, card, period }: Shown & { worked: CardWorked; spent: Spending }) {
  const [allPayees, setAllPayees] = useViewState("allWorkedPayees", false);
  const { total, none, overseas, capped } = worked;
  const nameOf = (key: string) => spent.parties.get(key)?.name ?? key;
  const payees = allPayees ? worked.byParty : worked.byParty.slice(0, PAYEES_SHOWN);
  const points = (v: Dec) => fmtUnits(v, "points");
  // the document each rule is from, once where the rules share one
  const sources = worked.rules.map((r) => r.source).filter((src, i, all) => all.findIndex((o) => o.url === src.url && o.checked === src.checked) === i);
  const head = (first: string) => (
    <thead>
      <tr>
        <Th>{first}</Th>
        <Th right>{t("terms.transactions")}</Th>
        <Th right>{t("cards.earning.spent")}</Th>
        <Th right>{t("cards.earning.points")}</Th>
        <Th right>{t("cards.earning.per100", { hundred: hundred() })}</Th>
      </tr>
    </thead>
  );
  const line = (key: string, name: ReactNode, what: string, l: CardWorked["total"]) => (
    <tr key={key} className={ROW}>
      <Td>{name}</Td>
      <Td right>{l.count}</Td>
      <Td right>
        <Figure value={fmtMoney(l.spent, "INR", 0)} ids={l.txnIds} what={what} card={card} period={period} />
      </Td>
      <Td right>{points(l.points)}</Td>
      <Td right>{fmtPer100(l.per100, "points")}</Td>
    </tr>
  );
  return (
    <section className="mb-8">
      <h2 className={H2}>{t("cards.worked.title", { programme: worked.programme, issuer: card.account.institution })}</h2>
      <p className="mb-2 max-w-4xl text-sm">
        {total.per100 === null
          ? t("cards.worked.summaryNoRate", { spent: money(total.spent), points: points(total.points) })
          : t("cards.worked.summary", { spent: money(total.spent), points: points(total.points), per100: fmtPer100(total.per100, "points"), hundred: hundred() })}
      </p>
      <p className="mb-3 max-w-4xl rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">{t("cards.worked.low")}</p>
      <h3 className={H3}>{t("cards.worked.ruleTitle")}</h3>
      {worked.rules.map((r) => (
        <RuleUsed key={r.names[0]} rule={r} />
      ))}
      {sources.map((src) => (
        <p key={`${src.url}|${src.checked}`} className="mt-1 max-w-4xl break-words text-xs text-neutral-500">
          {t("cards.worked.sourceLine", { title: src.title, date: src.checked, url: src.url })}
        </p>
      ))}
      <h3 className={H3}>{t("cards.worked.noneTitle")}</h3>
      {none.count === 0 ? (
        <p className="text-sm">{t("cards.worked.noneAll")}</p>
      ) : (
        <>
          <p className="mb-2 text-sm">{t("cards.worked.noneSays", { count: none.count, spent: money(none.spent) })}</p>
          <Table className="max-w-2xl">
            <thead>
              <tr>
                <Th>{t("cards.worked.noneWhy")}</Th>
                <Th right>{t("cards.earning.none.purchases")}</Th>
                <Th right>{t("cards.earning.spent")}</Th>
              </tr>
            </thead>
            <tbody>
              {none.byWhy.map((n) => (
                <tr key={n.why} className={ROW}>
                  <Td>{t(WHY_KEY[n.why])}</Td>
                  <Td right>{n.count}</Td>
                  <Td right>
                    <Figure value={fmtMoney(n.spent, "INR", 0)} ids={n.txnIds} what={t("cards.labels.workedNoneWhat", { why: t(WHY_KEY[n.why]) })} card={card} period={period} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </>
      )}
      {overseas.count > 0 && (
        <p className="mt-2 max-w-4xl text-sm">
          <ToTransactions rows={rowsOf(overseas.txnIds, t("cards.labels.workedOverseasWhat"), card, period)} name={t("cards.labels.workedOverseasWhat")}>
            {t("cards.worked.overseasSays", { count: overseas.count, spent: money(overseas.spent), points: points(overseas.points) })}
          </ToTransactions>
        </p>
      )}
      {capped.count > 0 && (
        <p className="mt-2 max-w-4xl text-sm">
          <ToTransactions rows={rowsOf(capped.txnIds, t("cards.labels.workedCappedWhat"), card, period)} name={t("cards.labels.workedCappedWhat")}>
            {t("cards.worked.cappedSays", { count: capped.count })}
          </ToTransactions>
        </p>
      )}
      {worked.byParty.length > 0 && (
        <>
          <h3 className={H3}>{t("cards.worked.byPayee")}</h3>
          <Table>
            {head(t("terms.payee"))}
            <tbody>{payees.map((l) => line(l.key, <LongName text={nameOf(l.key)} />, nameOf(l.key), l))}</tbody>
          </Table>
          {worked.byParty.length > PAYEES_SHOWN && (
            <button type="button" className="mt-2 text-xs text-neutral-600 underline underline-offset-2 dark:text-neutral-400" onClick={() => setAllPayees(!allPayees)}>
              {allPayees ? t("cards.earning.showFewer") : t("cards.earning.showAll", { count: worked.byParty.length })}
            </button>
          )}
          <h3 className={H3}>{t("cards.worked.byCategory")}</h3>
          <Table className="max-w-4xl">
            {head(t("spending.category"))}
            <tbody>{worked.byCategory.map((l) => line(l.key, categoryLabel(l.key), categoryLabel(l.key), l))}</tbody>
          </Table>
        </>
      )}
      <Source>{t("cards.worked.source")}</Source>
    </section>
  );
}

/** Cashback and waivers as the statements print them: shown beside the card's money, never added to it. */
function Given({ view }: Shown) {
  if (view.given.length === 0) return null;
  return (
    <section className="mb-8">
      <h2 className={H2}>{t("cards.given.title")}</h2>
      <Table className="max-w-4xl">
        <thead>
          <tr>
            <Th>{t("cards.given.what")}</Th>
            <Th right>{t("cards.given.amount")}</Th>
            <Th right>{t("cards.given.statements")}</Th>
            <Th>{t("cards.given.inAll")}</Th>
          </tr>
        </thead>
        <tbody>
          {view.given.map((g) => (
            <tr key={g.kind} className={ROW}>
              <Td>{t(GIVEN_KEY[g.kind])}</Td>
              <Td right>{fmtMoney(g.amount, "INR", 2)}</Td>
              <Td right>{g.statements}</Td>
              <Td className={g.inAll ? "" : NONE}>{g.inAll ? t("cards.given.inAllOn", { amount: fmtMoney(g.inAll.value, "INR", 2), date: g.inAll.date }) : t("cards.points.notPrinted")}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
      <Source>{t("cards.given.source")}</Source>
    </section>
  );
}

/** The statements dated in the days, each with what it printed; a file's name opens its import. */
function Statements({ card, view }: Shown) {
  if (card.statements.length === 0) return null;
  return (
    <section className="mb-8">
      <h2 className={H2}>{t("cards.statements.title")}</h2>
      {view.statements.length === 0 ? (
        <p className="text-sm">{t("cards.statements.empty")}</p>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>{t("cards.statements.day")}</Th>
              <Th>{t("terms.period")}</Th>
              <Th>{t("cards.statements.file")}</Th>
              <Th>{t("cards.statements.name")}</Th>
              <Th>{t("cards.statements.printed")}</Th>
            </tr>
          </thead>
          <tbody>
            {view.statements.map((s) => {
              const printed = [...s.rewards.map((r) => programmeName({ name: r.programme ?? null, unit: r.unit })), ...(s.given.length > 0 ? [t("cards.statements.cashback")] : [])];
              return (
                  <tr key={s.date} className={ROW}>
                    <Td className="whitespace-nowrap">{fmtDate(s.date)}</Td>
                    <Td className={`whitespace-nowrap ${s.covers ? "" : NONE}`}>{s.covers ? daysLabel(s.covers.from, s.covers.to) : t("cards.points.notPrinted")}</Td>
                    <Td>
                      <Link
                        to="/transactions"
                        state={{ importBatchIds: [...s.batchIds], label: t("transactions.labels.import", { file: asWritten(s.filename), date: dayOf(s.importedAt) }) } satisfies TransactionsRowsState}
                        title={t("cards.statements.openImport")}
                        className={`${LINKED} line-clamp-2 min-w-32 max-w-96 whitespace-normal break-all`}
                      >
                        {s.filename}
                      </Link>
                    </Td>
                    <Td className={s.product ? "" : NONE}>{s.product ? <LongName text={s.product} /> : t("cards.points.notPrinted")}</Td>
                    <Td className={printed.length > 0 ? "" : NONE}>{printed.length > 0 ? <LongName text={list(printed)} /> : t("cards.statements.nothing")}</Td>
                  </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      <Source>{t("cards.statements.source")}</Source>
    </section>
  );
}
