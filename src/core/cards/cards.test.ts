import { describe, expect, it } from "vitest";
import type { ImportBatch, Transaction } from "@/core/db/schema";
import { cashFlow } from "@/core/cashflow";
import { mkAccount } from "@/core/engine/testutil";
import { cardFactsParam, type CardFacts } from "@/core/importers/cards/facts";
import { D } from "@/core/model/decimal";
import { spending, spendTotal } from "@/core/spending";
import { cardEarning, cardGiven, cardMoney, cardOver, cardPoints, cardReturn, cardRules, cardStatements, cardWorked, moneyLines, readCard, readCards, type CardRead } from "./index";
import type { CardRule } from "./rules";

// Every name, day and amount here is made up.

let seq = 0;
function txn(accountId: string, type: Transaction["type"], tradeDate: string, amount: string, narration: string, o: Partial<Transaction> = {}): Transaction {
  return {
    id: `t${String(++seq).padStart(4, "0")}`, accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR",
    fxRateToInr: null, narration, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: null, createdAt: "2025-01-01T00:00:00Z", ...o,
  };
}
/** A purchase or a refund with the points its statement printed beside it, brought by the import `batch`. */
const withPoints = (type: Transaction["type"], day: string, amount: string, narration: string, points: string | null, batch: string | null, accountId = "card") =>
  txn(accountId, type, day, amount, narration, { importBatchId: batch, raw: points === null ? { Amount: amount } : { "Reward Points": points } });

function batch(id: string, accountId: string | null, facts: CardFacts | null, o: Partial<ImportBatch> = {}): ImportBatch {
  return { id, source: "sample_card_pdf", accountId, filename: `${id}.pdf`, sha256: id.padEnd(64, "0"), storedPath: null, rowCount: 0, params: facts ? { card: cardFactsParam(facts) } : {}, importedAt: "2025-07-01T00:00:00Z", ...o };
}
const covers = (from: string, to: string) => ({ covers: { from, to } });

const accounts = [
  mkAccount({ id: "bank", type: "bank", institution: "Bank One" }),
  mkAccount({ id: "card", type: "credit_card", institution: "Card Co", name: "Card ••0001" }),
  mkAccount({ id: "card2", type: "credit_card", institution: "Other Card", name: "Card ••0002" }),
];
const ALL = ["2000-01-01", "2099-12-31"] as const;

function read(transactions: Transaction[], batches: ImportBatch[] = [], o: { links?: { outTxnId: string; inTxnId: string }[]; claims?: Record<string, "all" | "yes" | "no">; account?: string } = {}) {
  const links = o.links ?? [];
  const cf = cashFlow({ accounts, transactions, links, marks: {}, rate: () => null });
  const spent = spending({ accounts, transactions, links, entries: cf.entries, marks: {}, claims: o.claims ?? {} });
  const account = accounts.find((a) => a.id === (o.account ?? "card"))!;
  return { spent, card: readCard({ account, batches, transactions, spent }) };
}
const fixed = (v: { toFixed(): string } | null | undefined) => (v === null || v === undefined ? null : v.toFixed());

describe("a card's statements", () => {
  it("are the account's imports that recorded what a statement prints, one a statement day, oldest first, with the period each prints", () => {
    const statements = cardStatements("card", [
      batch("b-mar", "card", { date: "2025-03-14", product: "Sample Gold Card" }, { params: { card: cardFactsParam({ date: "2025-03-14", product: "Sample Gold Card" }), ...covers("2025-02-15", "2025-03-14") } }),
      batch("b-feb", "card", { date: "2025-02-14" }),
      // another card's, one that recorded nothing of a card, and one of no account
      batch("b-other", "card2", { date: "2025-02-20" }),
      batch("b-plain", "card", null),
      batch("b-none", null, { date: "2025-01-14" }),
    ]);
    expect(statements.map((s) => [s.date, s.batchIds, s.covers, s.product])).toEqual([
      ["2025-02-14", ["b-feb"], null, null],
      ["2025-03-14", ["b-mar"], { from: "2025-02-15", to: "2025-03-14" }, "Sample Gold Card"],
    ]);
  });
  it("two files of one statement are one statement, read from the file whose name sorts first whichever was imported first", () => {
    const a = batch("b-a", "card", { date: "2025-03-14", rewards: [{ unit: "points", closing: D(500) }] }, { filename: "a.pdf", importedAt: "2025-08-01T00:00:00Z" });
    const b = batch("b-b", "card", { date: "2025-03-14", rewards: [{ unit: "points", closing: D(700) }] }, { filename: "b.pdf", importedAt: "2025-07-01T00:00:00Z" });
    for (const order of [[a, b], [b, a]]) {
      const [one, ...rest] = cardStatements("card", order);
      expect([rest.length, one!.batchIds, one!.filename, fixed(one!.rewards[0]!.closing)]).toEqual([0, ["b-a", "b-b"], "a.pdf", "500"]);
    }
  });
  it("a statement that prints a programme's balance in one place and its bonus table in another has one entry for the programme", () => {
    const [s] = cardStatements("card", [
      batch("b1", "card", {
        date: "2025-03-14",
        rewards: [
          { programme: "Sample Points", unit: "points", earned: D(300), closing: D(900) },
          { programme: "SAMPLE  POINTS", unit: "points", bonus: [{ label: "Sample_Bonus", points: D(100) }], bonusTotal: D(100) },
        ],
      }),
    ]);
    expect(s!.rewards).toHaveLength(1);
    expect([fixed(s!.rewards[0]!.earned), fixed(s!.rewards[0]!.bonusTotal), s!.rewards[0]!.bonus?.length]).toEqual(["300", "100", 1]);
  });
});

