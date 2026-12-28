// A party that is no spending: the owner's own account or investment that is not in the app. Synthetic names only.
import { describe, expect, it } from "vitest";
import type { Transaction } from "@/core/db/schema";
import { cashFlow, cashFlowTotals, gainsOf, type PayerMarks } from "@/core/cashflow";
import { payerMarks } from "@/core/cashflow/marks";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { describeDecision } from "@/core/decisions/journal";
import { testDb } from "@/core/db/testing";
import { mkAccount } from "@/core/engine/testutil";
import { withLedgerLock } from "@/core/ledgerLock";
import { D } from "@/core/model/decimal";
import { byParty, spending, spendTotal, type Spending } from "./index";

let seq = 0;
function txn(accountId: string, type: Transaction["type"], tradeDate: string, amount: string, narration: string, o: Partial<Transaction> = {}): Transaction {
  return {
    id: `t${String(++seq).padStart(4, "0")}`, accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR",
    fxRateToInr: null, narration, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: null, createdAt: "2025-01-01T00:00:00Z", ...o,
  };
}
const accounts = [mkAccount({ id: "bank", type: "bank", institution: "Bank One" }), mkAccount({ id: "card", type: "credit_card", institution: "Card Co" })];
const ALL = ["2000-01-01", "2099-12-31"] as const;

function run(transactions: Transaction[], payers: PayerMarks = {}) {
  const cf = cashFlow({ accounts, transactions, links: [], marks: payers, rate: () => null });
  // as a page asks: Cash flow's entries, and no marks of its own
  const s = spending({ accounts, transactions, links: [], entries: cf.entries, marks: {} });
  const totals = cashFlowTotals(cf.entries, ...ALL);
  // whatever is marked, the items are Cash flow's Spending and nothing else
  expect(spendTotal(s.items, ...ALL).toFixed(2)).toBe(totals.spending.toFixed(2));
  const lines = (of: Spending) => Object.fromEntries(byParty(of, ...ALL).map((p) => [p.party.name, `${p.inr.toFixed()} in ${p.count}`]));
  return { cf, s, totals, spent: lines(s), aside: lines({ ...s, items: s.aside }) };
}
/** What the page keeps when the owner says a party is no spending: "own" under every form of the name it shows. */
const said = (s: Spending, name: string): PayerMarks => Object.fromEntries([...s.parties.values()].find((p) => p.name === name)!.keys.map((k) => [k, "own" as const]));
/** A row some shop was paid, to stand beside the marked party's. */
const cafe = () => txn("card", "CARD_SPEND", "2025-05-01", "900", "GREEN CAFE LUCKNOW");
const pay = () => ["2025-04-30", "2025-05-31", "2025-06-30"].map((d) => txn("bank", "DEPOSIT", d, "100000", "NEFT CR-ABCD0000001-NORTHPEAK PRIVATE LIMITED-A PERSON-N000000000001"));

