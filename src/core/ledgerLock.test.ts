// One writer of the ledger at a time.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { acquireLedgerLock, withLedgerLock } from "./ledgerLock";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("the ledger lock", () => {
  it("lets one holder in at a time, in the order asked, and releases when the holder throws", async () => {
    const { db, close } = await testDb();
    const log: string[] = [];
    const job = (name: string, fail = false) =>
      withLedgerLock(db, async () => {
        log.push(`in ${name}`);
        await tick();
        await tick();
        log.push(`out ${name}`);
        if (fail) throw new Error(name);
      });
    const results = await Promise.allSettled([job("a"), job("b", true), job("c")]);
    expect(log).toEqual(["in a", "out a", "in b", "out b", "in c", "out c"]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    close();
  });

  it("is per database, and a release twice does nothing", async () => {
    const one = await testDb();
    const two = await testDb();
    const held = await acquireLedgerLock(one.db);
    // another database does not wait for it
    expect(await withLedgerLock(two.db, async () => "free")).toBe("free");
    let entered = false;
    const waiting = withLedgerLock(one.db, async () => void (entered = true));
    await tick();
    expect(entered).toBe(false);
    held();
    held();
    await waiting;
    expect(entered).toBe(true);
    // a second release did not let two in at once
    const order: string[] = [];
    const a = acquireLedgerLock(one.db).then(async (release) => {
      order.push("a");
      await tick();
      order.push("a done");
      release();
    });
    const b = withLedgerLock(one.db, async () => void order.push("b"));
    await Promise.all([a, b]);
    expect(order).toEqual(["a", "a done", "b"]);
    one.close();
    two.close();
  });
});
