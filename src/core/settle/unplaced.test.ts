// A transfer naming more than one of the user's accounts at one platform (Stable Money's FD and bond accounts) that no
// row places is listed for the user to place, never silently spent; and a cash mismatch on an account whose own statements cover
// the days points at the statement of the account the money moved with, whose statements end earlier. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { commitImport } from "@/core/importers/commit";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { unplacedTransfers } from "@/core/transfers";
import { openItems } from "./items";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const row = (db: Db, accountId: string, type: repo.TransactionInput["type"], date: string, amount: string, narration: string, extra: Partial<repo.TransactionInput> = {}) =>
  repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, ...extra });

async function platform(db: Db) {
  const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const fd = await repo.createAccount(db, { name: "FD", institution: "Sample Money", type: "fd_platform", currency: "INR", country: "IN" });
  const bonds = await repo.createAccount(db, { name: "Bonds", institution: "Sample Money", type: "bond_platform", currency: "INR", country: "IN" });
  return { bank, fd, bonds };
}

describe("a transfer naming two of the user's accounts at one platform", () => {
  it("is listed to place, and placing it is the user's decision", async () => {
    const { db, close } = await testDb();
    const { bank, fd } = await platform(db);
    const leg = await row(db, bank.id, "WITHDRAWAL", "2025-02-19", "35000", "UPI-SAMPLE MONEY-SAMPLEPAY@BANK");
    await row(db, bank.id, "DEPOSIT", "2025-02-19", "1", "IMPS-PENNY VERIFY-SAMPLE MONEY");
    const unplaced = await unplacedTransfers(db);
    expect(unplaced.map((u) => [u.leg.amount.toFixed(), u.candidates.map((c) => c.name).sort()])).toEqual([["35000", ["Bonds", "FD"]]]);
    const items = await openItems(db, "2026-11-10");
    expect(items.find((i) => i.id.startsWith("gap:unplaced:"))?.title).toMatch(/₹35,000 in 1 transfer naming Sample Money · (FD|Bonds) and Sample Money · (FD|Bonds)/);
    await perform(db, "transfer.mirror", { legId: leg.id, toAccountId: fd.id });
    expect(await unplacedTransfers(db)).toEqual([]);
    close();
  });

  it("a bond that arrives for the money (at its price, the payment carrying accrued interest) places it", async () => {
    const { db, close } = await testDb();
    const { bank, bonds } = await platform(db);
    await row(db, bank.id, "WITHDRAWAL", "2025-06-16", "87068.10", "UPI-SAMPLE MONEY BROKING");
    const bond = await repo.createInstrument(db, { kind: "bond", name: "Sample NCD", symbol: "INE000X07011", isin: "INE000X07011", currency: "INR", assetClass: "debt", geography: "india" });
    await row(db, bonds.id, "DEPOSIT", "2025-06-20", "86940.35", "Bought on the platform: 9 × Sample NCD", { instrumentId: bond.id, quantity: D(9) });
    expect(await unplacedTransfers(db)).toEqual([]);
    close();
  });
});

