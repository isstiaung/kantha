// State-machine audit: maintenance on open. Tasks run in list order with no isolation, so one
// every-open task that throws stops the open (DbProvider rejects) and the once-tasks after it never run or get recorded.

import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { MAINTENANCE_DONE_KEY, runMaintenance, type MaintenanceTask } from "./maintenance";

describe("maintenance tasks", () => {
  it("one task failing does not stop the open or the tasks after it", async () => {
    const { db } = await testDb();
    const ran: string[] = [];
    const tasks: MaintenanceTask[] = [
      { key: "every-that-throws", every: true, what: "an every-open task on data it cannot read", run: async () => { throw new Error("bad data"); } },
      { key: "once-after-it", what: "a one-off migration", run: async () => { ran.push("once-after-it"); } },
    ];
    // FINDING: runMaintenance rethrows; openDatabase (src/app/DbProvider.tsx) then fails on every open until the data is
    // fixed outside the app, and the once-task after it is neither run nor recorded
    await expect(runMaintenance(db, tasks)).resolves.toBeDefined();
    expect(ran).toEqual(["once-after-it"]);
    expect((await repo.getSetting<string[]>(db, MAINTENANCE_DONE_KEY)) ?? []).toContain("once-after-it");
  });
});