describe("a card's money", () => {
  const rows = () => [
    txn("card", "CARD_SPEND", "2025-05-03", "9000", "BLUE AIRLINES MUMBAI"),
    txn("card", "CARD_SPEND", "2025-05-04", "1200.50", "BLUE BOOKS MUMBAI"),
    txn("card", "CARD_PAYMENT", "2025-05-09", "200.50", "BLUE BOOKS MUMBAI"),
    txn("card", "FEE", "2025-05-20", "3000", "ANNUAL MEMBERSHIP FEE"),
    txn("card", "FEE", "2025-05-20", "540", "GST/IGST@18%"),
    txn("card", "FEE", "2025-05-21", "100", "FOREX MARKUP"),
    txn("card", "FEE", "2025-05-22", "50", "FINANCE CHARGES"),
    txn("card", "FEE", "2025-05-23", "7", "GST"),
    txn("card", "FEE", "2025-05-24", "20", "FUEL SURCHARGE"),
    txn("card", "CARD_PAYMENT", "2025-05-25", "20", "CONSOLIDATED FSW FOR MAY 2025"),
    txn("card", "CARD_PAYMENT", "2025-05-26", "150", "CASHBACK CREDIT"),
    txn("card", "CARD_PAYMENT", "2025-06-05", "5000", "PAYMENT RECEIVED. THANK YOU"),
    txn("card", "WITHDRAWAL", "2025-04-30", "640", "Balance adjustment", { raw: { adjustment: true } }),
    // another card's and a bank's rows are no part of it
    txn("card2", "CARD_SPEND", "2025-05-05", "777", "BLUE CAFE MUMBAI"),
    txn("bank", "WITHDRAWAL", "2025-05-06", "333", "UPI-BLUE CAFE-BLUECAFE@SOMEBANK-ABCD0000001-000000000001-UPI"),
  ];
  it("is Spending's items for the account, each in one line: the lines add up to what Spending counts for the card, to the paisa", () => {
    const { card, spent } = read(rows());
    const money = cardMoney(card, ...ALL);
    const ofCard = spent.items.filter((i) => i.accountId === "card");
    expect(ofCard.length).toBeGreaterThan(0);
    const lines = moneyLines(money);
    expect(lines.reduce((s, l) => s.plus(l.line.inr), D(0)).toFixed()).toBe(spendTotal(ofCard, ...ALL).toFixed());
    expect(money.total.toFixed()).toBe(spendTotal(ofCard, ...ALL).toFixed());
    expect(lines.reduce((n, l) => n + l.line.count, 0)).toBe(ofCard.length);
    // and every card's lines together with every other account's items are all of Spending
    const cards = readCards({ accounts, batches: [], transactions: rows(), spent });
    expect(cards.map((c) => c.account.id)).toEqual(["card", "card2"]);
    // any days: a month, a day with nothing
    for (const [from, to] of [["2025-05-01", "2025-05-31"], ["2025-05-20", "2025-05-20"], ["2024-01-01", "2024-01-31"]] as const) {
      expect(moneyLines(cardMoney(card, from, to)).reduce((s, l) => s.plus(l.line.inr), D(0)).toFixed()).toBe(spendTotal(ofCard, from, to).toFixed());
    }
  });
  it("purchases less refunds, charges by kind, charges waived, cashback, a payment by someone else and what no statement shows", () => {
    const money = cardMoney(read(rows()).card, ...ALL);
    expect(Object.fromEntries(moneyLines(money).map((l) => [l.kind, l.line.inr.toFixed()]))).toEqual({
      purchases: "10200.5",
      refunds: "-200.5",
      membership: "3540",
      forex: "100",
      interest: "50",
      tax: "7",
      other: "20",
      waived: "-20",
      given: "-150",
      paidForYou: "-5000",
      unseen: "640",
      rest: "0",
    });
    expect([money.spent.toFixed(), money.charged.toFixed(), money.purchases.count, money.refunds.count]).toEqual(["10000", "3717", 2, 1]);
  });
  it("what is to be reimbursed makes no difference: the card's lines are the same", () => {
    const plain = cardMoney(read(rows()).card, ...ALL);
    const marked = read(rows(), [], { claims: { BLUEAIRLINES: "all" } });
    expect(marked.spent.items.some((i) => i.claim)).toBe(true);
    expect(moneyLines(cardMoney(marked.card, ...ALL)).map((l) => l.line.inr.toFixed())).toEqual(moneyLines(plain).map((l) => l.line.inr.toFixed()));
  });
});

