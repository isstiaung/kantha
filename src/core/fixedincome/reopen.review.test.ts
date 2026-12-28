// Review: reopening a deposit closed short, across several imports.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildPositionBook } from "@/core/engine/positions";
import { adoptDeposit, linkLateBookingsDetailed, scanDepositsDetailed } from "./scan";

async function setup() {
  const { db, close } = await testDb();
  const a = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const mk = (tradeDate: string, type: "WITHDRAWAL" | "DEPOSIT", amount: string, narration: string) =>
    repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
  const rows = async () => (await repo.listTransactions(db, { accountId: a.id }, { limit: 1000, offset: 0 })).rows;
  const held = async (asOf: string) => buildPositionBook(await repo.allTransactions(db), asOf).positions().find((p) => p.accountId === a.id && p.instrumentId !== null)?.quantity.toFixed() ?? "0";
  const cash = async () => buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.accountId === a.id && p.instrumentId === null)?.quantity.toFixed() ?? "0";
  return { db, close, a, mk, rows, held, cash };
}

describe("a deposit reopened twice: three parts in three imports", () => {
  it("each later part reopens it again, and the units held between parts are what is still on deposit", async () => {
    const { db, close, mk, rows, held, cash } = await setup();
    await mk("2016-05-23", "WITHDRAWAL", "600000", "FD BOOKED THROUGH NET-50300000000063");
    for (const d of ["2016-08-23", "2016-11-23", "2017-02-23", "2017-05-23"]) await mk(d, "DEPOSIT", "9000", "FD INT PAID-50300000000063");
    await mk("2017-06-06", "DEPOSIT", "590000", "IB FD PREMAT PRINCIPAL-50300000000063");
    const [c] = scanDepositsDetailed(await rows()).candidates;
    await adoptDeposit(db, c!, {});
    const cashBefore = await cash();
    // second import: a second part of 6,000
    await mk("2017-08-06", "DEPOSIT", "6000", "IB FD PREMAT PRINCIPAL-50300000000063");
    await linkLateBookingsDetailed(db);
    // third import: the last part
    await mk("2017-11-23", "DEPOSIT", "4100", "50300000000063-LAST PART OF DEPOSIT");
    await linkLateBookingsDetailed(db);
    expect(await held("2017-07-06")).toBe("10000"); // after the first part: 10,000 still on deposit
    expect(await held("2017-09-06")).toBe("4000"); // after the second
    expect(await held("2017-12-06")).toBe("0");
    // cash is the bank's: the two later credits arrived and nothing else moved
    expect(D(await cash()).minus(D(cashBefore)).toFixed()).toBe("10100");
    close();
  });
});

describe("a credit after the closure that is interest only", () => {
  it("does not reopen the deposit (only a principal credit can be its rest)", async () => {
    const { db, close, mk, rows, held } = await setup();
    await mk("2016-05-23", "WITHDRAWAL", "600000", "FD BOOKED THROUGH NET-50300000000064");
    for (const d of ["2016-08-23", "2016-11-23", "2017-02-23", "2017-05-23"]) await mk(d, "DEPOSIT", "9000", "FD INT PAID-50300000000064");
    await mk("2017-06-06", "DEPOSIT", "590000", "IB FD PREMAT PRINCIPAL-50300000000064");
    const [c] = scanDepositsDetailed(await rows()).candidates;
    await adoptDeposit(db, c!, {});
    await mk("2017-06-11", "DEPOSIT", "1200", "IB FD PREMAT INT PAID-50300000000064");
    await linkLateBookingsDetailed(db);
    expect(await held("2017-07-06")).toBe("0");
    close();
  });
});

describe("a payout deposit paid between a part and the closure (closureOf)", () => {
  it("the payouts on what stayed are that deposit's interest, and it reopens and closes on the rest", async () => {
    const { db, close, mk, rows, held } = await setup();
    await mk("2016-05-23", "WITHDRAWAL", "600000", "FD BOOKED THROUGH NET-50300000000065");
    for (const d of ["2016-08-23", "2016-11-23", "2017-02-23", "2017-05-23"]) await mk(d, "DEPOSIT", "9000", "FD INT PAID-50300000000065");
    await mk("2017-06-06", "DEPOSIT", "590000", "IB FD PREMAT PRINCIPAL-50300000000065");
    const [c] = scanDepositsDetailed(await rows()).candidates;
    await adoptDeposit(db, c!, {});
    // the 10,000 left keeps paying 150 a quarter, then comes back
    await mk("2017-08-23", "DEPOSIT", "150", "FD INT PAID-50300000000065");
    await mk("2017-11-23", "DEPOSIT", "150", "FD INT PAID-50300000000065");
    await mk("2017-11-23", "DEPOSIT", "10000", "50300000000065-LAST PART OF DEPOSIT");
    await linkLateBookingsDetailed(db);
    const all = await repo.allTransactions(db);
    const payouts = all.filter((t) => t.narration?.startsWith("FD INT PAID") && t.tradeDate > "2017-06-06");
    expect(payouts.every((t) => t.instrumentId !== null && t.type === "INTEREST")).toBe(true);
    expect(await held("2017-09-06")).toBe("10000");
    expect(await held("2017-12-06")).toBe("0");
    close();
  });
});
