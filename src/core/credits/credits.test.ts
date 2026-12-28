import { describe, expect, it } from "vitest";
import type { Account, Transaction } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { CREDIT_BUCKETS, creditPeriodDates, creditsByAccount, type AccountCredits } from "./index";

const ts = "2025-01-01T00:00:00Z";
function account(id: string, type: Account["type"], currency = "INR"): Account {
  return { id, name: id, institution: "Test", type, currency, country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null, createdAt: ts, updatedAt: ts };
}
let seq = 0;
function txn(accountId: string, type: Transaction["type"], tradeDate: string, amount: string, o: Partial<Transaction> = {}): Transaction {
  return {
    id: o.id ?? `t${String(++seq).padStart(3, "0")}`,
    accountId,
    instrumentId: null,
    type,
    tradeDate,
    tradeAt: null,
    quantity: null,
    price: null,
    amount: D(amount),
    fees: D(0),
    taxes: D(0),
    currency: "INR",
    fxRateToInr: null,
    narration: null,
    notes: null,
    groupId: null,
    flowClass: null,
    importBatchId: null,
    sourceRowHash: null,
    raw: null,
    createdAt: ts,
    ...o,
  };
}

const bankA = account("bankA", "bank");
const bankB = account("bankB", "bank");
const broker = account("broker", "broker");
const fdp = account("fdp", "fd_platform");
const card = account("card", "credit_card");
const house = account("house", "property");
const accounts = [bankA, bankB, broker, fdp, card, house];
const FY = { from: "2025-04-01", to: "2026-03-31" };
// linked legs carry the internal mark, as confirmTransfer leaves them
const internal = { flowClass: "internal" as const };

function fixture() {
  seq = 0;
  const brokerOut = txn("broker", "WITHDRAWAL", "2025-06-01", "3000", internal);
  const fromBroker = txn("bankA", "DEPOSIT", "2025-06-02", "3000", internal);
  const bankBOut = txn("bankB", "WITHDRAWAL", "2025-07-01", "2000", internal);
  const fromBankB = txn("bankA", "DEPOSIT", "2025-07-01", "2000", internal);
  const fdOut = txn("fdp", "WITHDRAWAL", "2025-08-01", "400", internal);
  const mirror = txn("bankA", "DEPOSIT", "2025-08-01", "400", { ...internal, raw: { mirrorOf: fdOut.id } });
  const bankAOut = txn("bankA", "WITHDRAWAL", "2025-09-01", "6000", internal);
  const intoB = txn("bankB", "DEPOSIT", "2025-09-01", "6000", internal);
  const houseOut = txn("house", "WITHDRAWAL", "2026-01-10", "25000", internal);
  const fromHouse = txn("bankA", "DEPOSIT", "2026-01-10", "25000", internal);
  const failedPayment = txn("bankA", "WITHDRAWAL", "2025-12-10", "1500", { ...internal, narration: "UPI 123456789012" });
  const cameBack = txn("bankA", "DEPOSIT", "2025-12-12", "1500", { ...internal, narration: "REV UPI 123456789012" });
  const knownTransfer = txn("bankA", "DEPOSIT", "2025-12-20", "800", internal);
  const markedDebit = txn("bankA", "WITHDRAWAL", "2025-12-01", "900", internal);
  const fourDaysLater = txn("bankA", "DEPOSIT", "2025-12-05", "900", internal);
  const transactions = [
    txn("bankA", "INTEREST", "2025-06-30", "120", { narration: "Credit interest" }), // savings interest
    txn("bankA", "INTEREST", "2025-07-15", "1000", { taxes: D(100) }), // deposit interest less TDS: 900 arrived
    txn("bankA", "COUPON", "2025-08-15", "500"),
    txn("bankA", "DIVIDEND", "2025-09-15", "250", { taxes: D(25) }), // 225 arrived
    txn("bankA", "MATURITY", "2025-10-01", "10000", { instrumentId: null }),
    txn("bankA", "SELL", "2025-10-02", "5000", { fees: D(20), taxes: D(5) }), // 4975 arrived
    brokerOut,
    fromBroker,
    bankBOut,
    fromBankB,
    fdOut,
    mirror,
    houseOut,
    fromHouse,
    failedPayment,
    cameBack,
    knownTransfer,
    markedDebit,
    fourDaysLater,
    txn("bankA", "DEPOSIT", "2025-11-01", "50000", { narration: "SALARY" }),
    txn("bankA", "FEE", "2025-11-02", "-40"), // a charge refunded
    txn("bankA", "TAX", "2025-11-03", "-300"), // a tax refund
    txn("bankA", "WITHDRAWAL", "2025-11-04", "-75"), // printed as a negative withdrawal: the ledger carries no reversal mark on it
    txn("bankA", "WITHDRAWAL", "2025-11-05", "1000"), // money out: not counted
    txn("bankA", "INTEREST", "2025-11-06", "-10"), // interest taken back: netted in Interest
    txn("bankA", "DIVIDEND", "2025-11-08", "-25"), // a dividend taken back: netted in Dividends
    txn("bankA", "DEPOSIT", "2025-11-07", "10", { instrumentId: "inst", quantity: D(1) }), // in kind: no cash
    txn("bankA", "OPENING_BALANCE", "2025-04-01", "10000"),
    txn("bankA", "DEPOSIT", "2025-12-01", "700", { raw: { impliedBalance: "1234" } }),
    txn("bankA", "OPENING_BALANCE", "2025-12-02", "-50", { raw: { adjustment: "statement_gap", impliedBalance: "1" } }), // takes cash away: not listed
    txn("bankA", "DEPOSIT", "2025-03-31", "999"), // the day before the period
    txn("bankA", "DEPOSIT", "2026-04-01", "999"), // the day after it
    bankAOut,
    intoB,
    txn("bankB", "INTEREST", "2025-12-31", "30"),
    txn("card", "CARD_PAYMENT", "2025-12-31", "5000"), // a card is not a bank account
    txn("bankA", "DEPOSIT", "2025-12-15", "100", { currency: "USD" }),
  ];
  const links = [
    { outTxnId: brokerOut.id, inTxnId: fromBroker.id },
    { outTxnId: bankBOut.id, inTxnId: fromBankB.id },
    { outTxnId: fdOut.id, inTxnId: mirror.id },
    { outTxnId: bankAOut.id, inTxnId: intoB.id },
    { outTxnId: houseOut.id, inTxnId: fromHouse.id },
  ];
  return {
    transactions,
    links,
    ids: { fromBroker: fromBroker.id, fromBankB: fromBankB.id, mirror: mirror.id, intoB: intoB.id, fromHouse: fromHouse.id, cameBack: cameBack.id, knownTransfer: knownTransfer.id, fourDaysLater: fourDaysLater.id },
  };
}

