// A deposit booked closed by a credit short of its principal (the clawback rule) gets the rest when it arrives
// later under its number: the earlier credit becomes a part withdrawn. Synthetic deposit numbers and amounts.
import { afterEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Transaction } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildPositionBook } from "@/core/engine/positions";
import { adoptDeposit, healDeposits, linkLateBookingsDetailed, scanDepositsDetailed } from "./scan";
import { termsOf } from "./terms";

type NewRow = Omit<Transaction, "id" | "createdAt">;
let seq = 0;
function row(accountId: string, tradeDate: string, type: Transaction["type"], amount: string, narration: string): NewRow {
  seq++;
  return { accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", fxRateToInr: null, narration, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: `ro${seq}`, raw: null };
}

let closeDb: (() => void) | null = null;
afterEach(() => {
  closeDb?.();
  closeDb = null;
});

async function bank(rows: (a: string) => NewRow[]) {
  const { db, close } = await testDb();
  closeDb = close;
  const account = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
  for (const r of rows(account.id)) await repo.createTransaction(db, r);
  const all = async () => (await repo.listTransactions(db, { accountId: account.id }, { limit: 10_000, offset: 0 })).rows;
  const cash = async () => buildPositionBook(await all()).positions().find((p) => p.instrumentId === null)?.quantity.toFixed() ?? "0";
  const holding = async (date?: string) => buildPositionBook(await all(), date).positions().find((p) => p.instrumentId !== null)!;
  return { db, account, all, cash, holding };
}

const price = async (db: Awaited<ReturnType<typeof testDb>>["db"], id: string, date: string) => (await repo.pricesFor(db, id)).find((p) => p.date === date)!.price;

describe("the rest of a deposit booked closed short arrives later", () => {
  it("a payout FD: the earlier credit becomes a part, the rest closes it, cash is unchanged and nothing is realised twice", async () => {
    const ref = "50300099991001";
    const { db, account, all, cash, holding } = await bank((a) => [
      row(a, "2018-06-17", "WITHDRAWAL", "400000", `FD BOOKED THROUGH NET-${ref}`),
      ...["2018-09-17", "2018-12-17", "2019-03-17", "2019-06-17"].map((d) => row(a, d, "INTEREST", "7000", `FD INT PAID-${ref}`)),
      row(a, "2019-07-08", "DEPOSIT", "390000", `IB FD PREMAT PRINCIPAL-${ref}`),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    expect(c!.closedDate).toBe("2019-07-08"); // the clawback rule reads it as closed
    const { instrument } = await adoptDeposit(db, c!, { issuer: "HDFC Bank" });
    await repo.createTransaction(db, row(account.id, "2019-12-17", "DEPOSIT", "10350", `${ref}-LAST PART OF DEPOSIT`));
    const before = await cash();
    const r = await linkLateBookingsDetailed(db);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("part withdrawn");
    expect(await cash()).toBe(before);
    const t = termsOf((await repo.getInstrument(db, instrument.id))!)!;
    expect(t).toMatchObject({ unit: "rupee", maturityDate: "2019-12-17" });
    // 10,000 units stayed on deposit until the rest came back
    expect((await holding("2019-12-16")).quantity.toFixed()).toBe("10000");
    const end = await holding();
    expect(end.quantity.toFixed()).toBe("0");
    // the part came back at par (no gain), the rest with 350 over its 10,000: realised once
    expect(end.realizedNative.toFixed()).toBe("350");
    // the closing day is what the bank paid for the units left
    expect((await price(db, instrument.id, "2019-12-17")).times(10000).toFixed(2)).toBe("10350.00");
    // done once: nothing more to link
    expect((await linkLateBookingsDetailed(db)).lines).toEqual([]);
  });

  it("a cumulative FD: re-read by healDeposits, its rate settled on the units that stayed to the end", async () => {
    const ref = "50300099991002";
    const { db, account, all, cash, holding } = await bank((a) => [
      row(a, "2019-06-17", "WITHDRAWAL", "100000", `FD THROUGH NET-${ref}:A N OTHER`),
      // 500 short of the principal, within 1% of it and 3% a year held: read as a closure with a clawback
      row(a, "2019-12-17", "DEPOSIT", "99500", `IB FD PREMAT PRINCIPAL-${ref}`),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    expect(c!.closedDate).toBe("2019-12-17");
    const { instrument } = await adoptDeposit(db, c!, { issuer: "HDFC Bank" });
    await repo.createTransaction(db, row(account.id, "2020-03-17", "DEPOSIT", "520", `${ref}-LAST PART OF DEPOSIT`));
    // offered on the Deposits page meanwhile
    const scan = scanDepositsDetailed(await all(), await repo.listInstruments(db));
    expect(scan.orphans.map((o) => o.closes?.reopens)).toEqual(["2019-12-17"]);
    const before = await cash();
    const report = await healDeposits(db, "2026-10-29");
    expect(report.linkedLines).toHaveLength(1);
    expect(await cash()).toBe(before);
    expect((await holding("2020-03-16")).quantity.toFixed()).toBe("500");
    expect((await price(db, instrument.id, "2020-03-17")).times(500).toFixed(2)).toBe("520.00");
    expect(termsOf((await repo.getInstrument(db, instrument.id))!)!.maturityDate).toBe("2020-03-17");
  });

  it("a deposit paid its principal in full is not reopened by a later credit under its number", async () => {
    const ref = "50300099991003";
    const { db, account, all } = await bank((a) => [
      row(a, "2019-06-17", "WITHDRAWAL", "100000", `FD THROUGH NET-${ref}:A N OTHER`),
      row(a, "2020-06-17", "DEPOSIT", "107000", `PRIN AND INT AUTO_REDEEM ${ref}`),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    await adoptDeposit(db, c!, { issuer: "HDFC Bank" });
    await repo.createTransaction(db, row(account.id, "2020-08-08", "DEPOSIT", "500", `${ref}-LAST PART OF DEPOSIT`));
    expect(scanDepositsDetailed(await all(), await repo.listInstruments(db)).orphans.filter((o) => o.closes?.reopens)).toEqual([]);
    expect((await linkLateBookingsDetailed(db)).lines).toEqual([]);
  });
});
