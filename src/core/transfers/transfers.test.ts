import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import {
  accountLast4,
  autoConfirm,
  confirmTransfer,
  institutionTokens,
  listRejectedPairs,
  listTransferLinks,
  rejectSuggestion,
  suggestTransfers,
  unlinkTransfer,
  REJECTED_SETTINGS_KEY,
} from "./index";

let db: Db;
let close: () => void;
let hdfc: Account;
let zerodha: Account;
let indmoney: Account;
let amex: Account;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
  hdfc = await repo.createAccount(db, { name: "Savings ••5678", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  zerodha = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  indmoney = await repo.createAccount(db, { name: "US Stocks", institution: "INDmoney", type: "broker", currency: "USD", country: "IN" });
  amex = await repo.createAccount(db, { name: "Platinum 9876", institution: "Amex", type: "credit_card", currency: "INR", country: "IN" });
});
afterEach(() => close());

type TxnOpts = Partial<Omit<repo.TransactionInput, "accountId" | "type" | "tradeDate" | "amount">>;
function txn(account: Account, type: repo.TransactionInput["type"], tradeDate: string, amount: number | string, o: TxnOpts = {}) {
  return repo.createTransaction(db, {
    accountId: account.id,
    type,
    tradeDate,
    amount: D(amount),
    fees: D(0),
    taxes: D(0),
    currency: account.currency,
    ...o,
  });
}

