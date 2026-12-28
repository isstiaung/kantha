import { describe, it, expect } from "vitest";
import { D } from "@/core/model/decimal";
import { PositionBook, buildPositionBook, buildPositions, cashKey, instrumentKey, rawWithoutIds, sortTransactions } from "./positions";
import { buy, deposit, mkTxn, sell, withdrawal } from "./testutil";

const A = "zerodha";
const I = "INFY";

describe("PositionBook: lots", () => {
  it("FIFO: buy 10@100, buy 10@120, sell 15@130", () => {
    const book = buildPositionBook([
      buy(A, I, "2024-01-01", 10, 100),
      buy(A, I, "2024-01-02", 10, 120),
      sell(A, I, "2024-01-03", 15, 130),
    ]);
    const pos = book.get(instrumentKey(A, I))!;
    expect(pos.quantity.toFixed()).toBe("5");
    expect(pos.realizedNative.toFixed()).toBe(D(15 * 130).minus(10 * 100 + 5 * 120).toFixed()); // 350
    expect(pos.lots).toHaveLength(1);
    expect(pos.lots[0]!.quantity.toFixed()).toBe("5");
    expect(pos.lots[0]!.costNative.toFixed()).toBe("600");
    expect(pos.costNative.toFixed()).toBe("600");
    expect(pos.costInr!.toFixed()).toBe("600"); // INR → costInr = costNative
    expect(book.get(cashKey(A, "INR"))!.quantity.toFixed()).toBe("-250"); // -1000 -1200 +1950
    expect(book.warnings).toEqual([]);
  });

  it("fees and taxes are part of lot cost and reduce realised P&L", () => {
    const book = buildPositionBook([
      buy(A, I, "2024-01-01", 10, 100, { fees: 10, taxes: 5 }),
      sell(A, I, "2024-01-02", 10, 110, { fees: 4, taxes: 1 }),
    ]);
    const pos = book.get(instrumentKey(A, I))!;
    expect(pos.quantity.isZero()).toBe(true);
    expect(pos.lots).toHaveLength(0);
    expect(pos.realizedNative.toFixed()).toBe("80"); // (1100-5) - 1015
    expect(book.get(cashKey(A, "INR"))!.quantity.toFixed()).toBe("80");
  });

  it("MATURITY with null quantity closes the whole position", () => {
    const book = buildPositionBook([
      mkTxn({ accountId: A, instrumentId: "FD1", type: "BUY", tradeDate: "2023-01-01", amount: 100000 }),
      mkTxn({ accountId: A, instrumentId: "FD1", type: "MATURITY", tradeDate: "2024-01-01", amount: 107000 }),
    ]);
    const pos = book.get(instrumentKey(A, "FD1"))!;
    expect(pos.quantity.isZero()).toBe(true);
    expect(pos.realizedNative.toFixed()).toBe("7000");
    expect(book.get(cashKey(A, "INR"))!.quantity.toFixed()).toBe("7000");
  });

  it("in-kind DEPOSIT adds a lot at amount; in-kind WITHDRAWAL removes FIFO with no P&L", () => {
    const book = buildPositionBook([
      mkTxn({ accountId: "second", instrumentId: "FUND", type: "DEPOSIT", tradeDate: "2024-01-01", quantity: 50, amount: 6000 }),
      mkTxn({ accountId: "second", instrumentId: "FUND", type: "WITHDRAWAL", tradeDate: "2024-02-01", quantity: 20, amount: 0 }),
    ]);
    const pos = book.get(instrumentKey("second", "FUND"))!;
    expect(pos.quantity.toFixed()).toBe("30");
    expect(pos.costNative.toFixed()).toBe("3600");
    expect(pos.realizedNative.isZero()).toBe(true);
    expect(book.get(cashKey("second", "INR"))).toBeUndefined();
  });

  it("REWARD adds a (possibly zero-cost) lot; OPENING_BALANCE sets cost and INR cost via fx", () => {
    const book = buildPositionBook([
      mkTxn({ accountId: "abroad", instrumentId: "SHARE", type: "OPENING_BALANCE", tradeDate: "2024-01-01", quantity: 25, amount: 4000, currency: "USD", fxRateToInr: 83 }),
      mkTxn({ accountId: "abroad", instrumentId: "SHARE", type: "REWARD", tradeDate: "2024-01-05", quantity: 1, amount: 0, currency: "USD" }),
    ]);
    const pos = book.get(instrumentKey("abroad", "SHARE"))!;
    expect(pos.quantity.toFixed()).toBe("26");
    expect(pos.costNative.toFixed()).toBe("4000");
    // the REWARD lot cost nothing: nothing in rupees too, whatever the rate; before, its missing rate made the whole cost unknown
    expect(pos.costInr!.toFixed()).toBe("332000");
    expect(pos.lots[0]!.costInr!.toFixed()).toBe("332000");
  });

  it("SPLIT rescales the lots it multiplies (cost and date kept); BONUS adds a zero-cost lot; reverse split scales lots keeping total cost", () => {
    const book = buildPositionBook([
      buy(A, I, "2024-01-01", 10, 100),
      mkTxn({ accountId: A, instrumentId: I, type: "SPLIT", tradeDate: "2024-02-01", quantity: 10 }),
    ]);
    let pos = book.get(instrumentKey(A, I))!;
    expect(pos.quantity.toFixed()).toBe("20");
    expect(pos.costNative.toFixed()).toBe("1000");
    expect(pos.lots.map((l) => [l.date, l.quantity.toFixed(), l.costNative.toFixed()])).toEqual([["2024-01-01", "20", "1000"]]);

    const bonus = buildPositionBook([buy(A, I, "2024-01-01", 10, 100), mkTxn({ accountId: A, instrumentId: I, type: "BONUS", tradeDate: "2024-02-01", quantity: 10 })]).get(instrumentKey(A, I))!;
    expect(bonus.lots.map((l) => [l.date, l.quantity.toFixed(), l.costNative.toFixed()])).toEqual([["2024-01-01", "10", "1000"], ["2024-02-01", "10", "0"]]);

    book.apply(mkTxn({ accountId: A, instrumentId: I, type: "CORP_ACTION", tradeDate: "2024-03-01", quantity: -15 }));
    pos = book.get(instrumentKey(A, I))!;
    expect(pos.quantity.toFixed()).toBe("5");
    expect(pos.costNative.toFixed()).toBe("1000");
    expect(pos.lots.reduce((s, l) => s.plus(l.quantity), D(0)).toFixed()).toBe("5");
    expect(pos.lots[0]!.costNative.toFixed()).toBe("1000");

    // a split on nothing held has no lot to rescale: the units arrive as a zero-cost lot
    const empty = buildPositionBook([mkTxn({ accountId: A, instrumentId: I, type: "SPLIT", tradeDate: "2024-02-01", quantity: 10 })]).get(instrumentKey(A, I))!;
    expect(empty.lots.map((l) => [l.quantity.toFixed(), l.costNative.toFixed()])).toEqual([["10", "0"]]);
  });

  it("oversell goes negative and records a warning rather than throwing", () => {
    const book = buildPositionBook([buy(A, I, "2024-01-01", 5, 100), sell(A, I, "2024-01-02", 8, 100)]);
    const pos = book.get(instrumentKey(A, I))!;
    expect(pos.quantity.toFixed()).toBe("-3");
    expect(book.warnings).toHaveLength(1);
    // what was noticed is data, never a sentence: the code, the transaction, the holding and how many units too many
    expect(book.warnings[0]).toMatchObject({ code: "oversold", instrumentId: I, accountId: A, date: "2024-01-02", type: "SELL" });
    const w = book.warnings[0]!;
    expect(w.code === "oversold" && w.units.toFixed()).toBe("3");
  });

  // a VEST books the vested options (at no cost, with the grant's strike);
  // GRANT books nothing; EXERCISE and EXPIRE are not built and only warn
  it("ESOP: a grant books nothing, a vest books its options at no cost with the grant's strike", () => {
    const book = new PositionBook();
    book.apply(mkTxn({ accountId: "esop", instrumentId: "OPT", type: "GRANT", tradeDate: "2024-01-01", quantity: 100, price: 3, amount: 300, currency: "USD", raw: { grantId: "G1" } }));
    expect(book.size).toBe(0);
    book.apply(mkTxn({ accountId: "esop", instrumentId: "OPT", type: "VEST", tradeDate: "2024-06-01", quantity: 25, amount: 0, currency: "USD", raw: { grantId: "G1" } }));
    const pos = book.get("esop|OPT")!;
    expect(pos.quantity.toFixed()).toBe("25");
    expect(pos.costNative.toFixed()).toBe("0");
    expect(pos.lots[0]!.strike!.toFixed()).toBe("3");
    for (const type of ["EXERCISE", "EXPIRE"] as const) book.apply(mkTxn({ accountId: "esop", instrumentId: "OPT", type, tradeDate: "2024-07-01", quantity: 10, amount: 0, currency: "USD" }));
    expect(pos.quantity.toFixed()).toBe("25");
    expect(book.warnings).toHaveLength(2);
  });
});

