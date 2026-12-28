// Review: pair contradictions on real narration shapes.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { suggestTransfers } from "./index";

describe("an own transfer paid through a UPI app's pseudo-IFSC", () => {
  it("PhonePe's YESB0YBLUPI is the app's routing code, not the payee's bank: the HDFC → Axis self-transfer is still suggested", async () => {
    const { db, close } = await testDb();
    const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const mk = (accountId: string, type: "WITHDRAWAL" | "DEPOSIT", narration: string) => repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: "2024-05-02", quantity: null, price: null, amount: D(20000), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    const out = await mk(hdfc.id, "WITHDRAWAL", "UPI-A N OTHER-9876543210@ybl-YESB0YBLUPI-412345678901-Self transfer");
    const inn = await mk(axis.id, "DEPOSIT", "UPI/P2A/412345678901/A N OTHER/HDFC BANK/Self transfer");
    const s = await suggestTransfers(db);
    expect(s.some((x) => x.from.id === out.id && x.to.id === inn.id)).toBe(true);
    close();
  });
});
