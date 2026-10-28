// TanStack Query hooks for the fixed-income page, over the DB from useDb().

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import type { Account, Instrument } from "@/core/db/schema";
import { ZERO, type Dec } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { buildPositions } from "@/core/engine/positions";
import {
  createFixedIncomeHolding,
  isFixedIncomeKind,
  maturityValue,
  nextEventAfter,
  termsOf,
  unitValueOn,
  updateFixedIncomeHolding,
  type FixedIncomeTerms,
  type NewFixedIncomeHolding,
  type NextEvent,
} from "@/core/fixedincome";

export interface FixedIncomeHolding {
  instrument: Instrument;
  /** null when the instrument's identifiers do not hold complete terms. */
  terms: FixedIncomeTerms | null;
  account: Account | null;
  /** Units held across accounts (1 for an FD). */
  quantity: Dec;
  /** Open-lot cost in the instrument currency. */
  cost: Dec;
  /** quantity × per-unit accrual value today; null without terms. */
  valueToday: Dec | null;
  /** quantity × per-unit maturity value; null without terms. */
  atMaturity: Dec | null;
  nextEvent: NextEvent | null;
  status: "upcoming" | "active" | "matured" | "closed";
}

export const fixedIncomeKeys = { holdings: ["fixedincome", "holdings"] as const };

/** Accounts an FD/bond can sensibly sit in. */
export const FIXED_INCOME_ACCOUNT_TYPES = new Set<Account["type"]>(["fd_platform", "bond_platform", "bank", "broker"]);

export function useFixedIncomeHoldings() {
  const { db } = useDb();
  return useQuery({
    queryKey: fixedIncomeKeys.holdings,
    queryFn: async (): Promise<{ holdings: FixedIncomeHolding[]; accounts: Account[] }> => {
      const [instruments, transactions, accounts] = await Promise.all([repo.listInstruments(db), repo.allTransactions(db), repo.listAccounts(db)]);
      const positions = buildPositions(transactions);
      const asOf = today();
      const holdings = instruments
        .filter((i) => isFixedIncomeKind(i.kind))
        .map((instrument): FixedIncomeHolding => {
          const mine = positions.filter((p) => p.instrumentId === instrument.id);
          const quantity = mine.reduce((acc, p) => acc.plus(p.quantity), ZERO);
          const cost = mine.reduce((acc, p) => acc.plus(p.costNative), ZERO);
          const accountId = (mine.find((p) => !p.quantity.isZero()) ?? mine[0])?.accountId;
          const account = accounts.find((a) => a.id === accountId) ?? null;
          const terms = termsOf(instrument);
          const matured = terms !== null && terms.maturityDate <= asOf;
          const status: FixedIncomeHolding["status"] = quantity.isZero() ? "closed" : matured ? "matured" : terms && terms.startDate > asOf ? "upcoming" : "active";
          return {
            instrument,
            terms,
            account,
            quantity,
            cost,
            valueToday: terms ? unitValueOn(terms, asOf).times(quantity) : null,
            atMaturity: terms ? (terms.kind === "rd" || terms.unit === "rupee" ? maturityValue(terms) : maturityValue(terms).times(quantity)) : null,
            nextEvent: terms ? nextEventAfter(terms, asOf) : null,
            status,
          };
        })
        .sort((a, b) => (a.terms?.maturityDate ?? "9999").localeCompare(b.terms?.maturityDate ?? "9999"));
      return { holdings, accounts: accounts.filter((a) => FIXED_INCOME_ACCOUNT_TYPES.has(a.type)) };
    },
  });
}

export function useCreateFixedIncome() {
  const { db } = useDb();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: NewFixedIncomeHolding) => createFixedIncomeHolding(db, input),
    onSuccess: () => qc.invalidateQueries(),
  });
}

export function useUpdateFixedIncome() {
  const { db } = useDb();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (a: { instrumentId: string; name: string; isin: string | null; terms: FixedIncomeTerms; notes: string | null }) =>
      updateFixedIncomeHolding(db, a.instrumentId, { name: a.name, isin: a.isin, terms: a.terms, notes: a.notes }),
    onSuccess: () => qc.invalidateQueries(),
  });
}