describe("a card's return in rupees", () => {
  it("is cashback and reward credits less charges net of those waived, each per ₹100 spent; points are no part of it", () => {
    const transactions = [
      txn("card", "CARD_SPEND", "2025-05-03", "20000", "BLUE AIRLINES MUMBAI", { raw: { "Reward Points": "400" } }),
      txn("card", "FEE", "2025-05-20", "500", "ANNUAL MEMBERSHIP FEE"),
      txn("card", "FEE", "2025-05-24", "20", "FUEL SURCHARGE"),
      txn("card", "CARD_PAYMENT", "2025-05-25", "20", "FUEL SURCHARGE WAIVER"),
      txn("card", "CARD_PAYMENT", "2025-05-26", "300", "CASHBACK CREDIT"),
    ];
    const { card } = read(transactions, [batch("b1", "card", { date: "2025-05-31", rewards: [{ programme: "Sample Points", unit: "points", earned: D(400), closing: D(400) }] })]);
    const ret = cardReturn(card, cardMoney(card, ...ALL), ...ALL);
    expect([ret.spent, ret.credits, ret.printed, ret.back, ret.cost, ret.net].map(fixed)).toEqual(["20000", "300", "0", "300", "500", "-200"]);
    expect([ret.per100!.back, ret.per100!.cost, ret.per100!.net].map(fixed)).toEqual(["1.5", "2.5", "-1"]);
  });
  it("counts earnings a statement prints in rupees, of the statements dated in the days; nothing per ₹100 when nothing was spent", () => {
    const facts = (date: string, earned: number): CardFacts => ({ date, rewards: [{ programme: "Sample Pay balance", unit: "money", earned: D(earned), redeemed: D(earned) }] });
    const { card } = read([txn("card", "CARD_SPEND", "2025-05-03", "10000", "BLUE BOOKS MUMBAI")], [batch("b1", "card", facts("2025-05-31", 250)), batch("b2", "card", facts("2025-06-30", 75))]);
    const may = cardReturn(card, cardMoney(card, "2025-05-01", "2025-05-31"), "2025-05-01", "2025-05-31");
    expect([may.printed, may.back, may.net, may.per100!.back].map(fixed)).toEqual(["250", "250", "250", "2.5"]);
    expect(may.printedOn).toBe(1);
    const june = cardReturn(card, cardMoney(card, "2025-06-01", "2025-06-30"), "2025-06-01", "2025-06-30");
    expect([fixed(june.printed), june.per100]).toEqual(["75", null]);
  });
});

