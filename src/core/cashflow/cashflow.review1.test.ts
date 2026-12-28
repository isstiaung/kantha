// Review 1 of Cash flow, adversarial pass: what each finding should show. Synthetic rows only.
import { describe, expect, it } from "vitest";
import type { Transaction } from "@/core/db/schema";
import { netWorthSeries } from "@/core/engine/networth";
import { mkAccount } from "@/core/engine/testutil";
import { D, type Dec } from "@/core/model/decimal";
import { cashFlow, cashFlowTotals, gainsOf, type PayerMarks } from "./index";

let seq = 0;
function txn(accountId: string, type: Transaction["type"], tradeDate: string, amount: string, o: Partial<Transaction> = {}): Transaction {
  return {
    id: `r${String(++seq).padStart(4, "0")}`, accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR",
    fxRateToInr: null, narration: null, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: null, createdAt: "2025-01-01T00:00:00Z", ...o,
  };
}
const base = [
  mkAccount({ id: "bank", type: "bank", institution: "Bank One" }),
  mkAccount({ id: "usd", type: "bank", institution: "Bank Two", currency: "USD" }),
  mkAccount({ id: "card", type: "credit_card", institution: "Card" }),
  mkAccount({ id: "epf", type: "epf", institution: "EPFO" }),
];
const internal = { flowClass: "internal" as const };
const link = (out: Transaction, into: Transaction) => ({ outTxnId: out.id, inTxnId: into.id });
const run = (transactions: Transaction[], links: { outTxnId: string; inTxnId: string }[] = [], marks: PayerMarks = {}, accounts = base, rate: (c: string) => Dec | null = () => null) => {
  const cf = cashFlow({ accounts, transactions, links, marks, rate });
  return { cf, t: cashFlowTotals(cf.entries, "2000-01-01", "2099-12-31") };
};
const MONTHS3 = ["2025-04-30", "2025-05-31", "2025-06-30"];
const pays = (narration: (i: number) => string, amount = "100000") => MONTHS3.map((d, i) => txn("bank", "DEPOSIT", d, amount, { narration: narration(i) }));

describe("Cash flow review 1: figures", () => {
  it("a payment to a card kept only by the app's counterpart is spending, and is not shown as a gain as well", () => {
    const salary = txn("bank", "DEPOSIT", "2025-04-30", "1000", { narration: "SALARY APR 2025" });
    const pay = txn("bank", "WITHDRAWAL", "2025-05-02", "700", internal);
    const mirror = txn("card", "CARD_PAYMENT", "2025-05-02", "700", { ...internal, raw: { mirrorOf: pay.id } });
    const rows = [salary, pay, mirror];
    const { t } = run(rows, [link(pay, mirror)]);
    expect([t.income.toFixed(), t.spending.toFixed(), t.saved.toFixed()]).toEqual(["1000", "700", "300"]);
    // the net worth the page shows beside it: the engine keeps the counterpart as the card's balance
    const [nw] = netWorthSeries({ transactions: rows, instruments: [], accounts: base, prices: [], fxRates: [], valuations: [] }, ["2025-12-31"]);
    // nothing is invested and no price moved: change in net worth = saved + not counted, with no gain left over
    expect(gainsOf(t, D(0), nw!.totalInr).toFixed()).toBe("0");
  });

  it("an old EPF account's balance moved in is not this year's pay", () => {
    const rows = [
      txn("epf", "DEPOSIT", "2025-04-30", "5000", { narration: "Cont. For 032025" }),
      txn("epf", "DEPOSIT", "2025-05-15", "400000", { narration: "TRANSFER IN - OLD ACCOUNT" }),
      txn("epf", "DEPOSIT", "2025-05-31", "5000", { narration: "Cont. For 042025" }),
    ];
    const { t } = run(rows);
    expect(t.pay.toFixed()).toBe("10000");
  });

  it("money moved between own banks in two currencies is not spent when the other currency has no rate that day", () => {
    const out = txn("bank", "WITHDRAWAL", "2025-05-02", "830000", internal);
    const into = txn("usd", "DEPOSIT", "2025-05-02", "10000", { ...internal, currency: "USD" });
    const { t, cf } = run([out, into], [link(out, into)]);
    expect(cf.unconverted).toEqual([into.id]);
    expect(t.spending.toFixed()).toBe("0");
  });

  it("money sent to an own account not in the app and back is not spent once that account is marked as the owner's", () => {
    const rows = [
      txn("bank", "WITHDRAWAL", "2025-04-10", "100000", { narration: "NEFT DR-ABCD0000001-A PERSON-NETBANK, MUM-N000000000001-OWN" }),
      txn("bank", "DEPOSIT", "2025-04-20", "100000", { narration: "NEFT CR-ABCD0000001-A PERSON-A PERSON-N000000000002" }),
    ];
    // unmarked, the two cancel
    expect(run(rows).t.saved.toFixed()).toBe("0");
    // marked "My own account", the credit is not counted and the debit is still spending
    expect(run(rows, [], { APERSON: "own" }).t.saved.toFixed()).toBe("0");
  });
});

describe("Cash flow review 1: who pays", () => {
  it("a payer is one payer however the bank numbers each transfer", () => {
    // a reference in front of the name, no known layout
    const glued = run(pays((i) => `NEFT ABCDN2500000000${i} NORTHPEAK PRIVATE LIMITED`));
    expect(glued.cf.payers.map((p) => p.key)).toEqual(["NORTHPEAK"]);
    expect(glued.t.pay.toFixed()).toBe("300000");
    // the reference in the place where another bank prints the name
    const first = run(pays((i) => `NEFT-ABCDN5202500000${i}-NORTHPEAK PRIVATE LIMITED-0000-ABCD0000001`));
    expect(first.cf.payers.map((p) => p.key)).toEqual(["NORTHPEAK"]);
    expect(first.t.pay.toFixed()).toBe("300000");
  });

  it("a credit the app reads no payer from can still be made income by the owner", () => {
    const { cf, t } = run(pays((i) => `BY TRANSFER-NEFT*ABCD0000001*N00000000000${i}*NORTHPEAK INDIA P--`));
    // Who pays you lists nothing to mark and no other control sets it: three months of pay stay "other money in"
    expect([cf.payers.length, t.pay.toFixed()]).not.toEqual([0, "0"]);
  });

  it("an employer whose name is also an own account's institution (its ESOP plan) is still pay", () => {
    const accounts = [...base, mkAccount({ id: "esop", type: "esop_plan", institution: "Northpeak" })];
    const rows = pays(() => "NEFT CR-ABCD0000001-NORTHPEAK TECHNOLOGIES PRIVATE LIMITED-A PERSON-N000000000001");
    expect(run(rows, [], {}, accounts).t.pay.toFixed()).toBe("300000");
  });

  it("a transfer from the owner's own name is not pay by itself, three months running or not", () => {
    // the bank prints payer and beneficiary: the same name twice is the owner moving their own money
    const rows = pays(() => "NEFT CR-ABCD0000001-A PERSON-A PERSON-N000000000001", "50000");
    expect(run(rows).t.pay.toFixed()).toBe("0");
  });
});
