// Review: a premature closure that recovers interest already paid out from the principal.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildPositionBook } from "@/core/engine/positions";
import { adoptDeposit, scanDepositsDetailed } from "./scan";

describe("a payout FD closed early, the bank recovering interest it had already paid", () => {
  it("is closed, not left open with the recovered amount as a phantom deposit", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const mk = (tradeDate: string, type: "WITHDRAWAL" | "DEPOSIT", amount: string, narration: string) =>
      repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    await mk("2020-03-14", "WITHDRAWAL", "800000", "FD BOOKED THROUGH NET-50300000000061");
    // quarterly payouts at 6.5% for two years
    for (const d of ["2020-06-14", "2020-09-14", "2020-12-14", "2021-03-14", "2021-06-14", "2021-09-14", "2021-12-14", "2022-03-14"]) await mk(d, "DEPOSIT", "13000", "FD INT PAID-50300000000061");
    // closed early in month 25: the 1% penalty on two years' payouts (16,000) is taken out of the principal
    await mk("2022-04-20", "DEPOSIT", "784000", "IB FD PREMAT PRINCIPAL-50300000000061");
    const txns = (await repo.listTransactions(db, { accountId: a.id }, { limit: 100, offset: 0 })).rows;
    const [c] = scanDepositsDetailed(txns).candidates;
    expect(c!.closedDate).toBe("2022-04-20");
    await adoptDeposit(db, c!, {});
    const pos = buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.accountId === a.id && p.instrumentId !== null);
    expect(pos?.quantity.toFixed() ?? "0").toBe("0");
    close();
  });
});

describe("a part withdrawal the clawback rule took for a closure, then the rest arrives", () => {
  it("the later 'last part' credit still reaches the deposit: nothing realised twice, the rest not left as a stray credit", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const mk = (tradeDate: string, type: "WITHDRAWAL" | "DEPOSIT", amount: string, narration: string) =>
      repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    await mk("2020-03-14", "WITHDRAWAL", "450000", "FD BOOKED THROUGH NET-50300000000062");
    for (const d of ["2020-06-14", "2020-09-14", "2020-12-14", "2021-03-14"]) await mk(d, "DEPOSIT", "9000", "FD INT PAID-50300000000062");
    // a genuine part withdrawal of 4,40,000 under HDFC's premature-principal narration: 10,000 stays on deposit
    await mk("2021-04-04", "DEPOSIT", "440000", "IB FD PREMAT PRINCIPAL-50300000000062");
    let txns = (await repo.listTransactions(db, { accountId: a.id }, { limit: 100, offset: 0 })).rows;
    const [c] = scanDepositsDetailed(txns).candidates;
    await adoptDeposit(db, c!, {}); // the user adds it from the Deposits panel the same evening
    // the next statement brings the rest
    await mk("2021-09-14", "DEPOSIT", "10350", "50300000000062-LAST PART OF DEPOSIT");
    txns = (await repo.listTransactions(db, { accountId: a.id }, { limit: 100, offset: 0 })).rows;
    const scan = scanDepositsDetailed(txns, await repo.listInstruments(db));
    const last = txns.find((t) => t.narration?.includes("LAST PART"))!;
    const offered = scan.orphans.some((o) => o.principalCredits.some((t) => t.id === last.id)) || scan.candidates.some((x) => x.principalCredits.some((t) => t.id === last.id) && !x.adopted);
    expect(offered).toBe(true);
    close();
  });
});