describe("a card's points", () => {
  const programme = "Sample Points";
  const march: CardFacts = {
    date: "2025-03-14",
    rewards: [{ programme, unit: "points", opening: D(1000), earned: D(520), redeemed: D(200), adjusted: D(20), closing: D(1300), expiring: D(40), bonus: [{ label: "Sample_Bonus", points: D(400) }, { label: "Milestone", points: D(1) }], bonusTotal: D(401) }],
  };
  const april: CardFacts = { date: "2025-04-14", rewards: [{ programme, unit: "points", opening: D(1300), earned: D(300), redeemed: D(0), adjusted: D(0), closing: D(1600), expiring: D(0), earnedInAll: D(9000), bonus: [{ label: "Sample_Bonus", points: D(100) }] }] };
  const may: CardFacts = { date: "2025-05-14", rewards: [{ programme, unit: "points", bonus: [{ label: "Sample_Bonus", points: D(50) }], bonusTotal: D(50) }] };
  const transactions = () => [
    withPoints("CARD_SPEND", "2025-03-01", "5000", "BLUE AIRLINES MUMBAI", "150", "b-mar"),
    withPoints("CARD_PAYMENT", "2025-03-05", "1000", "BLUE AIRLINES MUMBAI", "- 31", "b-mar"),
    withPoints("CARD_SPEND", "2025-03-20", "4000", "BLUE BOOKS MUMBAI", "+ 120", "b-apr"),
    withPoints("CARD_SPEND", "2025-04-02", "900", "BLUE FUELS MUMBAI", "0", "b-apr"),
    withPoints("CARD_SPEND", "2025-05-02", "2000", "BLUE BOOKS MUMBAI", "60", "b-may"),
  ];
  const batches = () => [batch("b-mar", "card", march), batch("b-apr", "card", april), batch("b-may", "card", may)];

  it("adds up what the statements dated in the days print: earned, redeemed, adjusted, the latest balance and its day, what will lapse, earned in all", () => {
    const [p, ...rest] = cardPoints(read(transactions(), batches()).card, "2025-03-01", "2025-04-30");
    expect(rest).toEqual([]);
    expect([p!.name, p!.unit, p!.balanceOnly, p!.statements.length]).toEqual([programme, "points", false, 2]);
    expect([p!.earned, p!.redeemed, p!.adjusted].map(fixed)).toEqual(["820", "200", "20"]);
    expect([fixed(p!.balance!.value), p!.balance!.on, p!.balance!.dayPrinted]).toEqual(["1600", "2025-04-14", false]);
    expect([fixed(p!.expiring!.value), fixed(p!.earnedInAll!.value), p!.earnedInAll!.date]).toEqual(["0", "9000", "2025-04-14"]);
    // only March: its own
    const [m] = cardPoints(read(transactions(), batches()).card, "2025-03-01", "2025-03-31");
    expect([fixed(m!.earned), fixed(m!.balance!.value), fixed(m!.expiring!.value), m!.earnedInAll]).toEqual(["520", "1300", "40", null]);
  });
  it("splits what was earned into the points beside the statement's transactions and the bonus by the issuer's own label, and says on how many statements they add up to the earned figure", () => {
    const [p] = cardPoints(read(transactions(), batches()).card, "2025-03-01", "2025-04-30");
    // March: 150 − 31 beside its transactions + 401 bonus = 520, as printed. April: 120 + 0 + 100 = 220 against 300 printed
    expect(p!.statements.map((s) => [s.statement.date, fixed(s.beside), fixed(s.bonus), fixed(s.earned), s.agrees, fixed(s.difference)])).toEqual([
      ["2025-03-14", "119", "401", "520", true, "0"],
      ["2025-04-14", "120", "100", "300", false, "-80"],
    ]);
    expect([p!.checked, p!.agree, fixed(p!.beside), fixed(p!.bonus)]).toEqual([2, 1, "239", "501"]);
    expect(p!.bonusByLabel.map((b) => [b.label, b.points.toFixed()])).toEqual([["Sample_Bonus", "500"], ["Milestone", "1"]]);
    expect(p!.besideTxnIds).toHaveLength(4);
  });
  it("a statement that prints no earned figure but a programme table's total: that total is what it says was earned, named as such, and nothing is set against it", () => {
    const [p] = cardPoints(read(transactions(), batches()).card, "2025-05-01", "2025-05-31");
    const s = p!.statements[0]!;
    expect([fixed(s.earned), s.earnedFrom, s.agrees, fixed(s.beside), fixed(s.bonus), s.closing]).toEqual(["50", "table", null, "60", "50", null]);
    expect([fixed(p!.earned), p!.earnedFromTable, p!.checked, p!.balance]).toEqual(["50", 1, 0, null]);
  });
  it("a transaction that came by another way is of the statement whose printed period holds its day", () => {
    const byHand = withPoints("CARD_SPEND", "2025-03-10", "100", "BLUE CAFE MUMBAI", "3", null);
    const { card } = read([...transactions(), byHand], [batch("b-mar", "card", march, { params: { card: cardFactsParam(march), ...covers("2025-02-15", "2025-03-14") } }), batch("b-apr", "card", april)]);
    expect(card.statementOf.get(byHand.id)).toBe("2025-03-14");
    expect(fixed(cardPoints(card, "2025-03-01", "2025-03-31")[0]!.statements[0]!.beside)).toBe("122");
  });
  it("a programme no statement prints an earned figure for is a balance that moved, never earnings", () => {
    const edge = (date: string, closing: number, balanceOn?: string): CardFacts => ({ date, rewards: [{ programme: "Sample Edge", unit: "points", closing: D(closing), ...(balanceOn ? { balanceOn } : {}) }] });
    const { card } = read(
      [txn("card", "CARD_SPEND", "2025-03-01", "5000", "BLUE AIRLINES MUMBAI")],
      [batch("b1", "card", edge("2025-02-14", 1000)), batch("b2", "card", edge("2025-03-14", 1400, "2025-03-10")), batch("b3", "card", edge("2025-04-14", 900, "2025-04-11"))],
    );
    const [p] = cardPoints(card, "2025-03-01", "2025-04-30");
    expect([p!.balanceOnly, p!.earned, p!.beside, p!.bonus, p!.checked]).toEqual([true, null, null, null, 0]);
    expect(p!.statements.map((s) => [s.balanceOn, s.balanceDayPrinted, fixed(s.closing), fixed(s.moved)])).toEqual([
      ["2025-03-10", true, "1400", "400"],
      ["2025-04-11", true, "900", "-500"],
    ]);
    // over these statements: from the balance before the first of them to the latest
    expect([fixed(p!.moved!.by), p!.moved!.since, fixed(p!.balance!.value), p!.balance!.on]).toEqual(["-100", "2025-02-14", "900", "2025-04-11"]);
    expect(card.prints).toBe("balance");
    // with no statement before the first, nothing is known of how it moved before
    const first = cardPoints(card, "2025-02-01", "2025-02-28")[0]!;
    expect([fixed(first.moved!.by), first.statements[0]!.moved]).toEqual(["0", null]);
  });
  it("where a statement says its earned figure is for other days, the transactions of those days are what is set beside it", () => {
    const partner: CardFacts = { date: "2025-04-14", rewards: [{ programme: "Sample Partner Points", unit: "points", earned: D(150), closing: D(150), earnedOver: { from: "2025-03-01", to: "2025-03-31" } }] };
    const { card } = read(
      [withPoints("CARD_SPEND", "2025-03-01", "5000", "BLUE AIRLINES MUMBAI", "150", "b-mar"), withPoints("CARD_SPEND", "2025-04-02", "900", "BLUE BOOKS MUMBAI", "27", "b-apr")],
      [batch("b-mar", "card", { date: "2025-03-14" }), batch("b-apr", "card", partner)],
    );
    const [blank, s] = cardPoints(card, ...ALL)[0]!.statements;
    expect([s!.earnedOver, fixed(s!.beside), s!.agrees]).toEqual([{ from: "2025-03-01", to: "2025-03-31" }, "150", true]);
    expect([blank!.statement.date, blank!.printed]).toEqual(["2025-03-14", false]);
  });
  it("a statement that prints nothing for a programme stays listed, blank, and is counted: it never lowers a total unseen", () => {
    // April's figures were not read (or it printed none): the statement is there all the same
    const quiet: CardFacts = { date: "2025-04-14", product: "Sample Gold Card" };
    const { card } = read(transactions(), [batch("b-mar", "card", march), batch("b-apr", "card", quiet), batch("b-may", "card", may)]);
    const [p, ...rest] = cardPoints(card, "2025-03-01", "2025-05-31");
    expect(rest).toEqual([]);
    expect(p!.statements.map((s) => [s.statement.date, s.printed, fixed(s.earned), fixed(s.closing)])).toEqual([
      ["2025-03-14", true, "520", "1300"],
      ["2025-04-14", false, null, null],
      ["2025-05-14", true, "50", null],
    ]);
    expect([p!.printedOn, p!.statements.length, fixed(p!.earned), p!.span]).toEqual([2, 3, "570", { from: "2025-03-14", to: "2025-05-14" }]);
    // days in which no statement prints it, though the card's other statements do: the programme is still named, with nothing
    const [april] = cardPoints(card, "2025-04-01", "2025-04-30");
    expect([april!.name, april!.printedOn, april!.statements.length, april!.earned, april!.balance, april!.span]).toEqual([programme, 0, 1, null, null, { from: "2025-03-14", to: "2025-05-14" }]);
    // and days with no statement at all have no programme to show
    expect(cardPoints(card, "2025-06-01", "2025-06-30")).toEqual([]);
  });
  it("the bonus is the total the table prints; its lines are kept exactly as printed, and added up only where no total is printed", () => {
    // a correction printed without a sign: the lines add up to 160, the table says 80
    const corrected: CardFacts = { date: "2025-03-14", rewards: [{ programme, unit: "points", earned: D(199), bonus: [{ label: "Sample_Bonus", points: D(120) }, { label: "Sample_Bonus Reversal", points: D(40) }], bonusTotal: D(80) }] };
    const noTotal: CardFacts = { date: "2025-04-14", rewards: [{ programme, unit: "points", bonus: [{ label: "Sample_Bonus", points: D(100) }, { label: "Milestone", points: D(1) }] }] };
    const { card } = read(transactions(), [batch("b-mar", "card", corrected), batch("b-apr", "card", noTotal)]);
    const [p] = cardPoints(card, ...ALL);
    expect(p!.statements.map((s) => [fixed(s.bonus), s.bonusFrom, s.bonusLinesDiffer, s.bonusLines.map((b) => `${b.label} ${b.points.toFixed()}`), fixed(s.earned), s.earnedFrom, s.agrees])).toEqual([
      // 119 beside the transactions + 80 = 199
      ["80", "total", true, ["Sample_Bonus 120", "Sample_Bonus Reversal 40"], "199", "earned", true],
      // lines and no total: the lines added up are the bonus, and nothing is said to have been earned
      ["101", "lines", false, ["Sample_Bonus 100", "Milestone 1"], null, null, null],
    ]);
    expect([fixed(p!.bonus), p!.bonusFromLines, p!.bonusLinesDiffer, fixed(p!.earned)]).toEqual(["181", 1, 1, "199"]);
    expect(p!.bonusByLabel.map((b) => [b.label, b.points.toFixed()])).toEqual([["Sample_Bonus", "220"], ["Sample_Bonus Reversal", "40"], ["Milestone", "1"]]);
  });
  it("a partner's programme whose statement prints only its bonus table, for other days: the table's total is what was earned, and nothing is set against it", () => {
    const partner = (date: string, total: number, from: string, to: string): CardFacts => ({ date, rewards: [{ programme: "Sample Partner Points", unit: "points", bonus: [{ label: "Partner_Base", points: D(total) }], bonusTotal: D(total), earnedOver: { from, to } }] });
    const { card } = read(transactions(), [batch("b-apr", "card", partner("2025-04-14", 300, "2025-03-01", "2025-03-31")), batch("b-may", "card", partner("2025-05-14", 90, "2025-04-01", "2025-04-30"))]);
    const [p] = cardPoints(card, ...ALL);
    expect([p!.balanceOnly, fixed(p!.earned), p!.earnedFromTable, p!.checked, p!.balance]).toEqual([false, "390", 2, 0, null]);
    expect(p!.statements.map((s) => [s.earnedFrom, s.earnedOver?.from, fixed(s.beside)])).toEqual([["table", "2025-03-01", "239"], ["table", "2025-04-01", "0"]]);
  });
  it("a statement with two programmes: the points beside its transactions cannot be told apart, so they are set against neither", () => {
    const two: CardFacts = { date: "2025-03-14", rewards: [{ programme: "Sample Points", unit: "points", earned: D(150) }, { programme: "Sample Miles", unit: "points", earned: D(10) }] };
    const { card } = read([withPoints("CARD_SPEND", "2025-03-01", "5000", "BLUE AIRLINES MUMBAI", "150", "b-mar")], [batch("b-mar", "card", two)]);
    expect(cardPoints(card, ...ALL).map((p) => [p.name, p.statements[0]!.beside, p.checked])).toEqual([["Sample Miles", null, 0], ["Sample Points", null, 0]]);
    expect(cardEarning(card, ...ALL)!.programme).toBeNull();
  });
});