describe("suggestTransfers", () => {
  it("exact amount, same day, institution named in the narration: high confidence and auto-confirmable", async () => {
    const out = await txn(hdfc, "WITHDRAWAL", "2024-04-08", 25000, { narration: "ACH D- ZERODHA BROKING LTD-SIP" });
    const inn = await txn(zerodha, "DEPOSIT", "2024-04-08", 25000, { narration: "Funds added" });
    await txn(hdfc, "WITHDRAWAL", "2024-04-08", 1250, { narration: "UPI-GROCERY MART" }); // noise

    const s = await suggestTransfers(db);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ amountMatch: "exact", dayGap: 0, confidence: "high", fxDeviationPct: null });
    expect(s[0]!.from.id).toBe(out.id);
    expect(s[0]!.to.id).toBe(inn.id);
    expect(s[0]!.score).toBeCloseTo(0.98, 5); // 0.4 + 0.4 + 0.2 × (0.6 institution + 0.3 keyword)
    expect(s[0]!.hints.join(" ")).toMatch(/names Zerodha/);
    expect(s[0]!.hints.join(" ")).toMatch(/"ACH"/);

    const r = await autoConfirm(db, { minScore: 0.9 });
    expect(r.linked).toHaveLength(1);
    expect(r.skippedAmbiguous).toBe(0);
    expect((await repo.getTransaction(db, out.id))!.flowClass).toBe("internal");
    expect((await repo.getTransaction(db, inn.id))!.flowClass).toBe("internal");
    const links = await listTransferLinks(db);
    expect(links).toHaveLength(1);
    expect(links[0]!.link).toMatchObject({ outTxnId: out.id, inTxnId: inn.id, confidence: "high", confirmed: true });
    expect(await suggestTransfers(db)).toEqual([]);
  });

  it("2-day offset with no hints lands in the review queue, not auto-confirm; 4 days is out of the window", async () => {
    await txn(hdfc, "WITHDRAWAL", "2024-05-01", 60000, { narration: "NEFT DR-SOMEONE" });
    await txn(zerodha, "DEPOSIT", "2024-05-03", 60000);
    await txn(hdfc, "WITHDRAWAL", "2024-06-01", 70000);
    await txn(zerodha, "DEPOSIT", "2024-06-05", 70000);

    const s = await suggestTransfers(db);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ dayGap: 2, amountMatch: "exact", confidence: "medium" });
    // 0.4 × (1 − 2/4) + 0.4 × 1 + 0.2 × 0.3 (NEFT keyword)
    expect(s[0]!.score).toBeCloseTo(0.66, 5);
    expect((await autoConfirm(db)).linked).toEqual([]);
    expect(await suggestTransfers(db, { maxDays: 5 })).toHaveLength(2);
  });

  it("card payment: bank WITHDRAWAL pairs with CARD_PAYMENT on the card, last-4 in the narration lifts it to high", async () => {
    await txn(hdfc, "WITHDRAWAL", "2024-04-15", "45678.90", { narration: "IMPS-CRED-CARD PAYMENT-AMEX CARD XX9876" });
    await txn(amex, "CARD_PAYMENT", "2024-04-16", "45678.90", { narration: "PAYMENT RECEIVED - THANK YOU" });
    await txn(amex, "CARD_SPEND", "2024-04-16", "45678.90", { narration: "same amount, wrong type" });

    const s = await suggestTransfers(db);
    expect(s).toHaveLength(1);
    expect(s[0]!.to.type).toBe("CARD_PAYMENT");
    expect(s[0]!.hints.join(" ")).toMatch(/last four digits of .+, 9876/);
    expect(s[0]!.hints.join(" ")).toMatch(/names Amex/);
    expect(s[0]!.confidence).toBe("high");
  });

  it("cross-currency: within fx tolerance is suggested, outside is not; a missing rate falls back to the legs' fxRateToInr", async () => {
    await repo.upsertFxRates(db, [{ base: "USD", quote: "INR", date: "2024-03-10", rate: D("83.50"), source: "test" }]);
    // 100,000 INR / 83.5 = 1197.60 USD expected
    await txn(hdfc, "WITHDRAWAL", "2024-03-10", 100000, { narration: "OUTWARD REMITTANCE INDMONEY LRS", fees: D(500) });
    await txn(indmoney, "DEPOSIT", "2024-03-12", "1195.00", { narration: "Wallet funding" });
    // 1.5% tolerance on 2395.21 is ±35.9; 2340 is 2.3% off
    await txn(hdfc, "WITHDRAWAL", "2024-03-20", 200000, { narration: "OUTWARD REMITTANCE INDMONEY LRS" });
    await txn(indmoney, "DEPOSIT", "2024-03-21", "2340.00");

    const s = await suggestTransfers(db);
    expect(s).toHaveLength(1);
    expect(s[0]!.amountMatch).toBe("fx");
    expect(s[0]!.fxDeviationPct).toBeCloseTo(0.217, 2);
    expect(s[0]!.to.amount.toFixed()).toBe("1195");
    expect(s[0]!.hints.join(" ")).toMatch(/names INDmoney/);

    expect(await suggestTransfers(db, { fxTolerancePct: 3 })).toHaveLength(2);

    // No fx_rates row before the outflow date: use the transactions' own rates.
    const eur = await repo.createAccount(db, { name: "Current", institution: "Sample Bank Abroad", type: "bank", currency: "EUR", country: "DE" });
    await txn(hdfc, "WITHDRAWAL", "2021-10-11", 90000, { narration: "NEFT DR-SAMPLE BANK ABROAD-REMITTANCE" });
    await txn(eur, "DEPOSIT", "2021-10-12", "1000", { fxRateToInr: D("90") });
    const s2 = await suggestTransfers(db);
    const eurPair = s2.find((x) => x.toAccount.id === eur.id);
    expect(eurPair).toBeDefined();
    expect(eurPair!.fxDeviationPct).toBeCloseTo(0, 6);
  });

  it("net-of-fees amounts match at a slight discount", async () => {
    await txn(hdfc, "WITHDRAWAL", "2024-02-01", 10000, { fees: D(25) });
    await txn(zerodha, "DEPOSIT", "2024-02-01", 9975);
    const s = await suggestTransfers(db);
    expect(s).toHaveLength(1);
    expect(s[0]!.amountMatch).toBe("net_of_fees");
  });

  it("excludes linked legs, flowClass internal legs and legs in the same account; penalises ambiguity", async () => {
    const o1 = await txn(hdfc, "WITHDRAWAL", "2024-07-01", 5000);
    const i1 = await txn(zerodha, "DEPOSIT", "2024-07-01", 5000);
    await txn(hdfc, "WITHDRAWAL", "2024-07-02", 5000, { flowClass: "internal" });
    await txn(hdfc, "DEPOSIT", "2024-07-01", 5000, { narration: "same account, must not pair" });
    // in-kind legs are not cash transfers
    const fund = await repo.createInstrument(db, { kind: "etf", name: "Sample ETF", currency: "INR", assetClass: "equity", geography: "india" });
    await txn(zerodha, "DEPOSIT", "2024-07-01", 5000, { instrumentId: fund.id, quantity: D("0.1") });

    let s = await suggestTransfers(db);
    expect(s).toHaveLength(1);
    expect(s[0]!.hints).not.toContain("another possible transfer uses one of these transactions");

    // A second plausible inflow makes the pair ambiguous.
    const i2 = await txn(indmoney, "DEPOSIT", "2024-07-02", 5000, { currency: "INR" });
    s = await suggestTransfers(db);
    expect(s).toHaveLength(2);
    expect(s.every((x) => x.hints.includes("another possible transfer uses one of these transactions"))).toBe(true);
    expect(s[0]!.to.id).toBe(i1.id); // same-day beats next-day
    expect((await autoConfirm(db, { minScore: 0.9 })).linked).toEqual([]); // 0.8 × 0.9 < 0.9

    const link = await confirmTransfer(db, { fromTxnId: o1.id, toTxnId: i1.id, madeBy: "you", note: "SIP top-up" });
    s = await suggestTransfers(db);
    expect(s).toEqual([]); // o1 is linked; i2 has no free partner
    expect(link.note).toBe("SIP top-up");
    expect((await repo.getTransaction(db, o1.id))!.notes).toBeNull();
    expect(i2.id).toBeTruthy();
    await expect(confirmTransfer(db, { fromTxnId: o1.id, toTxnId: i2.id, madeBy: "you" })).rejects.toThrow(/already part of a transfer/);
  });

  it("rejections persist in settings and suppress the pair; confirming later clears the rejection", async () => {
    const o = await txn(hdfc, "WITHDRAWAL", "2024-08-01", 3000);
    const i = await txn(zerodha, "DEPOSIT", "2024-08-01", 3000);
    expect(await suggestTransfers(db)).toHaveLength(1);

    await rejectSuggestion(db, o.id, i.id);
    await rejectSuggestion(db, o.id, i.id); // idempotent
    expect(await suggestTransfers(db)).toEqual([]);
    expect(await listRejectedPairs(db)).toEqual([[o.id, i.id]]);
    expect(await repo.getSetting(db, REJECTED_SETTINGS_KEY)).toEqual([[o.id, i.id]]);

    await confirmTransfer(db, { fromTxnId: o.id, toTxnId: i.id, madeBy: "you" });
    expect(await listRejectedPairs(db)).toEqual([]);
  });

  it("unlink removes the link and clears the internal class on both legs", async () => {
    const o = await txn(hdfc, "WITHDRAWAL", "2024-09-01", 1000);
    const i = await txn(zerodha, "DEPOSIT", "2024-09-01", 1000);
    const link = await confirmTransfer(db, { fromTxnId: o.id, toTxnId: i.id, madeBy: "you" });
    expect(link.confidence).toBe("manual");
    await unlinkTransfer(db, link.id);
    expect(await listTransferLinks(db)).toEqual([]);
    expect((await repo.getTransaction(db, o.id))!.flowClass).toBeNull();
    expect((await repo.getTransaction(db, i.id))!.flowClass).toBeNull();
    expect(await suggestTransfers(db)).toHaveLength(1);
    await unlinkTransfer(db, link.id); // gone already: no-op
  });

  it("`since` limits the scan to recent legs", async () => {
    await txn(hdfc, "WITHDRAWAL", "2023-01-01", 100);
    await txn(zerodha, "DEPOSIT", "2023-01-01", 100);
    await txn(hdfc, "WITHDRAWAL", "2024-01-01", 200);
    await txn(zerodha, "DEPOSIT", "2024-01-02", 200);
    expect(await suggestTransfers(db)).toHaveLength(2);
    const recent = await suggestTransfers(db, { since: "2024-01-02" });
    expect(recent).toHaveLength(1);
    expect(recent[0]!.from.amount.toFixed()).toBe("200");
  });
});

