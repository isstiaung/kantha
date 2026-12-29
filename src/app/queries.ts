import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useDb } from "./DbProvider";
import * as repo from "@/core/repo";
import type { Db } from "@/core/db/drizzle";
import { loadEngineInput } from "@/core/reconcile/load";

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

/** A page of rows. While the next one loads (another page, a letter typed in the search) the last one stays, marked `isPlaceholderData`. */
export function useTransactions(filter: repo.TransactionFilter, page: { limit: number; offset: number; sort?: repo.TransactionSort }) {
  const { db } = useDb();
  return useQuery({
    queryKey: keys.transactions(filter, page),
    queryFn: () => repo.listTransactions(db, filter, page),
    placeholderData: keepPreviousData,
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
    // the same object the reconciliation and To settle read, so nothing is loaded or worked out twice
    queryFn: () => loadEngineInput(db),
  });
}

/**
 * For a mutation's `onSettled`: everything derived from the ledger is read again, whichever way the save went. A page opened during
 * a save that fails has read figures since taken back. A failure is told at once, not after the reading.
 */
export const readAgain = (qc: QueryClient) => (_saved: unknown, failed: Error | null): Promise<void> | undefined => {
  const read = qc.invalidateQueries();
  return failed ? undefined : read;
};

/** A mutation that reads again everything derived from the ledger once it settles. */
export function useDbMutation<TArgs, TResult>(fn: (db: Db, args: TArgs) => Promise<TResult>) {
  const { db } = useDb();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: TArgs) => fn(db, args),
    onSettled: readAgain(qc),
  });
}
