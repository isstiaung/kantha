// Pull everything the valuation engine needs out of the database in one go.
// Shared by reconciliation and the report exports.

import type { Db } from "@/core/db/drizzle";
import { once } from "@/core/db/once";
import { buildPositionBook } from "@/core/engine/positions";
import { buildValuationContext, valuedByInstrument, weakestValue, type EngineInput, type ValuedBy } from "@/core/engine/valuation";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";

/** Shared by everything that asks between two writes (`once`): callers must not change it. */
export function loadEngineInput(db: Db): Promise<EngineInput> {
  return once(db, "engineInput", () => readEngineInput(db));
}

async function readEngineInput(db: Db): Promise<EngineInput> {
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

/** What every held instrument is valued by on `date` (`ValuedBy`), as net worth counts it; held in several accounts, the weakest. */
export async function heldValuedBy(db: Db, date: IsoDate): Promise<Map<string, ValuedBy>> {
  const input = await loadEngineInput(db);
  const ctx = buildValuationContext(input);
  const all = valuedByInstrument([...buildPositionBook(input.transactions, date, ctx.fx).positions()], date, ctx);
  return new Map([...all].flatMap(([id, list]) => {
    const by = weakestValue(list.map((h) => h.by));
    return by ? [[id, by] as const] : [];
  }));
}
