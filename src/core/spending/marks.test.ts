import { describe, expect, it } from "vitest";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { describeDecision } from "@/core/decisions/journal";
import { testDb } from "@/core/db/testing";
import { withLedgerLock } from "@/core/ledgerLock";
import { setSetting } from "@/core/repo/settings";
import { MERCHANT_MARKS_KEY, merchantMarks } from "./marks";

describe("spending.merchant", () => {
  it("keeps the category under every form of the name, in the journal too, and takes it back", async () => {
    const { db } = await testDb();
    await perform(db, "spending.merchant", { merchant: "CORNER STORE", keys: ["CORNERS", "CORNERSTORE"], category: "groceries" });
    expect(await merchantMarks(db)).toEqual({ CORNERS: "groceries", CORNERSTORE: "groceries" });
    expect((await db.query.decisions.findMany()).map((d) => [d.kind, d.status])).toEqual([["spending.merchant", "applied"]]);
    await perform(db, "spending.merchant", { merchant: "A PERSON", keys: ["APERSON"], category: "home" });
    await perform(db, "spending.merchant", { merchant: "CORNER STORE", keys: ["CORNERS", "CORNERSTORE"], category: null });
    expect(await merchantMarks(db)).toEqual({ APERSON: "home" });
  });

  it("says what was decided in words", () => {
    expect(describeDecision("spending.merchant", { merchant: "A PERSON", keys: ["APERSON"], category: "home" })).toBe("Spending: file A PERSON under Rent and home");
    expect(describeDecision("spending.merchant", { merchant: "A PERSON", keys: ["APERSON"], category: null })).toBe("Spending: file A PERSON as the app reads it");
  });

  it("holds when the saved setup is loaded into an empty database", async () => {
    const { db } = await testDb();
    await perform(db, "spending.merchant", { merchant: "CORNER STORE", keys: ["CORNERSTORE"], category: "groceries" });
    await perform(db, "spending.merchant", { merchant: "A PERSON", keys: ["APERSON"], category: "home" });
    await perform(db, "spending.merchant", { merchant: "CORNER STORE", keys: ["CORNERSTORE"], category: "food" });
    const setup = await serialiseSetup(db);
    const after = await testDb();
    await withLedgerLock(after.db, () => loadSetup(after.db, parseSetup(setup)));
    expect(await merchantMarks(after.db)).toEqual({ CORNERSTORE: "food", APERSON: "home" });
  });

  it("drops a stored category the app does not know", async () => {
    const { db } = await testDb();
    await setSetting(db, MERCHANT_MARKS_KEY, { A: "groceries", B: "no such category" });
    expect(await merchantMarks(db)).toEqual({ A: "groceries" });
  });
});
