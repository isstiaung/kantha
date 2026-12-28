import { describe, expect, it } from "vitest";
import type { Transaction } from "@/core/db/schema";
import { perform } from "@/core/decisions";
import { testDb } from "@/core/db/testing";
import { mkAccount } from "@/core/engine/testutil";
import { D, type Dec } from "@/core/model/decimal";
import { cashFlow, cashFlowPeriods, cashFlowTotals, creditKey, gainsOf, keptOfIncome, yearBefore, type CreditMarks, type PayerMarks } from "./index";
import { creditMarks, payerMarks } from "./marks";
import { payerOf } from "./payers";

let seq = 0;
function txn(accountId: string, type: Transaction["type"], tradeDate: string, amount: string, o: Partial<Transaction> = {}): Transaction {
  return {
    id: `t${String(++seq).padStart(4, "0")}`, accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR",
    fxRateToInr: null, narration: null, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: null, createdAt: "2025-01-01T00:00:00Z", ...o,
  };
}
const accounts = [
  mkAccount({ id: "bank", type: "bank", institution: "Bank One" }),
  mkAccount({ id: "bank2", type: "bank", institution: "Bank Two" }),
  mkAccount({ id: "broker", type: "broker", institution: "Broker" }),
  mkAccount({ id: "card", type: "credit_card", institution: "Card" }),
  mkAccount({ id: "epf", type: "epf", institution: "EPFO" }),
];
const internal = { flowClass: "internal" as const };
const link = (out: Transaction, into: Transaction) => ({ outTxnId: out.id, inTxnId: into.id });
const run = (transactions: Transaction[], links: { outTxnId: string; inTxnId: string }[] = [], marks: PayerMarks = {}, rate: (c: string) => Dec | null = () => null) => {
  const cf = cashFlow({ accounts, transactions, links, marks, rate });
  return { cf, t: cashFlowTotals(cf.entries, "2000-01-01", "2099-12-31") };
};
const pays = (narration: string, dates: string[], amount = "100000") => dates.map((d) => txn("bank", "DEPOSIT", d, amount, { narration }));
const MONTHS3 = ["2025-04-30", "2025-05-31", "2025-06-30"];
const NEFT = (who: string) => `NEFT CR-ABCD0000001-${who}-A PERSON-N000000000001`;

describe("payerOf", () => {
  it("reads the payer in the layouts banks print", () => {
    const cases: [string, string | null][] = [
      [NEFT("NORTHPEAK PRIVATE LIMITED"), "NORTHPEAK"],
      ["RTGS CR-ABCD0000001-NORTHPEAK PRIVATE L-A PERSON-R0001", "NORTHPEAK"],
      ["IMPS-000000000001-NORTHPEAKPRIVATELIMITED-ABCD-XXXXXX0001-PAY", "NORTHPEAK"],
      ["000001-TPT-WEBSITE-THE BLUE ROOM", "THEBLUEROOM"],
      ["NEFT TRANSFER FROM R SHARMA (P000001)", "RSHARMA"],
      ["NEFT/N000001/R SHARMA/SOME BANK/RENT", "RSHARMA"],
      ["IMPS/P2A/000001/RSHARMA/SOMEBANK/X", "RSHARMA"],
      ["IMPS/P2A/000001/000002/RENT", null],
      ["IMPS TRANSFER FROM ID: UNREGIST (000001)", null],
      ["AUG 2025 - 000001 - NORTH PEAK PRIVATE LIMITED", "NORTHPEAK"],
      ["For October", null],
      ["Transfer", null],
    ];
    for (const [n, key] of cases) expect([n, payerOf(n).key]).toEqual([n, key]);
  });
  it("knows pay by the bank's own words, and not by letters inside other words", () => {
    for (const n of ["000001SAL JAN 25", "NORTHPEAK-SAL JAN 25", "SALARY NORTHPEAK PRIVATE LIMITED", "PROFNL CHRGS JAN 2025-NORTHPEAK", "IMPS-01-PAYCO PVT LTD PAYROLL-ABCD-XX-NORTHPEAK"]) expect([n, payerOf(n).pay]).toEqual([n, true]);
    for (const n of ["SALE OF BIKE", "NEFT CR-ABCD0-SALIM K-A PERSON-N01", "UPI-R SHARMA-R@BANK-SALARY SPLIT", "UNIVERSAL STORES REFUND"]) expect([n, payerOf(n).pay]).toEqual([n, false]);
  });
});