describe("hint helpers", () => {
  it("institutionTokens drops generic words and falls back to the phrase", () => {
    expect(institutionTokens("HDFC Bank")).toEqual(["hdfc"]);
    expect(institutionTokens("Zerodha Broking Ltd")).toEqual(["zerodha"]);
    expect(institutionTokens("Bank of India")).toEqual(["bank of india"]);
  });

  it("accountLast4 reads the trailing digits of the name, a note, or a future identifiers.last4", () => {
    const base = { id: "x", institution: "Amex", type: "credit_card", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, createdAt: "", updatedAt: "" } as const;
    expect(accountLast4({ ...base, name: "Platinum Travel XX9876", notes: null })).toBe("9876");
    expect(accountLast4({ ...base, name: "Savings ••5678", notes: null })).toBe("5678");
    expect(accountLast4({ ...base, name: "Card", notes: "last 4: 1111" })).toBe("1111");
    expect(accountLast4({ ...base, name: "Card", notes: null })).toBeNull();
    expect(accountLast4({ ...base, name: "Card", notes: null, identifiers: { last4: "2222" } })).toBe("2222");
  });
});

describe("one-sided transfers", () => {
  it("a bank row naming a broker with no counterpart gets the other side created and linked", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const mk = (accountId: string, type: repo.TransactionInput["type"], tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration });
    const toBroker = await mk(bank.id, "WITHDRAWAL", "2024-01-05", "50000", "IMPS-412345-ZERODHA BROKING LTD-FUND TRANSFER");
    const payout = await mk(bank.id, "DEPOSIT", "2024-02-01", "12000", "NEFT CR-YESB0000001-ZERODHA BROKING LTD-PAYOUT");
    await mk(bank.id, "WITHDRAWAL", "2024-01-06", "500", "UPI/P2M/1/SWIGGY/AXIS BANK LTD"); // a merchant payment names its merchant only; this one is nobody of ours
    const matched = await mk(bank.id, "WITHDRAWAL", "2024-03-01", "7000", "NEFT ZERODHA");
    await mk(broker.id, "DEPOSIT", "2024-03-01", "7000", "Funds added"); // this one has its other side already
    const { suggestMirrors, mirrorTransfer, mirrorAll, listTransferLinks } = await import("./index");
    const ms = await suggestMirrors(db);
    expect(ms.map((m) => m.leg.id).sort()).toEqual([toBroker.id, payout.id].sort());
    expect(ms.every((m) => m.toAccount.id === broker.id)).toBe(true);
    expect(ms.some((m) => m.leg.id === matched.id)).toBe(false);
    await mirrorTransfer(db, toBroker.id, broker.id, { madeBy: "app" });
    const brokerRows = (await repo.listTransactions(db, { accountId: broker.id })).rows;
    const made = brokerRows.find((t) => (t.raw as Record<string, unknown> | null)?.mirrorOf === toBroker.id)!;
    expect(made.type).toBe("DEPOSIT");
    expect(made.amount.toFixed()).toBe("50000");
    expect(made.flowClass).toBe("internal");
    expect((await repo.getTransaction(db, toBroker.id))!.flowClass).toBe("internal");
    expect((await listTransferLinks(db)).some((l) => l.out.id === toBroker.id && l.in.id === made.id)).toBe(true);
    expect(await mirrorAll(db)).toBe(1); // the payout
    expect(await suggestMirrors(db)).toEqual([]);
    close();
  });
});

