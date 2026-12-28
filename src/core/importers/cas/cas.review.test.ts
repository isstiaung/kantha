// Review: the depository CAS against instruments the ledger already holds.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { resolveInstruments } from "../resolve";

describe("a share whose ISIN changed with a face-value split", () => {
  it("the CAS's new ISIN (same issuer code and class) resolves to the share the tradebook already knows, not a new instrument", async () => {
    const { db, close } = await testDb();
    // the tradebooks gave the share its ISIN before a split; the split re-issued it as …01020
    const share = await repo.createInstrument(db, { name: "SAMPLETOUR", symbol: "SAMPLETOUR", isin: "INE000T01012", kind: "equity", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const resolved = await resolveInstruments(db, [{ isin: "INE000T01020", name: "SAMPLE HOTELS AND TOURISM COMPANY LIMITED" }], "nsdl_cdsl_cas");
    const hit = [...resolved.values()][0]!;
    expect(hit.id).toBe(share.id);
    expect((await repo.listInstruments(db)).filter((i) => i.kind === "equity")).toHaveLength(1);
    close();
  });
});

describe("zero-filling a complete CAS snapshot and T+1 settlement", () => {
  it("a share bought on the statement's own date (credited the next day) is not recorded as not held", async () => {
    const { absentFromSnapshot } = await import("@/core/holdings/snapshot");
    const { D, ZERO } = await import("@/core/model/decimal");
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const x = await repo.createInstrument(db, { name: "SAMPLECO", symbol: "SAMPLECO", isin: "INE000S01019", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    // bought on 30 Jun, the CAS is "as on 30 Jun": the shares reach the demat the next working day, so the CAS does not list them
    await repo.createTransaction(db, { accountId: z.id, instrumentId: x.id, type: "BUY", tradeDate: "2023-06-30", quantity: D(10), price: D(100), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR" });
    const absent = absentFromSnapshot(await repo.allTransactions(db), z.id, "2023-06-30", new Set());
    expect(absent.map((a) => a.instrumentId)).not.toContain(x.id);
    close();
  });
});