describe("PositionBook: cash legs", () => {
  it("BUY debits incl. fees/taxes, SELL credits net, income minus taxes, FEE/TAX debit", () => {
    const book = buildPositionBook([
      deposit(A, "2024-01-01", 10000),
      buy(A, I, "2024-01-02", 10, 100, { fees: 10, taxes: 5 }), // -1015
      sell(A, I, "2024-01-03", 5, 120, { fees: 2, taxes: 1 }), // +597
      mkTxn({ accountId: A, instrumentId: I, type: "DIVIDEND", tradeDate: "2024-01-04", amount: 100, taxes: 10 }), // +90
      mkTxn({ accountId: A, type: "INTEREST", tradeDate: "2024-01-05", amount: 50 }), // +50
      mkTxn({ accountId: A, type: "FEE", tradeDate: "2024-01-06", amount: 20 }), // -20
      mkTxn({ accountId: A, type: "TAX", tradeDate: "2024-01-07", amount: 7 }), // -7
      withdrawal(A, "2024-01-08", 500, { fees: 3 }), // -503
    ]);
    const cash = book.get(cashKey(A, "INR"))!;
    expect(cash.quantity.toFixed()).toBe(String(10000 - 1015 + 597 + 90 + 50 - 20 - 7 - 503));
    expect(cash.costNative.toFixed()).toBe(cash.quantity.toFixed());
    expect(cash.lots).toEqual([]);
  });

  it("CARD_SPEND drives a card balance negative; CARD_PAYMENT restores it", () => {
    const book = buildPositionBook([
      mkTxn({ accountId: "amex", type: "CARD_SPEND", tradeDate: "2024-01-01", amount: 5000 }),
      mkTxn({ accountId: "amex", type: "CARD_SPEND", tradeDate: "2024-01-02", amount: 2500 }),
      mkTxn({ accountId: "amex", type: "CARD_PAYMENT", tradeDate: "2024-01-20", amount: 5000 }),
    ]);
    expect(book.get(cashKey("amex", "INR"))!.quantity.toFixed()).toBe("-2500");
  });

  it("cash legs live in the transaction currency, not the account currency", () => {
    const book = buildPositionBook([
      mkTxn({ accountId: "abroad", type: "DEPOSIT", tradeDate: "2024-01-01", amount: 1000, currency: "USD" }),
      buy("abroad", "FUND", "2024-01-02", 8, 50, { currency: "USD" }),
    ]);
    expect(book.get(cashKey("abroad", "USD"))!.quantity.toFixed()).toBe("600");
    expect(book.get(cashKey("abroad", "USD"))!.costInr).toBeNull();
    expect(book.get(cashKey("abroad", "INR"))).toBeUndefined();
  });
});