describe("a card spend counterpart is replaced by the card's own spend row", () => {
  it("a bank credit naming the card, mirrored as CARD_SPEND, hands over to the statement's CARD_SPEND", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const card = await repo.createAccount(db, { name: "Card", institution: "Amex", type: "credit_card", currency: "INR", country: "IN" });
    const refund = await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-05", quantity: null, price: null, amount: D(3000), fees: D(0), taxes: D(0), currency: "INR", narration: "AMEX REFUND TO BANK" });
    const { mirrorTransfer, replaceMirrorsWithRows, suggestMirrors } = await import("./index");
    expect((await suggestMirrors(db)).map((m) => m.leg.id)).toEqual([refund.id]);
    await mirrorTransfer(db, refund.id, card.id, { madeBy: "app" });
    const mirror = (await repo.listTransactions(db, { accountId: card.id })).rows[0]!;
    expect(mirror.type).toBe("CARD_SPEND");
    const real = await repo.createTransaction(db, { accountId: card.id, instrumentId: null, type: "CARD_SPEND", tradeDate: "2024-01-06", quantity: null, price: null, amount: D(3000), fees: D(0), taxes: D(0), currency: "INR", narration: "REFUND TO BANK" });
    expect(await replaceMirrorsWithRows(db, card.id, [real])).toBe(1);
    expect((await repo.listTransactions(db, { accountId: card.id })).rows.map((t) => t.id)).toEqual([real.id]);
    expect((await repo.getTransaction(db, real.id))!.flowClass).toBe("internal");
    close();
  });
});