const pick = (r: AccountCredits[], accountId: string, currency = "INR") => r.find((e) => e.accountId === accountId && e.currency === currency)!;
const str = (e: AccountCredits) => ({
  ...Object.fromEntries(CREDIT_BUCKETS.map((b) => [b, e.buckets[b].total.toFixed(2)])),
  total: e.total.toFixed(2),
  balances: `${e.notCounted.balances.txnIds.length}:${e.notCounted.balances.total.toFixed(2)}`,
  reversals: `${e.notCounted.reversals.txnIds.length}:${e.notCounted.reversals.total.toFixed(2)}`,
});

describe("creditsByAccount: money in per bank account by kind", () => {
  it("counts each kind at the cash it added (figures worked out by hand)", () => {
    const { transactions, links, ids } = fixture();
    const a = pick(creditsByAccount({ accounts, transactions, links, ...FY }), "bankA");
    expect(str(a)).toEqual({
      interest: "1510.00", // 120 + (1000 − 100) + 500 − 10 taken back
      dividends: "200.00", // (250 − 25) − 25 taken back
      investments: "43375.00", // 10000 maturity + (5000 − 20 − 5) sale + 3000 from the broker + 400 from the deposit platform (a created counterpart) + 25000 from the property
      ownAccounts: "3700.00", // 2000 from bank B + 800 and 900 marked as transfers with no link
      other: "50415.00", // 50000 salary + 40 fee refund + 300 tax refund + 75 negative withdrawal
      total: "99200.00",
      balances: "2:10700.00", // the opening balance 10000 and the plug 700
      reversals: "1:1500.00", // the failed payment that came back
    });
    expect(a.buckets.investments.txnIds).toEqual(expect.arrayContaining([ids.fromBroker, ids.mirror, ids.fromHouse]));
    expect(a.buckets.ownAccounts.txnIds).toEqual([ids.fromBankB, ids.fourDaysLater, ids.knownTransfer]);
    expect(a.notCounted.reversals.txnIds).toEqual([ids.cameBack]);
  });

  it("interest: savings interest and deposit interest alike, coupons too, net of interest taken back", () => {
    const { transactions, links } = fixture();
    const a = pick(creditsByAccount({ accounts, transactions, links, ...FY }), "bankA");
    expect(a.buckets.interest.txnIds).toHaveLength(4);
    expect(a.buckets.interest.total.toFixed()).toBe("1510");
  });

  it("dividends: what the bank received after tax withheld, net of a dividend taken back", () => {
    const { transactions, links } = fixture();
    const a = pick(creditsByAccount({ accounts, transactions, links, ...FY }), "bankA");
    expect(a.buckets.dividends.total.toFixed()).toBe("200");
    expect(a.buckets.dividends.txnIds).toHaveLength(2);
  });

  it("a deposit taken back only: the column can go below zero", () => {
    const t = [txn("bankA", "INTEREST", "2025-05-01", "-12")];
    const a = pick(creditsByAccount({ accounts, transactions: t, links: [], ...FY }), "bankA");
    expect(a.buckets.interest.total.toFixed()).toBe("-12");
    expect(a.total.toFixed()).toBe("-12");
  });

  it("deposits: linked to a portfolio or property account, from your investments; to a bank, from your own accounts; marked internal with no link, from your own accounts; unmarked and unlinked, other money in", () => {
    const { transactions, ids } = fixture();
    const noLinks = pick(creditsByAccount({ accounts, transactions, links: [], ...FY }), "bankA");
    // with no links, every deposit marked internal counts as a transfer from an own account
    expect(noLinks.buckets.investments.total.toFixed()).toBe("14975"); // only the maturity and the sale
    expect(noLinks.buckets.ownAccounts.total.toFixed()).toBe("32100"); // 3000 + 2000 + 400 + 25000 + 800 + 900
    expect(noLinks.buckets.other.total.toFixed()).toBe("50415");
    expect(noLinks.buckets.ownAccounts.txnIds).toContain(ids.fromHouse);
    expect(noLinks.total.toFixed()).toBe("99200"); // the same money, in other buckets
    const unmarked = transactions.map((t) => ({ ...t, flowClass: null }));
    const plain = pick(creditsByAccount({ accounts, transactions: unmarked, links: [], ...FY }), "bankA");
    expect(plain.buckets.ownAccounts.total.toFixed()).toBe("0");
    expect(plain.notCounted.reversals.txnIds).toEqual([]); // no mark, no reversal
    expect(plain.buckets.other.total.toFixed()).toBe("84015"); // 50415 + 32100 + 1500
  });

  it("a payment that came back: only rows marked so count, within three days, the debit in the same account and of the same amount", () => {
    const base = (o: Partial<Transaction>[]) => o.map((x, i) => txn(x.accountId ?? "bankA", x.type!, x.tradeDate!, x.amount!.toFixed(), { ...internal, id: `r${i}`, ...x }));
    const run = (rows: Transaction[]) => pick(creditsByAccount({ accounts, transactions: rows, links: [], ...FY }), "bankA");
    // the debit before the period still marks the credit in it
    expect(str(run(base([{ type: "WITHDRAWAL", tradeDate: "2025-03-30", amount: D(50) }, { type: "DEPOSIT", tradeDate: "2025-04-01", amount: D(50) }]))).reversals).toBe("1:50.00");
    // a debit of another amount, in another account, or linked, is no reversal: the credit is a marked transfer
    expect(run(base([{ type: "WITHDRAWAL", tradeDate: "2025-05-01", amount: D(51) }, { type: "DEPOSIT", tradeDate: "2025-05-01", amount: D(50) }])).buckets.ownAccounts.total.toFixed()).toBe("50");
    expect(run(base([{ type: "WITHDRAWAL", accountId: "bankB", tradeDate: "2025-05-01", amount: D(50) }, { type: "DEPOSIT", tradeDate: "2025-05-01", amount: D(50) }])).buckets.ownAccounts.total.toFixed()).toBe("50");
    const linkedDebit = base([{ type: "WITHDRAWAL", tradeDate: "2025-05-01", amount: D(50) }, { type: "DEPOSIT", tradeDate: "2025-05-01", amount: D(50) }, { type: "DEPOSIT", accountId: "bankB", tradeDate: "2025-05-01", amount: D(50) }]);
    const r = pick(creditsByAccount({ accounts, transactions: linkedDebit, links: [{ outTxnId: "r0", inTxnId: "r2" }], ...FY }), "bankA");
    expect(r.notCounted.reversals.txnIds).toEqual([]);
    // a credit not marked internal is never a reversal
    expect(run(base([{ type: "WITHDRAWAL", tradeDate: "2025-05-01", amount: D(50) }, { type: "DEPOSIT", tradeDate: "2025-05-02", amount: D(50), flowClass: null }])).buckets.other.total.toFixed()).toBe("50");
  });

  it("splits between two bank accounts: a move from A to B is money in for B only", () => {
    const { transactions, links, ids } = fixture();
    const r = creditsByAccount({ accounts, transactions, links, ...FY });
    const b = pick(r, "bankB");
    expect(str(b)).toEqual({ interest: "30.00", dividends: "0.00", investments: "0.00", ownAccounts: "6000.00", other: "0.00", total: "6030.00", balances: "0:0.00", reversals: "0:0.00" });
    expect(b.buckets.ownAccounts.txnIds).toEqual([ids.intoB]);
    expect(pick(r, "bankA").txnIds).not.toContain(ids.intoB);
  });

  it("only bank accounts, one entry per currency, the account's own first", () => {
    const { transactions, links } = fixture();
    const r = creditsByAccount({ accounts, transactions, links, ...FY });
    expect(r.map((e) => `${e.accountId}|${e.currency}`)).toEqual(["bankA|INR", "bankA|USD", "bankB|INR"]);
    expect(pick(r, "bankA", "USD").buckets.other.total.toFixed()).toBe("100");
  });

  it("buckets sum to the total, and every counted row is in exactly one bucket and never also not counted", () => {
    const { transactions, links } = fixture();
    for (const e of creditsByAccount({ accounts, transactions, links, ...FY })) {
      const sum = CREDIT_BUCKETS.reduce((s, b) => s.plus(e.buckets[b].total), D(0));
      expect(sum.toFixed()).toBe(e.total.toFixed());
      const ids = CREDIT_BUCKETS.flatMap((b) => e.buckets[b].txnIds);
      expect(new Set(ids).size).toBe(ids.length);
      expect([...ids].sort()).toEqual([...e.txnIds].sort());
      for (const id of [...e.notCounted.balances.txnIds, ...e.notCounted.reversals.txnIds]) expect(ids).not.toContain(id);
    }
  });

  it("does not depend on the order of the rows or the links", () => {
    const { transactions, links } = fixture();
    const a = creditsByAccount({ accounts, transactions, links, ...FY });
    const b = creditsByAccount({ accounts, transactions: [...transactions].reverse(), links: [...links].reverse(), ...FY });
    expect(b.map(str)).toEqual(a.map(str));
    expect(b.map((e) => e.txnIds)).toEqual(a.map((e) => e.txnIds));
  });

  it("an account with nothing in the period still has its line, at zero", () => {
    const r = creditsByAccount({ accounts, transactions: [], links: [], from: "2030-01-01", to: "2030-12-31" });
    expect(r.map((e) => e.accountId)).toEqual(["bankA", "bankB"]);
    expect(r.every((e) => e.total.isZero() && e.notCounted.balances.txnIds.length === 0 && e.notCounted.reversals.txnIds.length === 0)).toBe(true);
  });
});

