import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDb } from "./DbProvider";
import * as repo from "@/core/repo";
import type { Db } from "@/core/db/drizzle";

export const keys = {
  accounts: ["accounts"] as const,
  instruments: ["instruments"] as const,
  transactions: (f: repo.TransactionFilter, page: { limit: number; offset: number }) =>
    ["transactions", f, page] as const,
  engineInput: ["engineInput"] as const,
  settings: ["settings"] as const,
  importBatches: ["importBatches"] as const,
  importPresets: ["importPresets"] as const,
  checkpoints: ["checkpoints"] as const,
};

export function useAccounts() {
  const { db } = useDb();
  return useQuery({ queryKey: keys.accounts, queryFn: () => repo.listAccounts(db) });
}

export function useInstruments() {
  const { db } = useDb();
  return useQuery({ queryKey: keys.instruments, queryFn: () => repo.listInstruments(db) });
}

export function useTransactions(filter: repo.TransactionFilter, page: { limit: number; offset: number; sort?: repo.TransactionSort }) {
  const { db } = useDb();
  return useQuery({
    queryKey: keys.transactions(filter, page),
    queryFn: () => repo.listTransactions(db, filter, page),
  });
}

export function useAppSettings() {
  const { db } = useDb();
  return useQuery({ queryKey: keys.settings, queryFn: () => repo.getAppSettings(db) });
}

export function useImportBatches() {
  const { db } = useDb();
  return useQuery({ queryKey: keys.importBatches, queryFn: () => repo.listImportBatches(db) });
}

export function useImportPresets() {
  const { db } = useDb();
  return useQuery({ queryKey: keys.importPresets, queryFn: () => repo.listImportPresets(db) });
}

/** Everything the valuation engine needs, fetched together. */
export function useEngineInput() {
  const { db } = useDb();
  return useQuery({
    queryKey: keys.engineInput,
    queryFn: async () => {
      const [transactions, instruments, accounts, prices, fxRates, valuations, settings] = await Promise.all([
        repo.allTransactions(db),
        repo.listInstruments(db),
        repo.listAccounts(db),
        repo.allPrices(db),
        repo.allFxRates(db),
        repo.allValuations(db),
        repo.getAppSettings(db),
      ]);
      // the Settings toggle governs whether vested options count in net worth
      return { transactions, instruments, accounts, prices, fxRates, valuations, esopVestedInNetWorth: settings.esopVestedInNetWorth };
    },
  });
}

/** A mutation that invalidates everything derived from the ledger on success. */
export function useDbMutation<TArgs, TResult>(fn: (db: Db, args: TArgs) => Promise<TResult>) {
  const { db } = useDb();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: TArgs) => fn(db, args),
    onSuccess: () => qc.invalidateQueries(),
  });
}