describe("a pair the narrations contradict is not a transfer", () => {
  async function banks() {
    const { db, close } = await testDb();
    const hdfcB = await repo.createAccount(db, { name: "Savings", institution: "HDFC", type: "bank", currency: "INR", country: "IN" });
    const axisB = await repo.createAccount(db, { name: "Savings", institution: "Axis", type: "bank", currency: "INR", country: "IN" });
    const unionB = await repo.createAccount(db, { name: "Savings", institution: "Union Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const at = (a: Account, type: repo.TransactionInput["type"], tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration });
    return { db, close, hdfcB, axisB, unionB, broker, at };
  }

  it("an IMPS bank code names the receiving bank: the Union Bank credit is the transfer, the Axis credit of the same amount is not", async () => {
    const { db, close, hdfcB, axisB, unionB, at } = await banks();
    const out = await at(hdfcB, "WITHDRAWAL", "2018-03-06", "16000", "IMPS-712345678901-M N SAMPLE-UBIN-XXXXXXXXX1234-MONTHLY");
    await at(axisB, "DEPOSIT", "2018-03-06", "16000", "IMPS/P2A/712345678999/123456/RENT");
    const unionIn = await at(unionB, "DEPOSIT", "2018-03-06", "16000", "MB-IMPS CREDIT 712345678000- 06/03/18 11:22:33");
    const s = await suggestTransfers(db);
    expect(s.map((x) => x.toAccount.institution)).toEqual(["Union Bank"]);
    expect(s[0]!.score).toBeCloseTo(0.98, 5); // 0.4 + 0.4 + 0.2 × (0.6 bank code + 0.3 keyword); no rival, no ambiguity
    expect(s[0]!.hints.join(" ")).toMatch(/Union Bank's bank code/);
    const r = await autoConfirm(db);
    expect(r.linked.map((l) => [l.link.outTxnId, l.link.inTxnId])).toEqual([[out.id, unionIn.id]]);
    close();
  });

  it("refunds, reversals, merchant payments and two different people are never paired; a refund naming the other account still is", async () => {
    const { db, close, hdfcB, axisB, unionB, broker, at } = await banks();
    await at(axisB, "WITHDRAWAL", "2026-03-19", "350", "UPI/P2A/612345678901/ASHOK EXAMPLE/UPI/INDUSIND BANK LIMITE");
    await at(hdfcB, "DEPOSIT", "2026-03-19", "350", "REV-UPI-612345678777-MNS1-4@OKAXIS-12-UPI"); // a failed payment coming back
    await at(hdfcB, "WITHDRAWAL", "2018-02-17", "1145", "1234567890/SAMPLESHOP_NEW"); // a purchase
    await at(unionB, "DEPOSIT", "2018-02-17", "1145", "MB-IMPS CREDIT 712345678000- 17/02/18 12:34:56");
    await at(hdfcB, "WITHDRAWAL", "2022-06-07", "950", "UPI-ASHOK EXAMPLE-ASHOKE1@OKICICI-NA-212345678901-PA");
    await at(axisB, "DEPOSIT", "2022-06-07", "950", "UPI TRANSFER FROM BINDU TES (212345678902)");
    expect(await suggestTransfers(db)).toEqual([]);
    // a broker's payout of excess funds says REFUND and names the broker: still a transfer between own accounts
    await at(broker, "WITHDRAWAL", "2024-06-03", "5000", "Payout of funds");
    await at(hdfcB, "DEPOSIT", "2024-06-03", "5000", "NEFT CR-YESB0000001-ZERODHA BROKING LTD-REFUND OF EXCESS");
    // a gateway debit to a broker is money to the broker
    await at(hdfcB, "WITHDRAWAL", "2017-02-01", "2500", "1234567890/ATOMZERODHA");
    await at(broker, "DEPOSIT", "2017-02-01", "2500", "Funds added");
    expect((await suggestTransfers(db)).map((x) => `${x.fromAccount.institution}→${x.toAccount.institution} ${x.from.amount.toFixed()}`).sort()).toEqual(["HDFC→Zerodha 2500", "Zerodha→HDFC 5000"]);
    close();
  });

  it("the counterpart whose narration fits best wins outright: no ambiguity penalty for a clear winner", async () => {
    const { db, close, hdfcB, broker, at } = await banks();
    const indm = await repo.createAccount(db, { name: "US Stocks", institution: "INDmoney", type: "broker", currency: "INR", country: "IN" });
    const out = await at(hdfcB, "WITHDRAWAL", "2024-05-02", "10000", "NEFT DR-HDFC0000001-ZERODHA BROKING LTD-NETBANK");
    const z = await at(broker, "DEPOSIT", "2024-05-02", "10000", "Funds added");
    await at(indm, "DEPOSIT", "2024-05-02", "10000", "Wallet top-up");
    const s = await suggestTransfers(db);
    expect(s[0]!.to.id).toBe(z.id);
    expect(s[0]!.score).toBeCloseTo(0.98, 5); // names Zerodha: 0.12 ahead of the INDmoney pair, which has only the keyword
    expect(s[0]!.hints).not.toContain("another possible transfer uses one of these transactions");
    expect(s[1]!.score).toBeCloseTo(0.86 * 0.9, 5);
    expect((await autoConfirm(db)).linked.map((l) => l.link.inTxnId)).toEqual([z.id]);
    void out;
    close();
  });

  it("bulk confirmation never goes below the auto-confirm score, whatever it is asked", async () => {
    const { db, close, hdfcB, unionB, at } = await banks();
    await at(hdfcB, "WITHDRAWAL", "2016-05-11", "22000", "IMPS-P2A-612345678901-FOR PPF-M N SAMPLE");
    await at(unionB, "DEPOSIT", "2016-05-11", "22000", "MB-IMPS CREDIT 612345678000- 11/05/16 10:20:30");
    const [s] = await suggestTransfers(db);
    expect(s!.score).toBeCloseTo(0.86, 5);
    expect((await autoConfirm(db, { minScore: 0.5 })).linked).toEqual([]);
    expect(await suggestTransfers(db)).toHaveLength(1); // still there to confirm by hand
    close();
  });
});

describe("linked transfers today's rules would not make", () => {
  it("lists a statement pair below the auto-confirm score with its reason and a better counterpart; Keep and a reviewed confirm silence it; created counterparts are left alone", async () => {
    const { db, close } = await testDb();
    const { commitImport } = await import("@/core/importers/commit");
    const { doubtfulTransferLinks, keepTransferLink, mirrorTransfer, listKeptPairs, KEPT_SETTINGS_KEY, rowIdentity } = await import("./index");
    const hdfcB = await repo.createAccount(db, { name: "Savings", institution: "HDFC", type: "bank", currency: "INR", country: "IN" });
    const axisB = await repo.createAccount(db, { name: "Savings", institution: "Axis", type: "bank", currency: "INR", country: "IN" });
    const unionB = await repo.createAccount(db, { name: "Savings", institution: "Union Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const row = (i: number, tradeDate: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, narration: string) => ({ row: { tradeDate, type, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration, rowIndex: i, raw: {} }, hash: `dl-${narration}` });
    const load = (a: Account, rows: ReturnType<typeof row>[]) => commitImport(db, { source: "generic", accountId: a.id, currency: "INR", filename: `${a.institution}.csv`, sha256: a.institution, storedPath: null, params: {}, checkpoint: null, fresh: rows });
    await load(hdfcB, [
      row(0, "2018-03-06", "WITHDRAWAL", "16000", "IMPS-712345678901-M N SAMPLE-UBIN-XXXXXXXXX1234-MONTHLY"),
      row(1, "2020-06-16", "WITHDRAWAL", "11000", "UPI-M N SAMPLEH-MNS1@OKAXIS-UTIB0001234-012312345678-FOR"),
      row(2, "2024-10-08", "DEPOSIT", "8000", "REV-UPI-412345678777-MNS@OKHDFCBANK-1-1234"),
      row(3, "2024-01-05", "WITHDRAWAL", "50000", "UPI-ZERODHA BROKING LTD-ZERODHABROKING@HDFCBANK-HDFC0000001-1-FUND"),
    ]);
    await load(axisB, [
      row(0, "2018-03-06", "DEPOSIT", "16000", "IMPS/P2A/712345678999/123456/RENT"),
      row(1, "2020-06-16", "DEPOSIT", "11000", "UPI TRANSFER FROM M N SAMPLEH (012312345678)"),
      row(2, "2024-10-08", "WITHDRAWAL", "8000", "UPI/P2A/412345678555/A SHOP/1234/NKGSB Bank"),
    ]);
    await load(unionB, [row(0, "2018-03-06", "DEPOSIT", "16000", "MB-IMPS CREDIT 712345678000- 06/03/18 11:22:33")]);
    const txns = await repo.allTransactions(db);
    const find = (n: string) => txns.find((t) => t.narration?.startsWith(n))!;
    // linked the way a replay script did it: every pair, unreviewed
    await confirmTransfer(db, { fromTxnId: find("IMPS-7123").id, toTxnId: find("IMPS/P2A").id, madeBy: "you" });
    await confirmTransfer(db, { fromTxnId: find("UPI-M N").id, toTxnId: find("UPI TRANSFER FROM").id, madeBy: "you" });
    const refund = await confirmTransfer(db, { fromTxnId: find("UPI/P2A/4123").id, toTxnId: find("REV-UPI").id, madeBy: "you" });
    // a created counterpart is the app's own pair, not a judgement on two statement rows
    await mirrorTransfer(db, find("UPI-ZERODHA").id, broker.id, { madeBy: "app" });

    const d = await doubtfulTransferLinks(db);
    expect(d.map((x) => `${x.fromAccount.institution}→${x.toAccount.institution} ${x.out.amount.toFixed()} ${x.score}`)).toEqual(["HDFC→Axis 16000 0", "Axis→HDFC 8000 0"]);
    expect(d[0]!.reasons).toEqual(["the From transaction went to an account at Union Bank of India, not at Axis"]);
    expect(d[0]!.better).toMatchObject({ account: { id: unionB.id }, leg: { tradeDate: "2018-03-06" } });
    expect(d[0]!.better!.score).toBeCloseTo(0.98, 5);
    expect(d[1]!.reasons[0]).toMatch(/reversal or refund/);
    expect(d[1]!.better).toBeNull();

    // the Reconcile line
    const { dataHealth } = await import("@/core/reconcile");
    const line = (await dataHealth(db, "2026-10-29")).filter((i) => i.kind === "doubtful_transfers");
    expect(line).toHaveLength(1);
    expect(line[0]).toMatchObject({ severity: "warn", route: "/transfers" });
    expect(line[0]!.title).toBe("2 linked transfers (₹24,000) may not be between your accounts, or no longer balance");
    expect(line[0]!.detail).toMatch(/HDFC → Axis, 6 Mar 2018, ₹16,000: the From transaction went to an account at Union Bank of India, not at Axis \(the one at Union Bank on 6 Mar 2018 fits better\)/);

    // the user keeps one (it is theirs after all) and unlinks the other: nothing left to list, the better pair is offered
    await keepTransferLink(db, refund.id);
    expect(await listKeptPairs(db)).toEqual([[rowIdentity(find("UPI/P2A/4123")), rowIdentity(find("REV-UPI"))]]); // by import identity
    await unlinkTransfer(db, d[0]!.link.id);
    expect(await doubtfulTransferLinks(db)).toEqual([]);
    expect((await dataHealth(db, "2026-10-29")).some((i) => i.kind === "doubtful_transfers")).toBe(false);
    expect((await autoConfirm(db)).linked.map((l) => l.suggestion.toAccount.id)).toEqual([unionB.id]);

    // a pair confirmed one by one after looking at it is the user's word
    await repo.setSetting(db, KEPT_SETTINGS_KEY, []);
    await unlinkTransfer(db, refund.id);
    await confirmTransfer(db, { fromTxnId: find("UPI/P2A/4123").id, toTxnId: find("REV-UPI").id, madeBy: "you", reviewed: true });
    expect(await doubtfulTransferLinks(db)).toEqual([]);
    close();
  });
});
