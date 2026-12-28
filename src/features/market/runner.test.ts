// Start over and Restore run alone: no decision, even one that takes no ledger lock, runs while the data is replaced.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { exclusive, perform } from "@/core/decisions/journal";
import * as repo from "@/core/repo";
import { replacingData } from "./runner";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("replacing the data", () => {
  it("a setting saved mid-wipe waits for the wipe; the wipe waits for a decision already running", async () => {
    const { db, close } = await testDb();
    await perform(db, "settings.save", { baseCurrency: "INR" });
    expect(await repo.countDecisions(db)).toBe(1);

    // a wipe in progress: a setting saved meanwhile does not run until it is done
    let finishWipe!: () => void;
    const wiping = new Promise<void>((r) => (finishWipe = r));
    const events: string[] = [];
    const wipe = replacingData(db, async () => {
      events.push("wipe:start");
      await wiping;
      await repo.resetAllData(db);
      events.push("wipe:end");
    });
    await tick();
    const saved = perform(db, "settings.save", { baseCurrency: "INR" }).then(() => void events.push("setting"));
    await tick();
    await tick();
    expect(events).toEqual(["wipe:start"]);
    finishWipe();
    await Promise.all([wipe, saved]);
    expect(events).toEqual(["wipe:start", "wipe:end", "setting"]);
    // the decision landed on the emptied database, after the wipe, not lost inside it
    expect(await repo.countDecisions(db)).toBe(1);

    // a decision already running (the journal held): the wipe starts only once it is done
    let finishDecision!: () => void;
    const deciding = new Promise<void>((r) => (finishDecision = r));
    const order: string[] = [];
    const decision = exclusive(db, async () => {
      await deciding;
      order.push("decision");
    });
    const second = replacingData(db, async () => void order.push("wipe"));
    await tick();
    await tick();
    expect(order).toEqual([]);
    finishDecision();
    await Promise.all([decision, second]);
    expect(order).toEqual(["decision", "wipe"]);
    close();
  });
});
