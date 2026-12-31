import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { describeDecision, perform } from "@/core/decisions";
import { claimMarks, claimRowKey } from "./claims";
import { D } from "@/core/model/decimal";

describe("spending.claim", () => {
  it("is kept under every form of a party's name, taken back by saying it is not, and journalled", async () => {
    const { db } = await testDb();
    await perform(db, "spending.claim", { payee: "AN AIRLINE", keys: ["ANAIR", "ANAIRLINE"], claim: true });
    expect(await claimMarks(db)).toEqual({ ANAIR: "all", ANAIRLINE: "all" });
    expect((await db.query.decisions.findMany()).map((d) => [d.kind, d.status])).toEqual([["spending.claim", "applied"]]);
    await perform(db, "spending.claim", { payee: "AN AIRLINE", keys: ["ANAIR", "ANAIRLINE"], claim: false });
    expect(await claimMarks(db)).toEqual({});
  });

  it("of one row is kept under its party, day and amount: to be reimbursed, the owner's own, or by its payee again", async () => {
    const { db } = await testDb();
    const key = claimRowKey("ANAIRLINE", { tradeDate: "2025-05-02", amount: D("9000"), currency: "INR" }, false);
    expect(key).toBe("ANAIRLINE|2025-05-02|9000.00");
    // money back from the same payee, and the same figure in another currency, are other rows
    expect(claimRowKey("ANAIRLINE", { tradeDate: "2025-05-02", amount: D("9000"), currency: "INR" }, true)).toBe("ANAIRLINE|2025-05-02|in:9000.00");
    expect(claimRowKey("ANAIRLINE", { tradeDate: "2025-05-02", amount: D("9000"), currency: "USD" }, false)).toBe("ANAIRLINE|2025-05-02|USD:9000.00");
    const row = { date: "2025-05-02", amount: "9000" };
    await perform(db, "spending.claim", { payee: "AN AIRLINE", keys: [key], claim: true, row });
    expect(await claimMarks(db)).toEqual({ [key]: "yes" });
    await perform(db, "spending.claim", { payee: "AN AIRLINE", keys: [key], claim: false, row });
    expect(await claimMarks(db)).toEqual({ [key]: "no" });
    await perform(db, "spending.claim", { payee: "AN AIRLINE", keys: [key], claim: null, row });
    expect(await claimMarks(db)).toEqual({});
  });

  it("is said in words", () => {
    const row = { date: "2025-05-02", amount: "-9000" };
    expect(describeDecision("spending.claim", { payee: "AN AIRLINE", keys: ["ANAIRLINE"], claim: true })).toBe("Spending: everything paid to AN AIRLINE is to be reimbursed");
    expect(describeDecision("spending.claim", { payee: "AN AIRLINE", keys: ["ANAIRLINE"], claim: false })).toBe("Spending: what is paid to AN AIRLINE is no longer to be reimbursed");
    expect(describeDecision("spending.claim", { payee: "AN AIRLINE", keys: ["k"], claim: true, row })).toBe("Spending: ₹9,000 to AN AIRLINE on 2 May 2025 is to be reimbursed");
    expect(describeDecision("spending.claim", { payee: "AN AIRLINE", keys: ["k"], claim: false, row })).toBe("Spending: ₹9,000 to AN AIRLINE on 2 May 2025 is your own, not to be reimbursed");
    expect(describeDecision("spending.claim", { payee: "AN AIRLINE", keys: ["k"], claim: null, row })).toBe("Spending: ₹9,000 to AN AIRLINE on 2 May 2025 goes by its payee again");
  });
});