describe("where a card earned", () => {
  const facts = (date: string): CardFacts => ({ date, rewards: [{ programme: "Sample Points", unit: "points", earned: D(1) }] });
  const transactions = () => [
    withPoints("CARD_SPEND", "2025-03-01", "5000", "BLUE AIRLINES MUMBAI", "150", "b-mar"),
    withPoints("CARD_PAYMENT", "2025-03-05", "1000", "BLUE AIRLINES MUMBAI", "-30", "b-mar"),
    withPoints("CARD_SPEND", "2025-03-08", "2000", "BLUE BOOKS MUMBAI", "20", "b-mar"),
    withPoints("CARD_SPEND", "2025-03-09", "900", "BLUE FUELS MUMBAI", "0", "b-mar"),
    withPoints("CARD_SPEND", "2025-03-10", "600", "BLUE POWER MUMBAI", null, "b-mar"),
    txn("card", "FEE", "2025-03-11", "500", "ANNUAL MEMBERSHIP FEE", { importBatchId: "b-mar" }),
    // a statement in a layout that prints no points beside anything: its purchases say nothing of what earns
    withPoints("CARD_SPEND", "2025-04-02", "7000", "BLUE AIRLINES MUMBAI", null, "b-apr"),
  ];
  const batches = () => [batch("b-mar", "card", facts("2025-03-14")), batch("b-apr", "card", facts("2025-04-14"))];

  it("by payee and by category: what was spent, the points beside it and the points per ₹100, a refund's taken off", () => {
    const { card, spent } = read(transactions(), batches());
    const e = cardEarning(card, ...ALL)!;
    const name = (key: string) => spent.parties.get(key)!.name;
    expect(e.byParty.map((l) => [name(l.key), l.spent.toFixed(), l.points.toFixed(), fixed(l.per100), l.count])).toEqual([
      ["BLUE AIRLINES", "4000", "120", "3", 2],
      ["BLUE BOOKS", "2000", "20", "1", 1],
      ["BLUE FUELS", "900", "0", "0", 1],
      ["BLUE POWER", "600", "0", "0", 1],
    ]);
    expect([e.total.spent.toFixed(), e.total.points.toFixed(), e.total.count, e.programme]).toEqual(["7500", "140", 5, { name: "Sample Points", unit: "points" }]);
    expect(e.byCategory.reduce((s, l) => s.plus(l.points), D(0)).toFixed()).toBe("140");
    expect(e.byCategory.reduce((s, l) => s.plus(l.spent), D(0)).toFixed()).toBe("7500");
    expect(e.byCategory[0]!.key).toBe("travel");
  });
  it("purchases that earned none are counted only among statements whose transactions carry points at all", () => {
    const e = cardEarning(read(transactions(), batches()).card, ...ALL)!;
    // the fuel (a zero printed) and the power bill (nothing printed), never April's purchase, a fee or a refund
    expect([e.none.count, e.none.spent.toFixed(), e.none.txnIds.length]).toEqual([2, "1500", 2]);
    expect(e.none.byCategory.reduce((n, l) => n + l.count, 0)).toBe(2);
    // by the days asked for
    expect(cardEarning(read(transactions(), batches()).card, "2025-04-01", "2025-04-30")).toBeNull();
    expect(cardEarning(read(transactions(), batches()).card, "2025-03-09", "2025-03-10")!.total.points.toFixed()).toBe("0");
  });
  it("points beside a transaction that is no spending are named apart, not lost", () => {
    const paid = txn("bank", "WITHDRAWAL", "2025-03-12", "300", "CARD CO BILL");
    const into = withPoints("CARD_PAYMENT", "2025-03-12", "300", "PAYMENT RECEIVED", "5", "b-mar");
    const { card } = read([...transactions(), paid, into], batches(), { links: [{ outTxnId: paid.id, inTxnId: into.id }] });
    const e = cardEarning(card, ...ALL)!;
    expect([e.outside.points.toFixed(), e.outside.count, e.total.points.toFixed()]).toEqual(["5", 1, "140"]);
  });
});