describe("what counts as income", () => {
  it("a payer whose transfers come three months in a row is income, every credit of theirs, however the bank cut the name", () => {
    const rows = [...pays(NEFT("NORTHPEAK PRIVATE LIMITED"), ["2025-04-30", "2025-06-30"]), ...pays("IMPS-01-NORTHPEAK PRIVATE L-ABCD-XX-PAY", ["2025-05-31", "2026-02-10"])];
    const { t, cf } = run(rows);
    expect(t.income.toFixed()).toBe("400000");
    expect(cf.payers.map((p) => [p.key, p.counts, p.why])).toEqual([["NORTHPEAK", "income", "every month"]]);
  });
  it("two months, or months with gaps, are not", () => {
    expect(run(pays(NEFT("NORTHPEAK LTD"), ["2025-04-30", "2025-05-31", "2025-07-31"])).t.income.isZero()).toBe(true);
  });
  it("a friend's UPI every month is not, nor a clearing corporation, fund house or the owner's own bank", () => {
    for (const n of ["UPI-R SHARMA-R@BANK-DINNER", NEFT("LENDER ESCROW ACC"), NEFT("BANK TWO")]) {
      const { t } = run(pays(n, MONTHS3));
      expect([n, t.income.toFixed(), t.otherIn.toFixed()]).toEqual([n, "0", "300000"]);
    }
    // what a fund house or clearing corporation pays is an investment sold
    for (const n of [NEFT("SOME CLEARING CORPORATION LIMITED"), NEFT("BLUE MUTUAL FUND")]) {
      const { t } = run(pays(n, MONTHS3));
      expect([n, t.income.toFixed(), t.saved.toFixed(), t.invested.toFixed()]).toEqual([n, "0", "0", "-300000"]);
    }
  });
  it("a cut name that begins two different names joins neither", () => {
    const rows = [...pays("NEFT TRANSFER FROM VENKATES (P1)", ["2025-04-30"]), ...pays(NEFT("VENKATESH RAO"), ["2025-05-31"]), ...pays(NEFT("VENKATESAN K"), ["2025-06-30"])];
    expect(run(rows).cf.payers).toHaveLength(3);
  });
  it("the owner's mark decides, for every form of the name, and an own account's money is neither earned nor saved", () => {
    const rows = pays(NEFT("NORTHPEAK PRIVATE LIMITED"), MONTHS3);
    expect(run(rows, [], { NORTHPEAK: "other" }).t.income.isZero()).toBe(true);
    const own = run(rows, [], { NORTHPEAK: "own" }).t;
    expect([own.income.toFixed(), own.saved.toFixed(), own.notCounted.toFixed()]).toEqual(["0", "0", "300000"]);
    expect(run(pays("UPI-R SHARMA-R@BANK-RENT", ["2025-04-30"]), [], { RSHARMA: "income" }).t.income.toFixed()).toBe("100000");
  });
  it("an EPF account's contributions are income that is invested", () => {
    const { t } = run([txn("epf", "DEPOSIT", "2025-04-30", "5000")]);
    expect([t.income, t.saved, t.invested].map((x) => x.toFixed())).toEqual(["5000", "5000", "5000"]);
  });
});