describe("transfers no row places, review", () => {
  it("one row vouches for one payment: of two equal payments and one arrival, the second is listed", async () => {
    const { db, close } = await testDb();
    const { bank, bonds } = await platform(db);
    await row(db, bank.id, "WITHDRAWAL", "2025-06-16", "50000", "UPI-SAMPLE MONEY BROKING");
    await row(db, bank.id, "WITHDRAWAL", "2025-06-17", "50000", "UPI-SAMPLE MONEY BROKING");
    const bond = await repo.createInstrument(db, { kind: "bond", name: "Sample NCD", symbol: "INE000X07011", isin: "INE000X07011", currency: "INR", assetClass: "debt", geography: "india" });
    await row(db, bonds.id, "DEPOSIT", "2025-06-20", "50000", "Bought: 5 × Sample NCD", { instrumentId: bond.id, quantity: D(5) });
    expect((await unplacedTransfers(db)).map((u) => u.leg.tradeDate)).toHaveLength(1);
    close();
  });

  it("a payment reversed into the same account within days is not listed", async () => {
    const { db, close } = await testDb();
    const { bank } = await platform(db);
    // the bank's credit back carries the payment's reference number
    await row(db, bank.id, "WITHDRAWAL", "2025-03-12", "47310.28", "UPI/P2M/507112345678/SAMPLE MONEY/BANK");
    await row(db, bank.id, "DEPOSIT", "2025-03-12", "47310.28", "UPI/P2M/507112345678/987654321012/120325/BANK");
    expect(await unplacedTransfers(db)).toEqual([]);
    // an unrelated credit of the same amount (a salary, money in from another bank) does not hide a payment
    await row(db, bank.id, "WITHDRAWAL", "2025-02-10", "50000", "UPI/P2M/503011112222/SAMPLE MONEY/BANK");
    await row(db, bank.id, "DEPOSIT", "2025-02-11", "50000", "NEFT CR-EMPLOYER-SALARY");
    expect((await unplacedTransfers(db)).map((u) => u.leg.tradeDate)).toEqual(["2025-02-10"]);
    close();
  });

  it("an account declined for it leaves the others offered; one whose statement covers the day is not offered", async () => {
    const { db, close } = await testDb();
    const { bank, fd, bonds } = await platform(db);
    const leg = await row(db, bank.id, "WITHDRAWAL", "2025-02-19", "35000", "UPI-SAMPLE MONEY-SAMPLEPAY");
    await perform(db, "transfer.mirror", { legId: leg.id, toAccountId: fd.id });
    const [link] = await (await import("@/core/transfers")).listTransferLinks(db);
    await perform(db, "transfer.unlink", { linkId: link!.link.id });
    expect((await unplacedTransfers(db)).map((u) => u.candidates.map((c) => c.id))).toEqual([[bonds.id]]);
    // the bond account's statement covers the day: it would show the money, so it is not offered either
    await commitImport(db, { source: "generic", accountId: bonds.id, currency: "INR", filename: "bonds.xlsx", sha256: "s".repeat(64), storedPath: null, params: { period: { from: "2025-01-01", to: "2025-03-31" } }, fresh: [], checkpoint: { date: "2025-03-31", balance: D(0) } });
    expect(await unplacedTransfers(db)).toEqual([]);
    close();
  });
});

describe("a cash mismatch whose own statements cover the days", () => {
  it("points at the statement of the bank that funded it, which ends earlier", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    // the bank's statement: to 24 Oct
    const fresh = [{ row: { tradeDate: "2026-10-20", type: "WITHDRAWAL" as const, amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "UPI-ZERODHA BROKING", rowIndex: 0, raw: {} }, hash: "b1" }];
    await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b".repeat(64), storedPath: null, params: { period: { from: "2026-10-01", to: "2026-10-24" } }, fresh, checkpoint: { date: "2026-10-24", balance: D(-1000) } });
    // the broker's statement: to 10 Nov, printing 0 there; its money came from the bank (an other side created for it)
    const leg = (await repo.allTransactions(db)).find((t) => t.accountId === bank.id)!;
    await commitImport(db, { source: "zerodha_ledger", accountId: broker.id, currency: "INR", filename: "ledger.xlsx", sha256: "l".repeat(64), storedPath: null, params: { period: { from: "2026-04-01", to: "2026-11-10" } }, fresh: [], checkpoint: { date: "2026-11-10", balance: D(0) } });
    await row(db, broker.id, "DEPOSIT", "2026-10-20", "1000", "Other side", { raw: { mirrorOf: leg.id } });
    await row(db, broker.id, "BUY", "2026-11-02", "500", "a fund paid from the bank after its statement ends");
    const items = await openItems(db, "2026-11-10");
    const cash = items.find((i) => i.id === `mismatch:${broker.id}:cash:cash`)!;
    // the funds statement covers the days: not asked for again; the tradebook (a trade it lacks) and the bank, from where its statements end
    expect(cash.settlers.map((s) => [s.guideId, s.from ?? null, s.to])).toEqual([
      ["zerodha-tradebook-equity", null, "2026-11-10"],
      ["bank-statement-hdfc", "2026-10-25", "2026-11-10"],
    ]);
    close();
  });
});
