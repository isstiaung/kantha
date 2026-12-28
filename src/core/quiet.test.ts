// The app does not lock itself in the middle of a write.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { acquireLedgerLock } from "@/core/ledgerLock";
import { D } from "@/core/model/decimal";
import { isQuiet, whenQuiet, writeUnderWay } from "./quiet";

describe("a write under way", () => {
  it("is waited for, until the last of them ends", async () => {
    const one = writeUnderWay();
    const two = writeUnderWay();
    let quiet = false;
    const waited = whenQuiet(5_000).then(() => (quiet = true));
    one();
    one();
    await Promise.resolve();
    expect([quiet, isQuiet()]).toEqual([false, false]);
    two();
    await waited;
    expect([quiet, isQuiet()]).toEqual([true, true]);
  });

  it("that never ends does not keep the app unlocked", async () => {
    const end = writeUnderWay();
    await whenQuiet(10);
    expect(isQuiet()).toBe(false);
    end();
  });

  it("is what a decision and a held ledger are", async () => {
    const { db } = await testDb();
    const made = perform(db, "goal.create", { name: "House", targetAmount: D(500000), targetDate: "2030-03-31", expectedReturnPct: D(8) });
    await Promise.resolve();
    expect(isQuiet()).toBe(false);
    await made;
    expect(isQuiet()).toBe(true);
    const release = await acquireLedgerLock(db);
    expect(isQuiet()).toBe(false);
    release();
    expect(isQuiet()).toBe(true);
  });
});