describe("spending, saving, investing", () => {
  it("adds up: income less spending is what was invested and what stayed in the bank", () => {
    const salary = pays(NEFT("NORTHPEAK LTD"), MONTHS3);
    const toBroker = txn("bank", "WITHDRAWAL", "2025-05-02", "50000", internal);
    const atBroker = txn("broker", "DEPOSIT", "2025-05-03", "50000", internal);
    const rows = [
      ...salary, toBroker, atBroker,
      txn("broker", "BUY", "2025-05-03", "50000", { instrumentId: "x", quantity: D(10) }),
      txn("broker", "DIVIDEND", "2025-06-01", "1000", { instrumentId: "x" }),
      txn("broker", "FEE", "2025-06-01", "20"),
      txn("bank", "WITHDRAWAL", "2025-05-05", "60000", { narration: "RENT" }),
      txn("bank", "DEPOSIT", "2025-05-06", "10000", { narration: "UPI-R SHARMA-R@BANK-SHARE" }),
      txn("bank", "INTEREST", "2025-06-30", "500", { taxes: D(50) }),
      txn("bank", "BUY", "2025-06-15", "20000", { instrumentId: "fd", quantity: D(20000) }),
    ];
    const { t } = run(rows, [link(toBroker, atBroker)]);
    expect(t.income.toFixed()).toBe("301450");
    expect(t.spending.toFixed()).toBe("50000");
    expect(t.saved.toFixed()).toBe("251450");
    expect(t.invested.toFixed()).toBe("71000"); // 50,000 sent, 20,000 deposit in the bank, 1,000 dividend kept at the broker
    // the bank's own balance: 300000 − 50000 − 60000 + 10000 + 450 − 20000
    expect(t.leftInBank.toFixed()).toBe("180450");
    // the broker's fee is a loss on investments, not spending
    expect(gainsOf(t, D(0), D("251430")).toFixed()).toBe("-20");
  });
  it("net worth is a share of all income, above 100% when gains outgrew spending, and none without income", () => {
    const { t } = run(pays(NEFT("NORTHPEAK LTD"), MONTHS3));
    expect([D(150000), D(450000), D(-30000)].map((n) => keptOfIncome(t, n)!.toFixed())).toEqual(["0.5", "1.5", "-0.1"]);
    expect(keptOfIncome(run([]).t, D(100))).toBeNull();
  });
  it("a transfer nobody linked changes neither spending nor saving", () => {
    const rows = [txn("bank", "WITHDRAWAL", "2025-05-02", "50000"), txn("broker", "DEPOSIT", "2025-05-03", "50000")];
    const { t } = run(rows);
    expect([t.spending, t.saved, t.invested].map((x) => x.toFixed())).toEqual(["0", "0", "50000"]);
  });
  it("money moved between own banks is nothing; what the bank kept on the way is spending", () => {
    const out = txn("bank", "WITHDRAWAL", "2025-05-02", "1000", { ...internal, fees: D(5) });
    const into = txn("bank2", "DEPOSIT", "2025-05-02", "1000", internal);
    expect(run([out, into], [link(out, into)]).t.spending.toFixed()).toBe("5");
  });
  it("money back from an investment is not income, and a bank's fee on money sent to one is spending", () => {
    const out = txn("broker", "WITHDRAWAL", "2025-05-02", "900", internal);
    const into = txn("bank", "DEPOSIT", "2025-05-03", "900", internal);
    const sent = txn("bank", "WITHDRAWAL", "2025-06-02", "100", { ...internal, fees: D(3) });
    const got = txn("broker", "DEPOSIT", "2025-06-02", "100", internal);
    const { t } = run([out, into, sent, got], [link(out, into), link(sent, got)]);
    expect([t.income, t.invested, t.spending].map((x) => x.toFixed())).toEqual(["0", "-800", "3"]);
    // both sides of the net are kept
    expect([t.putIn.toFixed(), t.takenOut.toFixed(), t.txnIds.putIn, t.txnIds.takenOut]).toEqual(["100", "900", [sent.id], [into.id]]);
  });
  it("a card payment is spending until the card's own statement is in, then the card's rows are", () => {
    const pay = txn("bank", "WITHDRAWAL", "2025-05-02", "700", internal);
    const mirror = txn("card", "CARD_PAYMENT", "2025-05-02", "700", { ...internal, raw: { mirrorOf: pay.id } });
    expect(run([pay, mirror], [link(pay, mirror)]).t.spending.toFixed()).toBe("700");
    const real = txn("card", "CARD_PAYMENT", "2025-05-02", "700", internal);
    expect(run([pay, real, txn("card", "CARD_SPEND", "2025-04-20", "650")], [link(pay, real)]).t.spending.toFixed()).toBe("650");
  });
  it("a payment the app gave its card side pays what the card's own rows show was owed; only the rest stands in for unseen spending", () => {
    const spent = txn("card", "CARD_SPEND", "2025-05-04", "640");
    const paid = txn("bank", "WITHDRAWAL", "2025-06-02", "640");
    const other = txn("card", "CARD_PAYMENT", "2025-06-02", "640", { raw: { mirrorOf: paid.id } });
    const exact = run([spent, paid, other], [link(paid, other)]).t;
    expect([exact.spending, exact.notCounted].map((x) => x.toFixed())).toEqual(["640", "0"]);
    // 1,000 paid against 640 owed: 360 went to something the card's statements do not show
    const more = txn("bank", "WITHDRAWAL", "2025-06-02", "1000");
    const moreOther = txn("card", "CARD_PAYMENT", "2025-06-02", "1000", { raw: { mirrorOf: more.id } });
    const over = run([spent, more, moreOther], [link(more, moreOther)]).t;
    expect([over.spending, over.notCounted].map((x) => x.toFixed())).toEqual(["1000", "360"]);
    // a card started from a balance owed: the balance was spent, paying it off is a move
    const start = txn("card", "OPENING_BALANCE", "2025-05-01", "-5000");
    const pay = txn("bank", "WITHDRAWAL", "2025-05-10", "5000");
    const payOther = txn("card", "CARD_PAYMENT", "2025-05-10", "5000", { raw: { mirrorOf: pay.id } });
    expect(run([start, pay, payOther], [link(pay, payOther)]).t.spending.toFixed()).toBe("5000");
  });
  it("what a card owes that none of its rows account for was spent where no statement shows it", () => {
    // the first statement starts owing 5,000: spent before it, counted the day before it starts
    const start = txn("card", "OPENING_BALANCE", "2025-05-01", "-5000");
    const first = run([start]);
    expect([first.t.out, first.t.spending, first.t.notCounted].map((x) => x.toFixed())).toEqual(["5000", "5000", "0"]);
    expect(first.cf.entries.map((e) => [e.date, e.kind])).toEqual([["2025-05-01", "out"]]);
    // months with no statement: 720 in credit at the end of one, 410 in credit where the next starts, so 310 was spent between
    const paidAhead = txn("card", "CARD_PAYMENT", "2025-01-05", "720", { narration: "PAYMENT RECEIVED" });
    const gap = txn("card", "OPENING_BALANCE", "2025-03-10", "-310", { raw: { impliedBalance: "-410" } });
    const later = txn("card", "CARD_SPEND", "2025-03-11", "100");
    const between = run([gap, later]).t;
    expect([between.out, between.notCounted].map((x) => x.toFixed())).toEqual(["410", "0"]);
    expect(run([paidAhead, gap, later]).t.spending.toFixed()).toBe("-310");
    // a bank's balance before its statements is money held, not money earned or spent
    expect(run([txn("bank", "OPENING_BALANCE", "2025-05-01", "5000")]).t.notCounted.toFixed()).toBe("5000");
  });
  it("a card owing less where a statement starts than its rows add up to was paid where no row shows it: that undoes an unmatched bill", () => {
    const spent = txn("card", "CARD_SPEND", "2025-05-04", "640");
    // the bank's debit named nobody and was never paired; the next statement starts from nothing owed
    const bill = txn("bank", "WITHDRAWAL", "2025-06-02", "640", { narration: "BILL PAID" });
    const start = txn("card", "OPENING_BALANCE", "2025-09-01", "640", { raw: { impliedBalance: "0" } });
    const { t } = run([spent, bill, start, txn("card", "CARD_SPEND", "2025-09-02", "50")]);
    expect([t.out, t.otherIn, t.spending].map((x) => x.toFixed())).toEqual(["1330", "640", "690"]);
  });
  it("a payment the app gave its card side stands in on its own day; the statement that takes up the balance counts only the rest", () => {
    // nothing owed, 4,000 paid in months with no statement, the next statement starts owing 1,500: 5,500 was spent between
    const pay = txn("bank", "WITHDRAWAL", "2025-06-02", "4000");
    const other = txn("card", "CARD_PAYMENT", "2025-06-02", "4000", { raw: { mirrorOf: pay.id } });
    const start = txn("card", "OPENING_BALANCE", "2025-08-01", "-5500", { raw: { impliedBalance: "-1500" } });
    const { t, cf } = run([pay, other, start, txn("card", "CARD_SPEND", "2025-08-02", "100")], [link(pay, other)]);
    expect([t.spending, t.notCounted].map((x) => x.toFixed())).toEqual(["5600", "0"]);
    // the bill on the day it was paid, not heaped on the day before the next statement
    expect(cf.entries.filter((e) => e.kind === "out").map((e) => [e.date, e.inr.toFixed()])).toEqual([["2025-06-02", "4000"], ["2025-08-01", "1500"], ["2025-08-02", "100"]]);
    // several bills before a first statement that starts owing: each in its own month, the opening line only what was still owed
    const bills = ["2025-03-05", "2025-04-05", "2025-05-05"].map((d) => txn("bank", "WITHDRAWAL", d, "1000"));
    const sides = bills.map((b) => txn("card", "CARD_PAYMENT", b.tradeDate, "1000", { raw: { mirrorOf: b.id } }));
    const first = txn("card", "OPENING_BALANCE", "2025-06-01", "-3700", { raw: { impliedBalance: "-700" } });
    const early = run([...bills, ...sides, first], bills.map((b, k) => link(b, sides[k]!)));
    expect(early.cf.entries.filter((e) => e.kind === "out").map((e) => [e.date, e.inr.toFixed()])).toEqual([["2025-03-05", "1000"], ["2025-04-05", "1000"], ["2025-05-05", "1000"], ["2025-06-01", "700"]]);
    expect(early.t.notCounted.toFixed()).toBe("0");
    // paid ahead and the next statement starts in credit by as much, with no line of the app's: a move, nothing was spent
    const ahead = run([pay, other, txn("card", "CARD_SPEND", "2025-08-02", "100")], [link(pay, other)]).t;
    expect([ahead.spending, ahead.notCounted].map((x) => x.toFixed())).toEqual(["100", "0"]);
    // paid ahead 4,000 and the next statement starts 1,000 in credit: 3,000 was spent, the 1,000 comes back where it shows
    const credit = txn("card", "OPENING_BALANCE", "2025-08-01", "-3000", { raw: { impliedBalance: "1000" } });
    const back = run([pay, other, credit], [link(pay, other)]).t;
    expect([back.out, back.otherIn, back.spending, back.notCounted].map((x) => x.toFixed())).toEqual(["4000", "1000", "3000", "0"]);
  });
  it("a payment on the very day before a statement with no rows is counted once, whichever row has the later id", () => {
    // 1,000 owed by the last statement, 500 more spent in a month with none, 1,500 paid on its last day, the next starts at nothing
    const mk = (mirrorId: string, lineId: string) => {
      const spent = txn("card", "CARD_SPEND", "2025-01-10", "1000");
      const paid = txn("bank", "WITHDRAWAL", "2025-02-15", "1500");
      const other = txn("card", "CARD_PAYMENT", "2025-02-15", "1500", { id: mirrorId, raw: { mirrorOf: paid.id } });
      const start = txn("card", "OPENING_BALANCE", "2025-02-15", "-500", { id: lineId, raw: { impliedBalance: "0" } });
      return run([spent, paid, other, start], [link(paid, other)]).t.spending.toFixed();
    };
    expect([mk("zz-side", "aa-line"), mk("aa-side", "zz-line")]).toEqual(["1500", "1500"]);
  });
  it("money a card's issuer pays back to the bank is a move as far as the card's rows show it in credit", () => {
    const bought = txn("card", "CARD_SPEND", "2025-04-20", "500");
    const paid = txn("bank", "WITHDRAWAL", "2025-05-02", "500");
    const got = txn("card", "CARD_PAYMENT", "2025-05-02", "500");
    // the shop refunds after the bill was paid: the card is 500 in credit; the issuer sends it to the bank on a day no statement covers
    const refund = txn("card", "CARD_PAYMENT", "2025-05-10", "500", { narration: "A SHOP" });
    const back = txn("bank", "DEPOSIT", "2025-06-20", "500");
    const other = txn("card", "CARD_SPEND", "2025-06-20", "500", { raw: { mirrorOf: back.id } });
    expect(run([bought, paid, got, refund, back, other], [link(paid, got), link(other, back)]).t.spending.toFixed()).toBe("0");
    // with no credit on the card's rows, it is money back that no statement shows
    const unseen = run([bought, paid, got, back, other], [link(paid, got), link(other, back)]).t;
    expect(unseen.spending.toFixed()).toBe("0");
  });
  it("a card payment no account of the owner's made is other money in: a bill someone else paid, a refund", () => {
    const pay = txn("bank", "WITHDRAWAL", "2025-05-02", "600", internal);
    const own = txn("card", "CARD_PAYMENT", "2025-05-02", "600", internal);
    // paid straight to the card by someone the owner had spent for
    const theirs = txn("card", "CARD_PAYMENT", "2025-05-03", "400", { narration: "PAYMENT RECEIVED. THANK YOU" });
    const { t } = run([pay, own, theirs, txn("card", "CARD_SPEND", "2025-04-20", "1000")], [link(pay, own)]);
    // spent 1,000, of which 400 came back: 600 of the owner's own money, and no income
    expect([t.out, t.otherIn, t.spending, t.income, t.saved].map((x) => x.toFixed())).toEqual(["1000", "400", "600", "0", "-600"]);
  });
  it("a bill paid through a service that added its cashback: what the card got above what the bank paid comes off spending", () => {
    const pay = txn("bank", "WITHDRAWAL", "2025-05-02", "990");
    const got = txn("card", "CARD_PAYMENT", "2025-05-02", "1000");
    const { t } = run([pay, got, txn("card", "CARD_SPEND", "2025-04-20", "1000")], [link(pay, got)]);
    // spent 1,000 on the card, 10 of it the service's: 990 of the owner's own money left the bank
    expect([t.spending, t.income, t.saved].map((x) => x.toFixed())).toEqual(["990", "0", "-990"]);
  });
  it("opening balances, balance plugs, reversals and moves with own accounts not here are not saved money", () => {
    const rows = [
      txn("bank", "OPENING_BALANCE", "2025-04-01", "1000"),
      txn("bank", "DEPOSIT", "2025-04-02", "40", { raw: { adjustment: true } }),
      txn("bank", "WITHDRAWAL", "2025-04-03", "300", internal),
      txn("bank", "DEPOSIT", "2025-04-04", "300", internal),
    ];
    const { t } = run(rows);
    expect([t.saved, t.spending, t.notCounted].map((x) => x.toFixed())).toEqual(["0", "0", "1040"]);
  });
  it("other currencies count at the row's own rate, else the day's; with neither they are left out and said", () => {
    const usd = (o: Partial<Transaction> = {}) => txn("bank", "INTEREST", "2025-05-02", "10", { currency: "USD", ...o });
    expect(run([usd({ fxRateToInr: D(80) })]).t.income.toFixed()).toBe("800");
    expect(run([usd()], [], {}, () => D(85)).t.income.toFixed()).toBe("850");
    const none = run([usd()]);
    expect([none.t.income.toFixed(), none.cf.unconverted.length, none.t.savingsRate]).toEqual(["0", 1, null]);
  });
  it("does not depend on the order of the rows or links", () => {
    const rows = [...pays(NEFT("NORTHPEAK LTD"), MONTHS3), ...pays("IMPS-01-CLOUDNI-ABCD-XX-P", ["2025-07-31"]), txn("bank", "WITHDRAWAL", "2025-05-05", "60000")];
    expect(run([...rows].reverse()).cf.entries).toEqual(run(rows).cf.entries);
  });
});

