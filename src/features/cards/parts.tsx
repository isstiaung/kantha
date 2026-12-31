// What the list of cards and a card's page share: the cards as they are read, the choice of days, and how a figure is written.
import { useMemo, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import type { CashFlowStep } from "@/core/cashflow";
import { readCards, type CardPrints, type CardRead, type ProgrammePoints } from "@/core/cards";
import { D, type Dec } from "@/core/model/decimal";
import { today, type IsoDate } from "@/core/model/dates";
import type { Spending } from "@/core/spending";
import { useImportBatches } from "@/app/queries";
import { useViewState } from "@/app/viewState";
import { useSpent } from "@/features/spending/useSpent";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";
import { t, type StringKey } from "@/strings";
import { money, month as monthLabel, quantity } from "@/strings/format";
import type { Loadable } from "@/ui/loadState";
import { Button, Select } from "@/ui/primitives";
import { ALL, cardPeriods, openedOn, type CardRange, type CardsOpenState } from "./period";

/** Every credit card as the pages read it; null until the ledger and the imports are loaded. */
export function useCards(): { cards: CardRead[] | null; spent: Spending | null; queries: readonly Loadable[] } {
  const { spent, analytics, queries } = useSpent();
  const batches = useImportBatches();
  const cards = useMemo(() => {
    if (!spent || !analytics || !batches.data) return null;
    const { accounts, transactions } = analytics.input;
    return readCards({ accounts, batches: batches.data, transactions, spent });
  }, [spent, analytics, batches.data]);
  return { cards, spent, queries: [...queries, batches] };
}

const STEP_KEY: Record<CashFlowStep, StringKey> = { fy: "cashflow.steps.fy", year: "cashflow.steps.year", month: "cashflow.steps.month" };

export interface ChosenDays {
  range: CardRange;
  /** The days in words: "FY 2026-27", "Dec 2026", "All time". */
  label: string;
  /** What a link to another Cards page passes, to open it on the same days. */
  open: CardsOpenState;
  /** The buttons and the list the days are chosen with: Spending's own. */
  control: ReactNode;
}

/**
 * The days a Cards page shows, from `first` (the first day anything it shows is on) to today, and the control they are
 * chosen with. A page opened from the list starts on the list's days.
 */
export function useChosenDays(first: IsoDate | null): ChosenDays {
  const opened = openedOn(useLocation().state);
  const [step, setStep] = useViewState<CashFlowStep>("step", opened?.step ?? "fy");
  /** A period's key, ALL, or null for the period today falls in. */
  const [picked, setPicked] = useViewState<string | null>("picked", opened?.picked ?? null);
  const asOf = today();
  const { periods, range } = useMemo(() => cardPeriods(step, picked, first, asOf), [step, picked, first, asOf]);
  const named = (label: string) => (step === "month" ? monthLabel(label) : label);
  const label = range.period ? named(range.period.label) : t("spending.page.allTime");
  const control = (
    <div className="flex flex-wrap items-center gap-1">
      {(Object.keys(STEP_KEY) as CashFlowStep[]).map((s) => (
        <Button
          key={s}
          size="sm"
          variant={step === s ? "primary" : "secondary"}
          aria-pressed={step === s}
          onClick={() => {
            setStep(s);
            setPicked(picked === ALL ? ALL : null);
          }}
        >
          {t(STEP_KEY[s])}
        </Button>
      ))}
      <Select aria-label={t("cards.page.periodLabel")} className="ml-2 w-44" value={range.key} onChange={(e) => setPicked(e.target.value)}>
        {[...periods].reverse().map((p) => (
          <option key={p.key} value={p.key}>
            {p.soFar ? t("cashflow.period.labelSoFar", { period: named(p.label) }) : named(p.label)}
          </option>
        ))}
        <option value={ALL}>{t("spending.page.allTime")}</option>
      </Select>
    </div>
  );
  return { range, label, open: { step, picked }, control };
}

export const PRINTS_BADGE: Record<CardPrints, StringKey> = {
  rows: "cards.prints.badge.rows",
  summary: "cards.prints.badge.summary",
  balance: "cards.prints.badge.balance",
  nothing: "cards.prints.badge.nothing",
  notRead: "cards.prints.badge.notRead",
  noStatements: "cards.prints.badge.noStatements",
};

/** How a card's state reads on a badge: what needs the reader to do something stands out. */
export const printsTone = (p: CardPrints): "neutral" | "green" | "amber" => (p === "notRead" ? "amber" : p === "rows" ? "green" : "neutral");

const HUNDRED = D(100);
/** "₹100", as every "per ₹100 spent" names it. */
export const hundred = (): string => money(HUNDRED);

/** A programme's figure in its own unit: points as a number, a programme counted in money as rupees. */
export const fmtUnits = (v: Dec | null | undefined, unit: "points" | "money"): string => (unit === "money" ? money(v) : quantity(v, 2));

/** A figure per ₹100 spent: at most two decimals, in the programme's unit. */
export const fmtPer100 = (v: Dec | null | undefined, unit: "points" | "money"): string => (v === null || v === undefined ? t("terms.format.none") : fmtUnits(v.toDecimalPlaces(2), unit));

/** A programme by the name its statements give it, or what it counts where they give none. */
export const programmeName = (p: Pick<ProgrammePoints, "name" | "unit">): string => p.name ?? t(p.unit === "money" ? "cards.points.unnamedMoney" : "cards.points.unnamed");

/** What the transactions opened from a figure are, in words: the figure, the card and the days. */
export function rowsOf(ids: readonly string[], what: string, card: CardRead, period: string): TransactionsRowsState {
  return { ids: [...new Set(ids)], label: t("cards.labels.of", { what, card: card.account.name, period }) };
}

/** Statements imported before the app read their rewards: said where it cannot be missed, with the way to the page that reads them again. */
export function NotRead({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
      <span className="max-w-3xl">{children}</span>
      <Link to="/import" className="rounded-md bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-neutral-700 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300">
        {t("cards.prints.toImport")}
      </Link>
    </div>
  );
}

/** Where a section's figures come from, under it. */
export function Source({ children }: { children: ReactNode }) {
  return <p className="mt-2 max-w-4xl text-xs text-neutral-500">{children}</p>;
}