describe("creditPeriodDates", () => {
  it("a month and Indian financial years", () => {
    expect(creditPeriodDates("month", "2026-12-21")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(creditPeriodDates("month", "2028-02-10")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(creditPeriodDates("fy", "2026-12-21")).toEqual({ from: "2026-04-01", to: "2027-03-31" });
    expect(creditPeriodDates("fy", "2027-03-31")).toEqual({ from: "2026-04-01", to: "2027-03-31" });
    expect(creditPeriodDates("fy", "2027-04-01")).toEqual({ from: "2027-04-01", to: "2028-03-31" });
    expect(creditPeriodDates("lastFy", "2026-12-21")).toEqual({ from: "2025-04-01", to: "2026-03-31" });
  });
});

describe("from the database: the links as stored and the click-through filter", () => {
  it("reads the links, and the Transactions filter by row ids lists exactly a bucket's rows", async () => {
    const { testDb } = await import("@/core/db/testing");
    const repo = await import("@/core/repo");
    const { confirmTransfer } = await import("@/core/transfers");
    const { allTransferLinks } = await import("./index");
    const { db, close } = await testDb();
    try {
      const base = { institution: "Test", currency: "INR", country: "IN", identifiers: {} };
      const bank = await repo.createAccount(db, { ...base, name: "Savings", type: "bank" });
      const brk = await repo.createAccount(db, { ...base, name: "Broker", type: "broker" });
      const mk = (accountId: string, type: Transaction["type"], tradeDate: string, amount: string) =>
        repo.createTransaction(db, { accountId, type, tradeDate, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR" });
      const out = await mk(brk.id, "WITHDRAWAL", "2025-06-01", "3000");
      const inn = await mk(bank.id, "DEPOSIT", "2025-06-02", "3000");
      await mk(bank.id, "DEPOSIT", "2025-06-03", "800");
      await mk(bank.id, "INTEREST", "2025-06-30", "12");
      await confirmTransfer(db, { fromTxnId: out.id, toTxnId: inn.id, madeBy: "you" });
      const links = await allTransferLinks(db);
      const r = creditsByAccount({ accounts: await repo.listAccounts(db), transactions: await repo.allTransactions(db), links, ...FY });
      const e = pick(r, bank.id);
      expect(str(e)).toMatchObject({ interest: "12.00", investments: "3000.00", other: "800.00", total: "3812.00" });
      const listed = await repo.listTransactions(db, { ids: e.buckets.investments.txnIds });
      expect(listed.rows.map((t) => t.id)).toEqual([inn.id]);
      expect((await repo.listTransactions(db, { ids: e.txnIds })).total).toBe(3);
      expect((await repo.listTransactions(db, { ids: [] })).total).toBe(0);
    } finally {
      close();
    }
  });
});
