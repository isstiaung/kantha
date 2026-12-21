// Pull everything the valuation engine needs out of the database in one go.
// Shared by reconciliation and the report exports.

import type { Db } from "@/core/db/drizzle";
import type { EngineInput } from "@/core/engine/valuation";
import * as repo from "@/core/repo";

export async function loadEngineInput(db: Db): Promise<EngineInput> {
  const [transactions, instruments, accounts, prices, fxRates, valuations, settings] = await Promise.all([
    repo.allTransactions(db),
    repo.listInstruments(db),
    repo.listAccounts(db),
    repo.allPrices(db),
    repo.allFxRates(db),
    repo.allValuations(db),
    repo.getAppSettings(db),
  ]);
  return { transactions, instruments, accounts, prices, fxRates, valuations, baseCurrency: "INR", staleDays: settings.staleDays, esopVestedInNetWorth: settings.esopVestedInNetWorth };
}
