// REVIEW 4: ties that are not a choice. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import { FxIndex } from "@/core/engine/market";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { autoConfirm, listTransferLinks } from "./index";
import { AUTO_CONFIRM_SCORE, DEFAULT_FX_TOLERANCE_PCT, DEFAULT_MAX_DAYS, scorePair } from "./match";

const base = { quantity: null, price: null, fees: ZERO, taxes: ZERO, currency: "INR", instrumentId: null } as const;
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-21T12:00:00"));
});
afterAll(() => {
  vi.useRealTimers();
});

describe("REVIEW4 two equal transfers between the same two accounts on one day (a payment split by the bank's limit)", () => {
  it("both are linked: whichever debit is paired with whichever credit, the ledger is the same, so there is nothing for the user to choose", async () => {
    const { db, close } = await testDb();
    const h = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const out1 = await repo.createTransaction(db, { ...base, accountId: h.id, type: "WITHDRAWAL", tradeDate: "2026-01-05", amount: D(100000), narration: "NEFT DR-UTIB0000123-SELF-AXIS BANK-N005260000000001", sourceRowHash: "out1" });
    await repo.createTransaction(db, { ...base, accountId: h.id, type: "WITHDRAWAL", tradeDate: "2026-01-05", amount: D(100000), narration: "NEFT DR-UTIB0000123-SELF-AXIS BANK-N005260000000002", sourceRowHash: "out2" });
    const in1 = await repo.createTransaction(db, { ...base, accountId: a.id, type: "DEPOSIT", tradeDate: "2026-01-05", amount: D(100000), narration: "NEFT/HDFCN5200011111/SELF/HDFC BANK", sourceRowHash: "in1" });
    await repo.createTransaction(db, { ...base, accountId: a.id, type: "DEPOSIT", tradeDate: "2026-01-05", amount: D(100000), narration: "NEFT/HDFCN5200022222/SELF/HDFC BANK", sourceRowHash: "in2" });
    // each pair alone is a certain transfer
    const alone = scorePair(out1, in1, h, a, new FxIndex([]), { maxDays: DEFAULT_MAX_DAYS, fxTolerancePct: DEFAULT_FX_TOLERANCE_PCT });
    expect(alone!.score * 0.9).toBeGreaterThanOrEqual(AUTO_CONFIRM_SCORE);
    const r = await autoConfirm(db);
    expect(r.linked).toHaveLength(2);
    expect((await listTransferLinks(db)).length).toBe(2);
    close();
  });
});
