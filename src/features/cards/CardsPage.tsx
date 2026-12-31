// Cards: every credit card with what it gave and what it cost over the days chosen. Each card's name opens its own page.
import { useMemo } from "react";
import { Link } from "react-router";
import { cardOver, moneyLines, type CardRead, type CardView } from "@/core/cards";
import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { ToTransactions } from "@/features/accounts/ToTransactions";
import { t } from "@/strings";
import { Badge, EmptyState, loadGate, LongName, PageHeader, Table, Td, Th } from "@/ui/primitives";
import { fmtMoney } from "@/ui/format";
import { fmtUnits, hundred, NotRead, PRINTS_BADGE, printsTone, programmeName, rowsOf, Source, useCards, useChosenDays } from "./parts";

/** How a link to a card's page is told from plain text: as a name that leads to its transactions is. */
const LINKED = "font-medium underline decoration-neutral-300 underline-offset-2 hover:decoration-current dark:decoration-neutral-600";

export function CardsPage() {
  const { cards, queries } = useCards();
  const first = useMemo(() => (cards ?? []).reduce<IsoDate | null>((a, c) => (c.first !== null && (a === null || c.first < a) ? c.first : a), null), [cards]);
  const days = useChosenDays(first);
  const { range } = days;
  const views = useMemo(() => (cards ?? []).map((card) => ({ card, view: cardOver(card, range.from, range.to) })), [cards, range.from, range.to]);

  const waiting = loadGate([...queries], { failed: t("cards.page.loadWhat") });
  if (waiting) return waiting;
  if (!cards || cards.length === 0) {
    return (
      <>
        <PageHeader title={t("cards.page.title")} />
        <EmptyState title={t("cards.page.emptyTitle")} hint={t("cards.page.emptyHint")} />
      </>
    );
  }

  const notRead = views.filter((v) => v.card.prints === "notRead").length;
  const sum = (of: (v: CardView) => Dec): Dec => views.reduce((s, v) => s.plus(of(v.view)), ZERO);
  const all = { spent: sum((v) => v.ret.spent), back: sum((v) => v.ret.back), cost: sum((v) => v.ret.cost), net: sum((v) => v.ret.net) };
  const per100 = (net: Dec, spent: Dec): string => (spent.gt(0) ? fmtMoney(net.div(spent).times(100), "INR", 2) : t("terms.format.none"));

  return (
    <>
      <PageHeader title={t("cards.page.title")} subtitle={t("cards.page.subtitle", { from: range.from, to: range.to })} actions={days.control} />
      {notRead > 0 && <NotRead>{t("cards.prints.notReadSome", { count: notRead })}</NotRead>}
      <Table>
        <thead>
          <tr>
            <Th>{t("cards.list.card")}</Th>
            <Th>{t("cards.list.points")}</Th>
            <Th right>{t("cards.list.spent")}</Th>
            <Th right>{t("cards.list.back")}</Th>
            <Th right>{t("cards.list.cost")}</Th>
            <Th right>{t("cards.list.net")}</Th>
            <Th right>{t("cards.list.netPer100", { hundred: hundred() })}</Th>
            <Th>{t("cards.list.prints")}</Th>
          </tr>
        </thead>
        <tbody>
          {views.map(({ card, view }) => (
            <tr key={card.account.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
              <Td>
                <Link to={`/cards/${card.account.id}`} state={days.open} title={t("cards.list.open")} className={`${LINKED} line-clamp-2 min-w-32 max-w-64 whitespace-normal break-words`}>
                  {card.account.name}
                </Link>
                <LongName text={card.products.at(-1)?.product ? `${card.account.institution} · ${card.products.at(-1)!.product}` : card.account.institution} className="text-xs text-neutral-500" />
              </Td>
              <Td>
                <PointsSaid view={view} />
              </Td>
              <Td right>
                <Spent card={card} view={view} period={days.label} />
              </Td>
              <Td right>{fmtMoney(view.ret.back, "INR", 0)}</Td>
              <Td right>{fmtMoney(view.ret.cost, "INR", 0)}</Td>
              <Td right className={view.ret.net.lt(0) ? "text-red-700 dark:text-red-400" : ""}>
                {fmtMoney(view.ret.net, "INR", 0)}
              </Td>
              <Td right>{per100(view.ret.net, view.ret.spent)}</Td>
              <Td>
                <Badge tone={printsTone(card.prints)}>{t(PRINTS_BADGE[card.prints])}</Badge>
                {view.worked.length > 0 && (
                  <div className="mt-1">
                    <Badge tone="amber">{t("cards.prints.badge.worked")}</Badge>
                  </div>
                )}
              </Td>
            </tr>
          ))}
          {views.length > 1 && (
            <tr className="font-medium">
              <Td>{t("cards.list.all")}</Td>
              <Td />
              <Td right>{fmtMoney(all.spent, "INR", 0)}</Td>
              <Td right>{fmtMoney(all.back, "INR", 0)}</Td>
              <Td right>{fmtMoney(all.cost, "INR", 0)}</Td>
              <Td right>{fmtMoney(all.net, "INR", 0)}</Td>
              <Td right>{per100(all.net, all.spent)}</Td>
              <Td />
            </tr>
          )}
        </tbody>
      </Table>
      <Source>{t("cards.list.source")}</Source>
    </>
  );
}

/** What was spent on a card, leading to its purchases and refunds. */
function Spent({ card, view, period }: { card: CardRead; view: CardView; period: string }) {
  const shown = fmtMoney(view.ret.spent, "INR", 0);
  const ids = moneyLines(view.money).flatMap((l) => (l.kind === "purchases" || l.kind === "refunds" ? l.line.txnIds : []));
  if (ids.length === 0) return <>{shown}</>;
  return (
    <ToTransactions rows={rowsOf(ids, t("cards.tiles.spentNote"), card, period)} name={card.account.name} className="num">
      {shown}
    </ToTransactions>
  );
}

/** What the statements dated in the days print of each programme, a line a programme; and what an issuer's rule gives where they print none, named as worked out. */
function PointsSaid({ view }: { view: CardView }) {
  if (view.points.length === 0 && view.worked.length === 0) return <span className="text-xs text-neutral-500">{t("cards.list.noPoints")}</span>;
  return (
    <div className="flex min-w-48 max-w-80 flex-col gap-0.5 whitespace-normal text-sm">
      {view.worked.map((w) => (
        <div key={`worked:${w.programme}`} className="break-words">
          {t("cards.list.worked", { programme: w.programme, points: fmtUnits(w.total.points, "points") })}
        </div>
      ))}
      {view.points.map((p) => {
        const programme = programmeName(p);
        const earned = p.earned !== null ? fmtUnits(p.earned, p.unit) : null;
        const balance = p.balance ? { balance: fmtUnits(p.balance.value, p.unit), date: p.balance.on } : null;
        return (
          <div key={p.key} className="break-words">
            {earned !== null && p.unit === "money"
              ? t("cards.list.inRupees", { programme, earned })
              : earned !== null && balance
                ? t("cards.list.earnedBalance", { programme, earned, ...balance })
                : earned !== null
                  ? t("cards.list.earned", { programme, earned })
                  : balance
                    ? t("cards.list.balance", { programme, ...balance })
                    : programme}
          </div>
        );
      })}
    </div>
  );
}