describe("ordering and asOf", () => {
  it("sorts by tradeDate, then inflows before outflows, then tradeAt within a type", () => {
    const sellT = sell(A, I, "2024-01-01", 5, 100, { id: "a", createdAt: "2026-01-01T00:00:00Z" });
    const buyT = buy(A, I, "2024-01-01", 5, 100, { id: "b", createdAt: "2026-01-02T00:00:00Z" });
    const dep = deposit(A, "2024-01-01", 1000, { id: "c", createdAt: "2026-01-03T00:00:00Z" });
    const earlier = withdrawal(A, "2023-12-31", 1, { id: "d" });
    const timed1 = mkTxn({ accountId: A, type: "FEE", tradeDate: "2024-01-01", tradeAt: "2024-01-01T09:00:00Z", amount: 1, id: "e" });
    const timed2 = mkTxn({ accountId: A, type: "DEPOSIT", tradeDate: "2024-01-01", tradeAt: "2024-01-01T10:00:00Z", amount: 1, id: "f" });
    const order = sortTransactions([timed2, sellT, timed1, buyT, dep, earlier]).map((t) => t.id);
    expect(order).toEqual(["d", "c", "f", "b", "a", "e"]);
    expect(buildPositionBook([sellT, buyT]).warnings).toEqual([]);
  });

  it("ids inside raw never order rows: what the rows say does, whatever ids their counterparts got on this rebuild", () => {
    const uuid = (c: string) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
    // two companions alike but for their raw: the id each points at sorts them one way on one rebuild, the other way on the next
    const one = (id: string, mirrorOf: string, side: string) => deposit(A, "2024-01-01", 100, { id, raw: { mirrorOf: mirrorOf, side, links: [mirrorOf] } });
    const first = [one("x1", uuid("f"), "a"), one("x2", uuid("0"), "b")];
    const again = [one("y1", uuid("0"), "a"), one("y2", uuid("f"), "b")];
    expect(sortTransactions(first).map((t) => (t.raw as { side: string }).side)).toEqual(["a", "b"]);
    expect(sortTransactions(again).map((t) => (t.raw as { side: string }).side)).toEqual(["a", "b"]);
    expect(rawWithoutIds({ mirrorOf: uuid("a"), source: "zerodha", nested: { paidTo: uuid("b"), n: 1 } })).toEqual({ source: "zerodha", nested: { n: 1 } });
  });

  it("buildPositions honours asOf", () => {
    const txns = [buy(A, I, "2024-01-01", 10, 100), sell(A, I, "2024-06-01", 10, 150)];
    expect(buildPositions(txns, "2024-03-01").find((p) => p.instrumentId === I)!.quantity.toFixed()).toBe("10");
    expect(buildPositions(txns).find((p) => p.instrumentId === I)!.quantity.toFixed()).toBe("0");
  });
});

describe("in-kind FEE", () => {
  it("removes units FIFO with no cash leg and books the cost as a realised loss", () => {
    const acct = "ex1";
    const txns = [
      mkTxn({ accountId: acct, instrumentId: "fund", type: "BUY", tradeDate: "2024-01-01", quantity: "40", price: "25", amount: "1000", currency: "USD" }),
      // a fee charged in the fund: 0.02 units, nothing leaves cash
      mkTxn({ accountId: acct, instrumentId: "fund", type: "FEE", tradeDate: "2024-01-02", quantity: "0.02", amount: "0", currency: "USD" }),
    ];
    const book = buildPositionBook(txns);
    const pos = book.positions().find((p) => p.instrumentId === "fund")!;
    expect(pos.quantity.toFixed()).toBe("39.98");
    expect(pos.realizedNative.toFixed()).toBe("-0.5");
    const cash = book.positions().find((p) => p.instrumentId === null && p.currency === "USD")!;
    expect(cash.quantity.toFixed()).toBe("-1000");
  });
});