describe("what a card's statements print", () => {
  const spend = (points: string | null, b: string | null = "b1") => withPoints("CARD_SPEND", "2025-03-01", "5000", "BLUE AIRLINES MUMBAI", points, b);
  const state = (facts: CardFacts | null, points: string | null = null, batches?: ImportBatch[]): CardRead["prints"] => read([spend(points, facts || batches ? "b1" : null)], batches ?? (facts ? [batch("b1", "card", facts)] : [])).card.prints;
  it("is one of: points beside each purchase, a summary only, a balance only, nothing, not read yet, or no statement at all", () => {
    expect(state({ date: "2025-03-14", rewards: [{ unit: "points", earned: D(150) }] }, "150")).toBe("rows");
    expect(state({ date: "2025-03-14", rewards: [{ unit: "points", earned: D(150) }] })).toBe("summary");
    expect(state({ date: "2025-03-14", given: [{ kind: "cashback", amount: D(40) }] })).toBe("summary");
    expect(state({ date: "2025-03-14", rewards: [{ unit: "points", closing: D(900), balanceOn: "2025-03-10" }] })).toBe("balance");
    expect(state({ date: "2025-03-14", product: "Sample Card" })).toBe("nothing");
    expect(state(null, null, [batch("b1", "card", null)])).toBe("notRead");
    expect(state(null)).toBe("noStatements");
  });
  it("names the card as its statements printed it, each name with the statement days it ran from and to", () => {
    const { card } = read([spend(null)], [
      batch("b1", "card", { date: "2025-01-14", product: "Sample Gold Card" }),
      batch("b2", "card", { date: "2025-02-14", product: "Sample Gold Card" }),
      batch("b3", "card", { date: "2025-03-14" }),
      batch("b4", "card", { date: "2025-04-14", product: "Sample Platinum Card" }),
    ]);
    expect(card.products).toEqual([
      { product: "Sample Gold Card", from: "2025-01-14", to: "2025-02-14" },
      { product: "Sample Platinum Card", from: "2025-04-14", to: "2025-04-14" },
    ]);
    expect(card.first).toBe("2025-01-14");
  });
});