describe("tax, fund houses and EPF moves", () => {
  it("tax paid to the government comes off income, a refund goes back on; a bank's GST on its charge is spending", () => {
    const rows = [
      ...pays(NEFT("NORTHPEAK LTD"), MONTHS3),
      txn("bank", "WITHDRAWAL", "2025-07-01", "54000", { narration: "GST/BANK REFERENCE NO: X0001/CIN NO:X0002" }),
      txn("bank", "WITHDRAWAL", "2025-07-02", "30000", { narration: "IB BILLPAY DR-HDFC0X-CBDT TAX" }),
      txn("bank", "DEPOSIT", "2025-10-02", "4000", { narration: "NEFT CR-ABCD0000001-ITDTAX REFUND 2025-26-A PERSON-N01" }),
      txn("bank", "FEE", "2025-07-03", "18", { narration: "GST ON CHARGES" }),
      txn("bank", "WITHDRAWAL", "2025-07-04", "500", { narration: "UPI-R SHARMA-R@BANK-INCOME TAX FILING" }),
    ];
    const { t } = run(rows);
    expect([t.pay, t.tax, t.income, t.spending, t.saved].map((x) => x.toFixed())).toEqual(["300000", "80000", "220000", "518", "219482"]);
  });
  it("a payment to a fund house is invested; when the investment account shows it too, the two cancel once", () => {
    const paid = (d: string) => txn("bank", "WITHDRAWAL", d, "5000", { narration: "ACH D- BLUE MUTUAL FUND-1" });
    expect(run([paid("2025-05-02")]).t.invested.toFixed()).toBe("5000");
    const both = run([paid("2025-05-02"), paid("2025-05-04"), txn("broker", "DEPOSIT", "2025-05-03", "5000")]).t;
    expect([both.invested, both.saved, both.leftInBank].map((x) => x.toFixed())).toEqual(["10000", "0", "-10000"]);
  });
  it("a fund house a bank abbreviates to MF is one too; a shop with those letters inside its name is not", () => {
    expect(run([txn("bank", "WITHDRAWAL", "2025-05-02", "2000", { narration: "O/MF-BLUE MF -AB12 -000000000001" })]).t.invested.toFixed()).toBe("2000");
    const shop = run([txn("bank", "WITHDRAWAL", "2025-05-02", "2000", { narration: "POS 000000XXXXXX0001 OMFOODS POS DEBIT" })]).t;
    expect([shop.invested, shop.spending].map((x) => x.toFixed())).toEqual(["0", "2000"]);
  });
  it("income tax paid with a card is tax, as from a bank: the card prints the payee with its town glued on", () => {
    const { t } = run([...pays(NEFT("NORTHPEAK LTD"), MONTHS3), txn("card", "CARD_SPEND", "2025-09-08", "20000", { narration: "CBDTGURGAON" }), txn("card", "CARD_SPEND", "2025-09-09", "700", { narration: "CBDT CAFE MUMBAI" })]);
    expect([t.tax, t.income, t.spending].map((x) => x.toFixed())).toEqual(["20000", "280000", "700"]);
  });
  it("an EPF balance moved between the owner's EPF accounts is neither pay nor spent", () => {
    const { t } = run([txn("epf", "WITHDRAWAL", "2025-05-10", "400000", { narration: "TRANSFER OUT TO NEW ACCOUNT" }), txn("epf", "DEPOSIT", "2025-05-15", "400000", { narration: "TRANSFER IN - OLD ACCOUNT" })]);
    expect([t.pay, t.spending, t.saved, t.notCounted].map((x) => x.toFixed())).toEqual(["0", "0", "0", "0"]);
  });
  it("a move of an investment account's own with an account not here changes neither saved nor what is left in the bank", () => {
    const { t } = run([txn("broker", "DEPOSIT", "2025-05-02", "900", internal)]);
    expect([t.saved, t.invested, t.leftInBank, t.notCounted].map((x) => x.toFixed())).toEqual(["0", "0", "0", "900"]);
  });
});

