import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { serialiseTerms } from "@/core/fixedincome/terms";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { MAINTENANCE_DONE_KEY, MAINTENANCE_TASKS, runMaintenance, type MaintenanceTask } from "./maintenance";
import { hashRows, legacyHashRow, partitionByHash } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";

describe("runMaintenance", () => {
  it("rebuilds deposit series once, anchored to printed values, and records the task as done", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const fd = await repo.createInstrument(db, { kind: "fd", name: "FD 90003 · Axis Bank", symbol: "FD-90003", isin: null, exchange: null, currency: "INR", assetClass: "debt", subClass: "FD", geography: "india", liquidity: "locked", identifiers: serialiseTerms({ kind: "fd", principal: D(40000), rate: D(6.5), startDate: "2018-09-12", maturityDate: "2023-09-12", compounding: "quarterly", payout: "cumulative", unit: "deposit" }), priceSource: "accrual", manualValued: true, notes: null });
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: fd.id, type: "BUY", tradeDate: "2018-09-12", quantity: D(1), price: D(40000), amount: D(40000), fees: D(0), taxes: D(0), currency: "INR", narration: "INB-TD/1/x" });
    await repo.addCheckpoint(db, { accountId: bank.id, date: "2020-12-31", kind: "holding", instrumentId: fd.id, value: D(46352), currency: "INR", source: "axis_relationship" });
    // the app's own tasks, in their order (an add-on in this clone may bring more)
    const own = ["accrual-anchors", "retype-tax-payments", "retype-tax-payments-cin", "retype-payments-typed-as-fees", "saved-terms-confirmed", "accrual-before-term", "accrual-purchase-yield-and-printed-path", "printed-cash-resize", "deposit-exactness", "rekind-isin", "rekind-demat-funds", "trade-times", "rehash-direction-identity", "rehash-zerodha-account-lines", "rehash-balance-identity", "pension-statement-covers", "platform-purchases", "holding-classes", "bond-face-value-prints"];
    expect((await runMaintenance(db)).filter((key) => own.includes(key))).toEqual(own);
    const price = (await repo.pricesFor(db, fd.id)).find((p) => p.date === "2020-12-31");
    expect(price?.price.toFixed(2)).toBe("46352.00");
    expect(await runMaintenance(db)).toEqual([]);
    close();
  });

  it("a task done under the name an earlier version gave it, with a number after it, is not run again; the record keeps that name", async () => {
    const { db, close } = await testDb();
    await repo.setSetting(db, MAINTENANCE_DONE_KEY, ["trade-times-d139"]);
    const ran: string[] = [];
    const task = (key: string): MaintenanceTask => ({ key, what: key, run: async () => void ran.push(key) });
    const tasks = [task("trade-times"), task("trade-times-again")];
    expect(await runMaintenance(db, tasks)).toEqual(["trade-times-again"]);
    expect(await runMaintenance(db, tasks)).toEqual([]);
    expect(ran).toEqual(["trade-times-again"]);
    expect(await repo.getSetting(db, MAINTENANCE_DONE_KEY)).toEqual(["trade-times-d139", "trade-times-again"]);
    close();
  });

  it("a GST challan paid by net banking and imported as a fee becomes a withdrawal; a bank's GST on its own charge stays a fee (retype-tax-payments-cin)", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const row = (narration: string) => repo.createTransaction(db, { accountId: bank.id, type: "FEE", tradeDate: "2026-11-17", amount: D(1000), fees: D(0), taxes: D(0), currency: "INR", narration });
    const challan = await row("GST/BANK REFERENCE NO: R0000000001/CIN NO: ABCD00000000000001");
    const charge = await row("GST ON SMS CHARGES");
    expect(await runMaintenance(db)).toContain("retype-tax-payments-cin");
    const types = new Map((await repo.allTransactions(db)).map((x) => [x.id, x.type]));
    expect([types.get(challan.id), types.get(charge.id)]).toEqual(["WITHDRAWAL", "FEE"]);
    close();
  });

  it("gives tradebook fills imported before times were kept the execution time in their raw cells, once (trade-times)", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Kite", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
    const tradebook = await repo.createImportBatch(db, { source: "zerodha_tradebook", accountId: broker.id, filename: "tradebook.csv", sha256: "a", storedPath: null, rowCount: 2, params: {} });
    const other = await repo.createImportBatch(db, { source: "generic", accountId: broker.id, filename: "other.csv", sha256: "b", storedPath: null, rowCount: 1, params: {} });
    const row = (importBatchId: string, raw: Record<string, unknown>) =>
      repo.createTransaction(db, { accountId: broker.id, type: "DEPOSIT", tradeDate: "2022-09-08", amount: D(1), fees: D(0), taxes: D(0), currency: "INR", importBatchId, raw });
    const fill = await row(tradebook.id, { order_execution_time: "2022-09-08T10:05:10" });
    const fund = await row(tradebook.id, { order_execution_time: "2022-09-08T00:00:00" });
    const elsewhere = await row(other.id, { order_execution_time: "2022-09-08T10:05:10" });
    expect(await runMaintenance(db, MAINTENANCE_TASKS.filter((t) => t.key === "trade-times"))).toEqual(["trade-times"]);
    expect((await repo.getTransaction(db, fill.id))!.tradeAt).toBe("2022-09-08T04:35:10Z");
    expect((await repo.getTransaction(db, fund.id))!.tradeAt).toBeNull();
    expect((await repo.getTransaction(db, elsewhere.id))!.tradeAt).toBeNull();
    close();
  });
  it("rewrites stored row hashes under the direction identity, so the same file still dedupes (rehash-direction-identity)", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const row = (date: string, type: CanonicalRow["type"], amount: number, narration: string, balance: number): CanonicalRow => ({
      tradeDate: date, type, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration, balance: D(balance), rowIndex: 0, raw: { Date: date, Narration: narration, Balance: balance.toFixed(2) },
    });
    // a statement with two identical payments, imported before the identity changed
    const file = [row("2024-04-01", "DEPOSIT", 50000, "NEFT SAMPLE EMPLOYER SALARY", 60000), row("2024-04-02", "WITHDRAWAL", 250, "UPI SAMPLE SHOP", 59750), row("2024-04-02", "WITHDRAWAL", 250, "UPI SAMPLE SHOP", 59750)];
    const store = async (source: string, sha: string) => {
      const b = await repo.createImportBatch(db, { source, accountId: bank.id, filename: `${sha}.csv`, sha256: sha, storedPath: null, rowCount: file.length, params: { mapping: { balance: "Balance" } } });
      const seen = new Map<string, number>();
      for (const r of file) {
        const key = `${r.tradeDate}|${r.narration}`;
        const k = seen.get(key) ?? 0;
        seen.set(key, k + 1);
        await repo.createTransaction(db, { accountId: bank.id, type: r.type, tradeDate: r.tradeDate, amount: r.amount, fees: D(0), taxes: D(0), currency: "INR", narration: r.narration!, importBatchId: b.id, sourceRowHash: await legacyHashRow(source, bank.id, r, k), raw: r.raw });
      }
    };
    await store("generic", "a");
    // the same file once more through the Axis parser (a duplicate the per-parser source key let in): its rows must not collide on the unique hash
    await store("axis_relationship", "b");
    const manual = await repo.createTransaction(db, { accountId: bank.id, type: "DEPOSIT", tradeDate: "2024-04-03", amount: D(1), fees: D(0), taxes: D(0), currency: "INR", importBatchId: null, sourceRowHash: "hand-made", raw: {} });
    expect(await runMaintenance(db, MAINTENANCE_TASKS.filter((t) => t.key === "rehash-direction-identity"))).toEqual(["rehash-direction-identity"]);
    // the same statement, now with a rule that calls the salary interest, through either importer: nothing new
    const again = file.map((r, i) => (i === 0 ? { ...r, type: "INTEREST" as const } : r));
    const stored = new Set((await repo.allTransactions(db)).map((t) => t.sourceRowHash!));
    for (const source of ["generic", "axis_relationship"]) {
      expect(partitionByHash(again, await hashRows(source, bank.id, again), stored).fresh).toHaveLength(0);
    }
    expect(stored.size).toBe(7);
    expect((await repo.getTransaction(db, manual.id))!.sourceRowHash).toBe("hand-made");
    // once only: a second run changes nothing
    const before = (await repo.allTransactions(db)).map((t) => t.sourceRowHash).sort();
    await MAINTENANCE_TASKS.find((t) => t.key === "rehash-direction-identity")!.run(db);
    expect((await repo.allTransactions(db)).map((t) => t.sourceRowHash).sort()).toEqual(before);
    close();
  });

  it("links platform purchases already in the ledger by today's rule, once, and not when linking is turned off (platform-purchases)", async () => {
    for (const on of [true, false]) {
      const { db, close } = await testDb();
      await repo.saveAppSettings(db, { autoAfterImport: on });
      const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
      const bonds = await repo.createAccount(db, { name: "Bonds", institution: "SampleWealth", type: "bond_platform", currency: "INR", country: "IN" });
      const bond = await repo.createInstrument(db, { kind: "bond", name: "Sample NCD", symbol: "INE000X07011", isin: "INE000X07011", currency: "INR", assetClass: "debt", geography: "india" });
      const base = { tradeDate: "2025-06-24", amount: D("64210.35"), fees: D(0), taxes: D(0), currency: "INR" as const };
      const paid = await repo.createTransaction(db, { ...base, accountId: bank.id, type: "WITHDRAWAL", narration: "UPI-SAMPLE WEALTH-X@BANK" });
      await repo.createTransaction(db, { ...base, accountId: bonds.id, instrumentId: bond.id, type: "OPENING_BALANCE", quantity: D(6) });
      const task = MAINTENANCE_TASKS.filter((t) => t.key === "platform-purchases");
      expect(await runMaintenance(db, task)).toEqual(["platform-purchases"]);
      expect((await repo.getTransaction(db, paid.id))!.flowClass).toBe(on ? "internal" : null);
      expect(await runMaintenance(db, task)).toEqual([]);
      close();
    }
  });

  it("a payment to somebody imported as a bank fee for a word typed with it becomes a payment, once; the bank's own charges, the app's own fees and rows entered by hand stay (retype-payments-typed-as-fees)", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const card = await repo.createAccount(db, { name: "Card", institution: "Sample Card", type: "credit_card", currency: "INR", country: "IN" });
    const batch = await repo.createImportBatch(db, { source: "generic", accountId: bank.id, filename: "a.csv", sha256: "a", storedPath: null, rowCount: 9, params: {} });
    const cardBatch = await repo.createImportBatch(db, { source: "generic", accountId: card.id, filename: "b.csv", sha256: "b", storedPath: null, rowCount: 1, params: {} });
    const canonical = (narration: string, balance: number): CanonicalRow => ({ tradeDate: "2025-05-06", type: "FEE", amount: D(250), fees: D(0), taxes: D(0), currency: "INR", narration, balance: D(balance), rowIndex: 0, raw: {} });
    const row = async (narration: string, o: Partial<repo.TransactionInput> = {}) =>
      (await repo.createTransaction(db, { accountId: bank.id, type: "FEE", tradeDate: "2025-05-06", amount: D(250), fees: D(0), taxes: D(0), currency: "INR", narration, importBatchId: batch.id, raw: {}, ...o })).id;
    const file = [canonical("UPI-9000000001-SAMPLECABS@SOMEBANK-000000000001-CHARGE", 9750), canonical("IMPS-000000000002-R SHARMA-ABCD-XXXXXXX0001-AUDIT FEES", 9500)];
    const hashes = await hashRows("generic", bank.id, file);
    const paid = [
      await row(file[0]!.narration!, { sourceRowHash: hashes[0]! }),
      await row(file[1]!.narration!, { sourceRowHash: hashes[1]! }),
      await row("UPI/P2M/000000000003/SAMPLE CABS/CHARGE/SOME BANK"),
      await row("NEFT DR-ABCD0000001-R SHARMA-NETBANK, MUM-N000000000004-PROFESSIONAL FEES"),
    ];
    const stays = [
      // the bank's own lines, whatever rail they mention
      await row("IMPS P2P TXN CHRG 000000000005-MIR0000000001"),
      await row("NEFT CHGS INCL ST & CESS 000000000006"),
      await row("INST-ALERT CHG INC GST APR-JUN 2025-MIR0000000002"),
      await row("DEBIT CARD ANNUAL FEE-MAY-25 000000XXXXXX0001-MIR0000000003"),
      // a fee the app typed for a reason of its own, a fee no fee rule made, a row entered by hand, a card's row
      await row("UPI-SAMPLE REMIT-SR@SOMEBANK-000000000007-REMITTANCE CHARGES", { raw: { remittanceCharge: "x" } }),
      await row("UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000008-LUNCH"),
      await row("UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000009-EXAM FEES", { importBatchId: null }),
      await row("UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000010-EXAM FEES", { accountId: card.id, importBatchId: cardBatch.id }),
    ];
    const task = MAINTENANCE_TASKS.filter((t) => t.key === "retype-payments-typed-as-fees");
    expect(await runMaintenance(db, task)).toEqual(["retype-payments-typed-as-fees"]);
    const typeOf = async (id: string) => (await repo.getTransaction(db, id))!.type;
    expect(await Promise.all(paid.map(typeOf))).toEqual(["WITHDRAWAL", "WITHDRAWAL", "WITHDRAWAL", "WITHDRAWAL"]);
    expect(await Promise.all(stays.map(typeOf))).toEqual(stays.map(() => "FEE"));
    // the same file imported again, typed by today's rule, is the same rows: a row is known by the way its money moved, not by its type
    const again = file.map((r) => ({ ...r, type: "WITHDRAWAL" as const }));
    const stored = new Set((await repo.allTransactions(db)).flatMap((t) => t.sourceRowHash ?? []));
    expect(partitionByHash(again, await hashRows("generic", bank.id, again), stored).fresh).toHaveLength(0);
    expect(await runMaintenance(db, task)).toEqual([]);
    close();
  });
});