describe("what the statements say the card gave", () => {
  it("is added up over the statements dated in the days, beside the latest figure since the card was issued; one view holds it all", () => {
    const facts = (date: string, cashback: number, inAll: number): CardFacts => ({ date, given: [{ kind: "cashback", amount: D(cashback), inAll: D(inAll) }, { kind: "fuelWaiver", amount: D(10) }] });
    const { card } = read([txn("card", "CARD_PAYMENT", "2025-03-20", "40", "CASHBACK CREDIT")], [batch("b1", "card", facts("2025-03-14", 40, 400)), batch("b2", "card", facts("2025-04-14", 60, 460)), batch("b3", "card", facts("2025-05-14", 5, 465))]);
    expect(cardGiven(card, "2025-03-01", "2025-04-30").map((g) => [g.kind, g.amount.toFixed(), g.statements, fixed(g.inAll?.value), g.inAll?.date])).toEqual([
      ["cashback", "100", 2, "460", "2025-04-14"],
      ["fuelWaiver", "20", 2, null, undefined],
    ]);
    const view = cardOver(card, "2025-03-01", "2025-04-30");
    expect([view.statements.length, view.given.length, view.points, view.earning, view.ret.credits.toFixed()]).toEqual([2, 2, [], null, "40"]);
  });
});

