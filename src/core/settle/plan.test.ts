// When a plan source counts as imported. A holding platform is in once a holding is, not on a cash row typed in.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { openItems } from "./index";

describe("the import plan: a holding platform needs a holding", () => {
  it("an opening cash row typed into a Wint account keeps the plan entry; a bond entered by hand brings it in", async () => {
    const { db, close } = await testDb();
    const wint = await repo.createAccount(db, { name: "Bonds", institution: "Wint Wealth", type: "bond_platform", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: wint.id, instrumentId: null, type: "OPENING_BALANCE", tradeDate: "2025-01-01", quantity: null, price: null, amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "opening cash" });
    const plan = () => openItems(db, "2026-10-30").then((items) => items.find((i) => i.kind === "plan" && /wint/i.test(i.title)));
    expect((await plan())!.detail).toMatch(/cash recorded but no holdings yet/);
    const bond = await repo.createInstrument(db, { kind: "bond", name: "SAMPLE SDI", symbol: null, isin: null, currency: "INR", assetClass: "debt", geography: "india" });
    await repo.createTransaction(db, { accountId: wint.id, instrumentId: bond.id, type: "BUY", tradeDate: "2025-01-02", quantity: D(1), price: D(1000), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "bought" });
    expect(await plan()).toBeUndefined();
    close();
  });
});