describe("periods", () => {
  it("are financial years, calendar years or months, the last one up to the as-of day", () => {
    const fy = cashFlowPeriods("fy", "2024-02-10", "2025-12-22");
    expect(fy.map((p) => [p.label, p.from, p.to, p.soFar])).toEqual([
      ["FY 2023-24", "2023-04-01", "2024-03-31", false],
      ["FY 2024-25", "2024-04-01", "2025-03-31", false],
      ["FY 2025-26", "2025-04-01", "2025-12-22", true],
    ]);
    expect(cashFlowPeriods("year", "2024-02-10", "2025-12-31").map((p) => [p.label, p.soFar])).toEqual([["2024", false], ["2025", false]]);
    expect(cashFlowPeriods("month", "2023-12-10", "2024-02-10").map((p) => p.to)).toEqual(["2023-12-31", "2024-01-31", "2024-02-10"]);
    expect(yearBefore(fy[2]!)).toEqual({ from: "2024-04-01", to: "2024-12-22" });
    expect(yearBefore(cashFlowPeriods("month", "2025-02-01", "2025-03-05")[0]!)).toEqual({ from: "2024-02-01", to: "2024-02-29" });
  });
});

describe("cashflow.payer", () => {
  it("keeps the mark, in the journal too, and takes it back", async () => {
    const { db } = await testDb();
    await perform(db, "cashflow.payer", { payer: "NORTHPEAK LTD", keys: ["CLOUDNI", "NORTHPEAK"], mark: "other" });
    expect(await payerMarks(db)).toEqual({ CLOUDNI: "other", NORTHPEAK: "other" });
    expect((await db.query.decisions.findMany()).map((d) => [d.kind, d.status])).toEqual([["cashflow.payer", "applied"]]);
    await perform(db, "cashflow.payer", { payer: "NORTHPEAK LTD", keys: ["CLOUDNI", "NORTHPEAK"], mark: null });
    expect(await payerMarks(db)).toEqual({});
  });
});