describe("what a card earned by its issuer's published rule", () => {
  const source = { title: "Sample terms", url: "https://example.invalid/terms", checked: "2025-06-01" };
  const RULES: CardRule[] = [
    {
      issuer: "Card Co",
      names: ["Sample Gold Card"],
      programme: "Sample Points",
      source,
      rules: [
        { to: "2025-03-31", base: { points: 1, per: 50 }, classes: { fuel: { points: 5, per: 100, capAMonth: 60 }, insurance: null, utilities: null }, overseasTimes: 3 },
        { from: "2025-04-01", base: { points: 1, per: 40 }, classes: { fuel: null, insurance: null, utilities: null } },
      ],
    },
    { issuer: "Card Co", names: ["Sample Platinum Card"], programme: "Sample Miles", source, rules: [{ from: "2025-05-01", base: { points: 2, per: 100 } }] },
  ];
  const named = (id: string, date: string, product: string | null = "Sample Gold Card", o: Partial<CardFacts> = {}) => batch(id, "card", { date, ...(product ? { product } : {}), ...o });
  const buy = (day: string, amount: string, narration: string, b: string | null = "b-mar", o: Partial<Transaction> = {}) => txn("card", "CARD_SPEND", day, amount, narration, { importBatchId: b, ...o });
  const march = () => [
    buy("2025-03-01", "5049", "BLUE AIRLINES MUMBAI"),
    txn("card", "CARD_PAYMENT", "2025-03-05", "1030", "BLUE AIRLINES MUMBAI", { importBatchId: "b-mar" }),
    buy("2025-03-06", "49", "BLUE BOOKS MUMBAI"),
    buy("2025-03-07", "3000", "BLUE INSURANCE MUMBAI"),
    buy("2025-03-08", "1200", "BLUE ELECTRICITY BOARD"),
    buy("2025-03-09", "999", "BLUE BROADBAND MUMBAI"),
    buy("2025-03-10", "2000", "BLUE HOTELS LONDON", "b-mar", { raw: { "Foreign Spending": "19.00" } }),
    txn("card", "FEE", "2025-03-11", "500", "ANNUAL MEMBERSHIP FEE", { importBatchId: "b-mar" }),
  ];
  const worked = (transactions: Transaction[], batches: ImportBatch[], days: readonly [string, string] = ALL) => {
    const { card, spent } = read(transactions, batches);
    return { card, spent, out: cardWorked(card, ...days, RULES) };
  };

  it("gives each purchase the points for every whole lot of rupees in it, counted on its own; a refund takes off what it would have earned", () => {
    const { out, spent } = worked(march(), [named("b-mar", "2025-03-14")]);
    expect(out.length).toBe(1);
    const w = out[0]!;
    const name = (key: string) => spent.parties.get(key)!.name;
    expect(Object.fromEntries(w.byParty.map((l) => [name(l.key), [l.spent.toFixed(), l.points.toFixed(), l.count]]))).toEqual({
      // 5,049 is a hundred whole fifties; the 1,030 back takes off twenty
      "BLUE AIRLINES": ["4019", "80", 2],
      "BLUE BOOKS": ["49", "0", 1],
      "BLUE INSURANCE": ["3000", "0", 1],
      "BLUE ELECTRICITY BOARD": ["1200", "0", 1],
      "BLUE BROADBAND": ["999", "19", 1],
      // forty fifties, three times over for a purchase in another currency
      "BLUE HOTELS": ["2000", "120", 1],
    });
    expect([w.programme, w.statements, w.total.spent.toFixed(), w.total.points.toFixed(), w.total.count]).toEqual(["Sample Points", 1, "11267", "219", 7]);
    expect(w.rules).toEqual([RULES[0]]);
    expect([w.overseas.count, w.overseas.spent.toFixed(), w.overseas.points.toFixed()]).toEqual([1, "2000", "120"]);
  });
  it("names the purchases the rule gives nothing for, by why: a class the issuer gives none for, or a purchase too small for one point", () => {
    const w = worked(march(), [named("b-mar", "2025-03-14")]).out[0]!;
    expect(Object.fromEntries(w.none.byWhy.map((n) => [n.why, [n.spent.toFixed(), n.count]]))).toEqual({ insurance: ["3000", 1], utilities: ["1200", 1], small: ["49", 1] });
    expect([w.none.count, w.none.spent.toFixed()]).toEqual([3, "4249"]);
  });
  it("adds up to the card's purchases less refunds, as Spending counts them", () => {
    const { card, out } = worked(march(), [named("b-mar", "2025-03-14")]);
    expect(out[0]!.total.spent.toFixed()).toBe(cardMoney(card, ...ALL).spent.toFixed());
    expect(out[0]!.byCategory.reduce((s, l) => s.plus(l.points), D(0)).toFixed()).toBe("219");
  });
  it("a class with its own rate earns at it, up to its limit for the calendar month, whichever of the month's days are asked for", () => {
    const fuel = [buy("2025-03-02", "850", "BLUE FILLING STATION"), buy("2025-03-12", "700", "BLUE FILLING STATION"), buy("2025-03-20", "400", "BLUE FILLING STATION")];
    const batches = [named("b-mar", "2025-03-14")];
    // 40, then 20 of 35 (the limit is 60), then none
    const w = worked(fuel, batches).out[0]!;
    expect([w.total.points.toFixed(), w.capped.count]).toEqual(["60", 2]);
    expect(worked(fuel, batches, ["2025-03-10", "2025-03-31"]).out[0]!.total.points.toFixed()).toBe("20");
    expect(worked(fuel, batches, ["2025-03-15", "2025-03-31"]).out[0]!.total.points.toFixed()).toBe("0");
  });
  it("a purchase is under the rule of its own day: a rule that changed gives the later purchases the later rate", () => {
    const txns = [buy("2025-03-30", "400", "BLUE BOOKS MUMBAI", "b-apr"), buy("2025-04-02", "400", "BLUE BOOKS MUMBAI", "b-apr"), buy("2025-04-03", "500", "BLUE FILLING STATION", "b-apr")];
    const w = worked(txns, [named("b-apr", "2025-04-14")]).out[0]!;
    // eight, then ten; fuel earns nothing from April
    expect([w.total.points.toFixed(), w.none.byWhy.map((n) => n.why)]).toEqual(["18", ["fuel"]]);
  });
  it("is never made where a statement prints what was earned, beside its purchases or in a summary: what is printed is what happened", () => {
    const rows = [withPoints("CARD_SPEND", "2025-03-01", "5000", "BLUE AIRLINES MUMBAI", "150", "b-mar")];
    expect(worked(rows, [named("b-mar", "2025-03-14")]).out).toEqual([]);
    expect(worked(march(), [named("b-mar", "2025-03-14", "Sample Gold Card", { rewards: [{ unit: "points", earned: D(90) }] })]).out).toEqual([]);
    expect(worked(march(), [named("b-mar", "2025-03-14", "Sample Gold Card", { given: [{ kind: "cashback", amount: D(40) }] })]).out).toEqual([]);
    // a balance alone says nothing of what was earned: the rule is used, beside it
    const { card, out } = worked(march(), [named("b-mar", "2025-03-14", "Sample Gold Card", { rewards: [{ unit: "points", closing: D(900) }] })]);
    expect([card.prints, out[0]!.total.points.toFixed()]).toEqual(["balance", "219"]);
  });
  it("is made only of statements that name a card there is a rule for: another card, or no name, is left alone", () => {
    expect(worked(march(), [named("b-mar", "2025-03-14", "Sample Silver Card")]).out).toEqual([]);
    expect(worked(march(), [named("b-mar", "2025-03-14", null)]).out).toEqual([]);
    expect(cardRules(read(march(), [named("b-mar", "2025-03-14", "Sample Silver Card")]).card, RULES)).toEqual([]);
    // a purchase that is of no statement has no card named for it
    expect(worked([buy("2025-03-01", "5000", "BLUE AIRLINES MUMBAI", null)], [named("b-mar", "2025-03-14")]).out).toEqual([]);
  });
  it("a card whose name changed is worked out under each name's rule, a programme at a time; days before a rule begins have none", () => {
    const txns = [buy("2025-03-01", "5000", "BLUE AIRLINES MUMBAI", "b-mar"), buy("2025-04-20", "5000", "BLUE AIRLINES MUMBAI", "b-may"), buy("2025-05-02", "5000", "BLUE AIRLINES MUMBAI", "b-may")];
    const { card, out } = worked(txns, [named("b-mar", "2025-03-14"), named("b-may", "2025-05-14", "Sample Platinum Card")]);
    expect(out.map((w) => [w.programme, w.statements, w.total.points.toFixed(), w.total.count, w.rules.map((r) => r.names[0])])).toEqual([
      ["Sample Points", 1, "100", 1, ["Sample Gold Card"]],
      // the purchase of 20 April is before the Platinum rule's first day
      ["Sample Miles", 1, "100", 1, ["Sample Platinum Card"]],
    ]);
    expect(cardRules(card, RULES).map((r) => r.programme)).toEqual(["Sample Points", "Sample Miles"]);
    expect(cardOver(card, ...ALL, RULES).worked.length).toBe(2);
    expect(cardOver(card, "2025-03-01", "2025-03-31", RULES).worked.map((w) => w.programme)).toEqual(["Sample Points"]);
  });
});
