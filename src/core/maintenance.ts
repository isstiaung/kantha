// One-off data maintenance, run after migrations on every open. Each task is keyed by the
// rule that made it necessary and runs once per database; a fresh or reset database records them
// as done the first time through. Tasks must be idempotent and must not need the user.

import type { Db } from "@/core/db/drizzle";
import { isFixedIncomeKind, rebuildAccrualPrices } from "@/core/fixedincome";
import * as repo from "@/core/repo";

export const MAINTENANCE_DONE_KEY = "maintenance.done";

export interface MaintenanceTask {
  key: string;
  /** What it does, for the log line. */
  what: string;
  run: (db: Db) => Promise<void>;
}

export const MAINTENANCE_TASKS: readonly MaintenanceTask[] = [
  {
    key: "accrual-anchors",
    what: "rebuild every deposit's accrual series so it passes through the bank's printed month-end values and keeps full precision for rupee units",
    run: async (db) => {
      for (const i of await repo.listInstruments(db)) if (isFixedIncomeKind(i.kind)) await rebuildAccrualPrices(db, i);
    },
  },
];

/** Run the tasks not yet recorded as done; returns the keys that ran. */
export async function runMaintenance(db: Db, tasks: readonly MaintenanceTask[] = MAINTENANCE_TASKS): Promise<string[]> {
  const done = new Set((await repo.getSetting<string[]>(db, MAINTENANCE_DONE_KEY)) ?? []);
  const ran: string[] = [];
  for (const t of tasks) {
    if (done.has(t.key)) continue;
    await t.run(db);
    done.add(t.key);
    await repo.setSetting(db, MAINTENANCE_DONE_KEY, [...done]);
    ran.push(t.key);
  }
  return ran;
}