describe("a party that is no spending: the owner's own account not in the app", () => {
  it("a bank payee only Spending's reading names: what was sent and what came back leave spending and are not counted", () => {
    const rows = [
      ...pay(),
      cafe(),
      txn("bank", "WITHDRAWAL", "2025-05-03", "50000", "AB12CD34EF56GH/BLUE_VAULT"),
      txn("bank", "WITHDRAWAL", "2025-06-03", "30000", "AB12CD34EF56GJ/BLUE_VAULT"),
      txn("bank", "DEPOSIT", "2025-07-03", "20000", "REFUND-BLUE VAULT"),
    ];
    const before = run(rows);
    expect(before.spent).toEqual({ "GREEN CAFE": "900 in 1", "BLUE VAULT": "60000 in 3" });
    expect([before.totals.spending.toFixed(), before.totals.notCounted.toFixed(), before.aside]).toEqual(["60900", "0", {}]);

    const after = run(rows, said(before.s, "BLUE VAULT"));
    expect(after.spent).toEqual({ "GREEN CAFE": "900 in 1" });
    expect(after.aside).toEqual({ "BLUE VAULT": "60000 in 3" });
    // money out and money back both: 80,000 less out, 20,000 less back
    expect([after.totals.out.toFixed(), after.totals.otherIn.toFixed(), after.totals.spending.toFixed()]).toEqual(["900", "0", "900"]);
    expect(after.totals.notCounted.toFixed()).toBe("-60000");
    // saved goes up by exactly those rows, and saved + not counted is what it was: the change in net worth is explained as before
    expect(after.totals.saved.minus(before.totals.saved).toFixed()).toBe("60000");
    expect(after.totals.saved.plus(after.totals.notCounted).toFixed()).toBe(before.totals.saved.plus(before.totals.notCounted).toFixed());
    expect(gainsOf(after.totals, D(0), D(239100)).toFixed()).toBe(gainsOf(before.totals, D(0), D(239100)).toFixed());
    expect(after.totals.income.toFixed()).toBe(before.totals.income.toFixed());
    expect(after.totals.savingsRate!.toFixed(3)).toBe("0.997");
    // the entries say which marked name each was read by, and the party what Undo takes back
    expect(after.cf.entries.filter((e) => e.ownBy).map((e) => [e.kind, e.inr.toFixed(), e.ownBy])).toEqual([["notCounted", "-50000", ["BLUEVAULT"]], ["notCounted", "-30000", ["BLUEVAULT"]], ["notCounted", "20000", ["BLUEVAULT"]]]);
    expect(after.s.parties.get("BLUEVAULT")!.ownBy).toEqual(["BLUEVAULT"]);
    expect(after.s.aside.map((i) => i.inr.toFixed())).toEqual(["50000", "30000", "-20000"]);
  });

  it("a payee a bank's transfer layout names: its debits, and credits the app would have read as pay, are one own account", () => {
    const who = "IMPS-000000000001-K RAO-ABCD-XXXXXXX0001-KEEP";
    const rows = [
      cafe(),
      txn("bank", "WITHDRAWAL", "2025-03-05", "300000", who),
      // paid back by bank transfer three months in a row: pay, as far as the app can tell
      ...["2025-04-05", "2025-05-05", "2025-06-05"].map((d) => txn("bank", "DEPOSIT", d, "100000", "NEFT CR-ABCD0000001-K RAO-A PERSON-N000000000002")),
    ];
    const before = run(rows);
    expect([before.spent, before.totals.pay.toFixed()]).toEqual([{ "GREEN CAFE": "900 in 1", "K RAO": "300000 in 1" }, "300000"]);
    const after = run(rows, said(before.s, "K RAO"));
    expect([after.spent, after.aside]).toEqual([{ "GREEN CAFE": "900 in 1" }, { "K RAO": "0 in 4" }]);
    expect([after.totals.pay.toFixed(), after.totals.spending.toFixed(), after.totals.notCounted.toFixed()]).toEqual(["0", "900", "0"]);
    expect(after.cf.payers.find((p) => p.key === "KRAO")!.counts).toBe("own");
  });

  it("a card's merchant: its purchases and a refund from it", () => {
    const rows = [
      cafe(),
      txn("card", "CARD_SPEND", "2025-05-04", "25000", "Razorpay*BLUE WALLET Bangalore"),
      txn("card", "CARD_SPEND", "2025-06-04", "15000", "BLUE WALLET BANGALORE IN"),
      txn("card", "CARD_PAYMENT", "2025-06-20", "5000", "BLUE WALLET BANGALORE IN"),
    ];
    const before = run(rows);
    expect(before.spent).toEqual({ "GREEN CAFE": "900 in 1", "BLUE WALLET": "35000 in 3" });
    const after = run(rows, said(before.s, "BLUE WALLET"));
    expect([after.spent, after.aside]).toEqual([{ "GREEN CAFE": "900 in 1" }, { "BLUE WALLET": "35000 in 3" }]);
    expect([after.totals.spending.toFixed(), after.totals.notCounted.toFixed()]).toEqual(["900", "-35000"]);
  });

  it("a company known under several names is one party, on a card and from a bank, and is marked as one", () => {
    const rows = [
      cafe(),
      txn("card", "CARD_SPEND", "2025-05-01", "900", "Razorpay*Swiggy Bangalore"),
      txn("card", "CARD_SPEND", "2025-05-02", "400", "BUNDL TECHNOLOGIES PVT BANGALORE"),
      txn("bank", "WITHDRAWAL", "2025-05-03", "300", "UPI-SWIGGY-SWIGGYUPI@SOMEBANK-ABCD0000001-000000000001-ORDER"),
      txn("card", "CARD_PAYMENT", "2025-05-04", "200", "Razorpay*Swiggy Bangalore"),
    ];
    const before = run(rows);
    expect(before.spent).toEqual({ "GREEN CAFE": "900 in 1", Swiggy: "1400 in 4" });
    const marks = said(before.s, "Swiggy");
    expect(Object.keys(marks)).toEqual(["=Swiggy"]);
    const after = run(rows, marks);
    expect([after.spent, after.aside]).toEqual([{ "GREEN CAFE": "900 in 1" }, { Swiggy: "1400 in 4" }]);
    expect([after.totals.spending.toFixed(), after.totals.notCounted.toFixed()]).toEqual(["900", "-1400"]);
  });

  it("a name a statement cut short goes with the longer one it begins, marked under both or under the longer alone", () => {
    const rows = [
      cafe(),
      txn("bank", "WITHDRAWAL", "2025-06-07", "500", "UPI-BLUEWORKS LIMIT-BW@SOMEBANK-ABCD0000001-000000000003-UPI"),
      txn("card", "CARD_SPEND", "2025-06-08", "700", "BLUEWORKS LIMITED MUMBAI"),
    ];
    const before = run(rows);
    expect(before.s.parties.get("BLUEWORKSLIMIT")!.keys).toEqual(["BLUEWORKS", "BLUEWORKSLIMIT"]);
    const marks = said(before.s, before.s.parties.get("BLUEWORKSLIMIT")!.name);
    expect(marks).toEqual({ BLUEWORKS: "own", BLUEWORKSLIMIT: "own" });
    for (const m of [marks, { BLUEWORKSLIMIT: "own" } as PayerMarks]) {
      const after = run(rows, m);
      expect([after.spent, after.totals.spending.toFixed(), after.totals.notCounted.toFixed()]).toEqual([{ "GREEN CAFE": "900 in 1" }, "900", "-1200"]);
      expect(after.s.aside.map((i) => i.inr.toFixed())).toEqual(["500", "700"]);
    }
    // a cut form met only after the mark was made follows the longer names it begins
    const later = run([...rows, txn("card", "CARD_SPEND", "2025-07-08", "100", "BLUEWORKS LIM MUMBAI")], marks);
    expect([later.spent, later.totals.notCounted.toFixed()]).toEqual([{ "GREEN CAFE": "900 in 1" }, "-1300"]);
  });

  it("a line of the statement itself cannot be marked, and a mark of another kind on the name sets nothing aside", () => {
    const rows = [cafe(), txn("bank", "FEE", "2025-06-09", "18", "SMS CHARGES"), txn("bank", "WITHDRAWAL", "2025-06-10", "700", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000001-UPI")];
    const before = run(rows);
    const after = run(rows, { "=FEES:Bank One": "own", RSHARMA: "other" });
    expect([after.spent, after.aside, after.totals.spending.toFixed()]).toEqual([before.spent, {}, "1618"]);
  });

  it("said of a payer on Cash flow, it takes that name's debits out of Spending too, and Spending lists and undoes it", () => {
    const from = "NEFT CR-ABCD0000001-BLUE HOLDINGS LIMITED-A PERSON-N000000000003";
    const rows = [
      cafe(),
      txn("bank", "DEPOSIT", "2025-05-10", "40000", from),
      txn("bank", "WITHDRAWAL", "2025-06-10", "90000", "NEFT DR-ABCD0000001-BLUE HOLDINGS LIMITED-NETBANK-N000000000004"),
      txn("bank", "WITHDRAWAL", "2025-06-12", "10000", "IMPS-000000000005-BLUE HOLDINGS LTD-ABCD-XXXXXXX0001-TOP UP"),
    ];
    const before = run(rows);
    expect(before.totals.spending.toFixed()).toBe("60900");
    // as the Cash flow page keeps it: "own" under every form of the payer's name
    const payer = before.cf.payers.find((p) => p.name === "BLUE HOLDINGS LIMITED")!;
    const after = run(rows, Object.fromEntries(payer.keys.map((k) => [k, "own" as const])));
    expect([after.spent, after.aside]).toEqual([{ "GREEN CAFE": "900 in 1" }, { "BLUE HOLDINGS LIMITED": "60000 in 3" }]);
    expect([after.totals.spending.toFixed(), after.totals.notCounted.toFixed()]).toEqual(["900", "-60000"]);
    const party = [...after.s.parties.values()].find((p) => p.ownBy.length > 0)!;
    expect(party.ownBy).toEqual(payer.keys);
    // Undo on Spending takes back the marks the rows were read by
    const marks: Record<string, "own"> = Object.fromEntries(payer.keys.map((k) => [k, "own" as const]));
    for (const k of party.ownBy) delete marks[k];
    expect(run(rows, marks).totals.spending.toFixed()).toBe("60900");
  });

  it("does not depend on the order of the rows, and reads Cash flow's entries the same with or without the marks", () => {
    const rows = [
      cafe(),
      txn("bank", "WITHDRAWAL", "2025-05-03", "50000", "AB12CD34EF56GH/BLUE_VAULT"),
      txn("bank", "DEPOSIT", "2025-07-03", "20000", "REFUND-BLUE VAULT"),
      txn("card", "CARD_SPEND", "2025-06-04", "15000", "BLUE WALLET BANGALORE IN"),
      txn("bank", "WITHDRAWAL", "2025-06-06", "700", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000001-UPI"),
    ];
    const marks: PayerMarks = { BLUEVAULT: "own", BLUEWALLET: "own", RSHARMA: "own" };
    const a = run(rows, marks);
    const b = run([...rows].reverse(), marks);
    expect([b.s.items, b.s.aside, b.cf.entries]).toEqual([a.s.items, a.s.aside, a.cf.entries]);
    const again = spending({ accounts, transactions: rows, links: [], entries: a.cf.entries, marks: {}, payers: marks });
    expect([again.items, again.aside]).toEqual([a.s.items, a.s.aside]);
    expect(a.aside).toEqual({ "BLUE VAULT": "30000 in 2", "BLUE WALLET": "15000 in 1", "R SHARMA": "700 in 1" });
  });
});

describe("spending.own", () => {
  const rows = () => [cafe(), txn("bank", "WITHDRAWAL", "2025-05-03", "50000", "AB12CD34EF56GH/BLUE_VAULT"), txn("bank", "DEPOSIT", "2025-07-03", "20000", "REFUND-BLUE VAULT")];

  it("keeps Cash flow's mark of an own account under every form of the name, in the journal too, and Undo takes it back", async () => {
    const { db } = await testDb();
    const transactions = rows();
    const party = run(transactions).s.parties.get("BLUEVAULT")!;
    await perform(db, "spending.own", { payee: party.name, keys: party.keys, own: true });
    expect(await payerMarks(db)).toEqual({ BLUEVAULT: "own" });
    expect((await db.query.decisions.findMany()).map((d) => [d.kind, d.status])).toEqual([["spending.own", "applied"]]);
    const marked = run(transactions, await payerMarks(db));
    expect([marked.spent, marked.aside]).toEqual([{ "GREEN CAFE": "900 in 1" }, { "BLUE VAULT": "30000 in 2" }]);
    await perform(db, "spending.own", { payee: party.name, keys: marked.s.parties.get("BLUEVAULT")!.ownBy, own: false });
    expect(await payerMarks(db)).toEqual({});
    const undone = run(transactions, await payerMarks(db));
    expect([undone.spent, undone.aside]).toEqual([{ "GREEN CAFE": "900 in 1", "BLUE VAULT": "30000 in 2" }, {}]);
  });

  it("is one mark with Cash flow's: the later word on a name decides, whichever page it was said on", async () => {
    const { db } = await testDb();
    await perform(db, "cashflow.payer", { payer: "K RAO", keys: ["KRAO"], mark: "other" });
    await perform(db, "spending.own", { payee: "K RAO", keys: ["KRAO"], own: true });
    expect(await payerMarks(db)).toEqual({ KRAO: "own" });
    await perform(db, "cashflow.payer", { payer: "K RAO", keys: ["KRAO"], mark: "income" });
    expect(await payerMarks(db)).toEqual({ KRAO: "income" });
  });

  it("says what was decided in words", () => {
    expect(describeDecision("spending.own", { payee: "BLUE VAULT", keys: ["BLUEVAULT"], own: true })).toBe("Spending: BLUE VAULT is your own account or investment elsewhere, not spending");
    expect(describeDecision("spending.own", { payee: "BLUE VAULT", keys: ["BLUEVAULT"], own: false })).toBe("Spending: BLUE VAULT is no longer your own account or investment elsewhere");
  });

  it("holds when the saved setup is loaded into an empty database", async () => {
    const { db } = await testDb();
    await perform(db, "spending.own", { payee: "BLUE VAULT", keys: ["BLUEVAULT"], own: true });
    await perform(db, "spending.own", { payee: "Swiggy", keys: ["=Swiggy"], own: true });
    await perform(db, "spending.own", { payee: "K RAO", keys: ["KRAO"], own: true });
    await perform(db, "spending.own", { payee: "K RAO", keys: ["KRAO"], own: false });
    const setup = await serialiseSetup(db);
    const after = await testDb();
    await withLedgerLock(after.db, () => loadSetup(after.db, parseSetup(setup)));
    expect(await payerMarks(after.db)).toEqual({ BLUEVAULT: "own", "=Swiggy": "own" });
  });
});