describe("money a payer of income pays back", () => {
  const who = NEFT("NORTHPEAK PRIVATE LIMITED");
  const fee = pays(who, [...MONTHS3, "2025-07-31"]);
  const claims = [txn("bank", "DEPOSIT", "2025-05-12", "36000", { narration: who }), txn("bank", "DEPOSIT", "2025-07-03", "6400", { narration: who }), txn("bank", "DEPOSIT", "2025-07-30", "6400", { narration: who })];
  const spent = txn("card", "CARD_SPEND", "2025-05-02", "36000", { narration: "AN AIRLINE" });
  const all = [...fee, ...claims, spent];
  const withCredits = (marks: PayerMarks, credits: CreditMarks) => {
    const cf = cashFlow({ accounts, transactions: all, links: [], marks, credits, rate: () => null });
    return { cf, t: cashFlowTotals(cf.entries, "2000-01-01", "2099-12-31") };
  };

  it("unsaid, every credit of the payer is pay, as before", () => {
    const { t, cf } = run(all);
    expect([t.pay.toString(), t.otherIn.toString(), t.spending.toString()]).toEqual(["448800", "0", "36000"]);
    expect(cf.payers[0]!.back).toEqual([]);
  });
  it("a payer said to pay back as well: the amount that comes again is pay, the one-off amounts come off spending", () => {
    const { t, cf } = run(all, [], { NORTHPEAK: "incomeBack" });
    // 6,400 twice within one month is not an amount of two months
    expect([t.pay.toString(), t.otherIn.toString(), t.spending.toString(), t.saved.toString()]).toEqual(["400000", "48800", "-12800", "412800"]);
    const p = cf.payers[0]!;
    expect([p.counts, p.pay.length, p.back, p.backInr.toString()]).toEqual(["incomeBack", 4, claims.map((c) => c.id), "48800"]);
    expect(cf.entries.filter((e) => e.paidBackBy !== undefined).map((e) => [e.kind, e.paidBackBy])).toEqual(claims.map(() => ["otherIn", "NORTHPEAK PRIVATE LIMITED"]));
  });
  it("a credit that says it is pay is pay, whatever its amount; so are two months' pay sent as one", () => {
    const bonus = txn("bank", "DEPOSIT", "2025-06-15", "55555", { narration: `${who} SALARY BONUS` });
    const two = txn("bank", "DEPOSIT", "2025-09-30", "200000", { narration: who });
    const cf = cashFlow({ accounts, transactions: [...all, bonus, two], links: [], marks: { NORTHPEAK: "incomeBack" }, rate: () => null });
    expect(cf.payers[0]!.pay).toEqual(expect.arrayContaining([bonus.id, two.id]));
    expect(cf.payers[0]!.back).toEqual(claims.map((c) => c.id));
  });
  it("the owner's word on one credit decides over its payer's, either way, and holds when the row comes back with another id", () => {
    const one = withCredits({ NORTHPEAK: "incomeBack" }, { [creditKey(claims[1]!)]: "pay" });
    // both 6,400 credits of July differ by their day
    expect([one.t.pay.toString(), one.t.otherIn.toString()]).toEqual(["406400", "42400"]);
    const other = withCredits({}, { [creditKey(claims[0]!)]: "back", "NORTHPEAK|2025-04-30|100000.00": "back" });
    expect([other.t.pay.toString(), other.t.otherIn.toString()]).toEqual(["312800", "136000"]);
    const again: Transaction = { ...claims[0]!, id: "another" };
    expect(creditKey(again)).toBe("NORTHPEAK|2025-05-12|36000.00");
  });
  it("one credit of somebody who is not income can be pay", () => {
    const once = txn("bank", "DEPOSIT", "2025-08-08", "30000", { narration: NEFT("A CLIENT LLP") });
    const cf = cashFlow({ accounts, transactions: [once], links: [], marks: {}, credits: { [creditKey(once)]: "pay" }, rate: () => null });
    expect(cashFlowTotals(cf.entries, "2000-01-01", "2099-12-31").pay.toString()).toBe("30000");
  });
});

describe("cashflow.credit", () => {
  it("keeps the mark, in the journal too, and takes it back", async () => {
    const { db } = await testDb();
    const said = { payer: "NORTHPEAK LTD", key: "NORTHPEAK|2025-05-12|36000.00", date: "2025-05-12", amount: "36000" };
    await perform(db, "cashflow.credit", { ...said, mark: "back" });
    expect(await creditMarks(db)).toEqual({ [said.key]: "back" });
    expect((await db.query.decisions.findMany()).map((d) => [d.kind, d.status])).toEqual([["cashflow.credit", "applied"]]);
    await perform(db, "cashflow.credit", { ...said, mark: null });
    expect(await creditMarks(db)).toEqual({});
  });
});
