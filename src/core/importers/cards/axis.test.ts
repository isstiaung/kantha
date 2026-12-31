// Axis Bank credit card statements. Fixtures are synthetic (scripts/fixtures/axis-card-pdf.mjs).
import { describe, expect, it } from "vitest";
import { fixtureInput } from "@/core/importers/readerFixtures";
import { primePdfPages } from "@/core/importers/bespoke/helpers";
import { detectAll } from "@/core/importers/bespoke/registry";
import type { ParseInput } from "@/core/importers/bespoke/types";
import { isUnreadNote } from "@/core/importers/folder";
import type { PdfPage } from "@/core/importers/pdf/extract";
import { D } from "@/core/model/decimal";
import { balanceContinuity, openingBalanceFromRows } from "@/core/importers/toTransactions";
import { cardFactsParam } from "./facts";
import { axisCardStatement, isAxisCardStatementText } from "./axis";

const INR = { accountCurrency: "INR" };
const view = (r: { tradeDate: string; type: string; amount: { toFixed(n: number): string }; balance?: { toFixed(n: number): string }; narration?: string }) => [r.tradeDate, r.type, r.amount.toFixed(2), r.balance?.toFixed(2), r.narration];

/** A statement as pieces of text at their places, one page: [y, [x, text], …] per line. */
function typed(name: string, lines: [number, ...[number, string][]][]): ParseInput {
  const page: PdfPage = { pageNumber: 1, width: 612, height: 1100, items: lines.flatMap(([y, ...pieces]) => pieces.map(([x, str]) => ({ str, x, y, width: str.length * 3.5, fontSize: 7 }))) };
  const input: ParseInput = { filename: `${name}.pdf`, bytes: new TextEncoder().encode(name) };
  primePdfPages(input, [page]);
  return input;
}

/** The head of a statement made on 11/06/2024, with the seven figures given. */
const headOf = (figures: [number, string][]): [number, ...[number, string][]][] => [
  [60, [291, "SAMPLE CREDIT CARD STATEMENT"]],
  [224, [45, "Total Payment Due"], [144, "Minimum Payment Due"], [265, "Statement Period"], [376, "Payment Due Date"], [472, "Statement Generation Date"]],
  [237, [58, "700.00"], [100, "Dr"], [168, "100.00"], [203, "Dr"], [253, "12/05/2024 - 11/06/2024"], [390, "01/07/2024"], [507, "11/06/2024"]],
  [253, [43, "Credit Card Number"], [168, "Credit Limit"], [257, "Available Credit Limit"], [372, "Available Cash Limit"]],
  [264, [47, "4000 00XX XXXX 3001"], [169, "60,000.00"], [282, "59,300.00"], [390, "12,000.00"]],
  [280, [34, "Previous Balance - Payments - Credits + Purchase + Cash Advance + Other Debit&Charges =Total Payment Due"], [479, "Making only the minimum payment every"]],
  [294, ...figures, [474, "stretching over years with consequent interest"]],
  [307, [266, "Account Summary"]],
  [319, [50, "DATE"], [180, "TRANSACTION DETAILS"], [383, "MERCHANT CATEGORY"], [512, "AMOUNT (Rs.)"]],
  [329, [86, "Card No:"], [122, "4000 00XX XXXX 3001"], [260, "Name"], [287, "A B SAMPLE"]],
  [700, [70, "Your cheque should be payable to Axis Bank Card No.4000 00XX XXXX 3001 ."]],
];

type TypedLine = [number, ...[number, string][]];
/** A statement with nothing owed and no lines, made on 11/06/2024, and these lines under its end. */
const quietOf = (name: string, under: TypedLine[]) => typed(name, [...headOf([[44, "0.00"], [113, "0.00"], [167, "0.00"], [207, "0.00"], [270, "0.00"], [340, "0.00"], [402, "0.00"]]), [343, [248, "**** End of Statement ****"]], ...under]);
/** The rewards box in its earlier shape, the bank's address to its right: its headings, then what is under them. */
const boxOf = (...under: [number, string][]): TypedLine[] => [
  [739, [41, "eDGE REWARD"], [109, "BALANCE AS"], [166, "CUSTOMER"], [222, "s a m p l e b a n k . e x a m p l e / s u p p o r t"]],
  [747, [54, "POINTS"], [116, "ON DATE"], [183, "ID"]],
  [751, [222, "Manager, Customer Care, Sample Bank Ltd,"]],
  [759, ...under, [222, "1 4 t h F l o o r ,"]],
  [768, [222, "Sample Park, Sample City"]],
];

describe("Axis Bank card statement (PDF)", () => {
  const myzone = fixtureInput("cards", "axis_myzone_like.pdf");
  const privilege = fixtureInput("cards", "axis_privilege_like.pdf");

  it("is recognised, by this reader only, and claims no other PDF", async () => {
    for (const name of ["axis_myzone_like.pdf", "axis_privilege_like.pdf", "axis_quiet_like.pdf", "axis_unsummed_like.pdf", "axis_misread_like.pdf"]) {
      const input = fixtureInput("cards", name);
      expect(await axisCardStatement.detect(input)).toBe(0.95);
      expect((await detectAll(input)).map((d) => d.parser.id)).toEqual(["axis_card_pdf"]);
    }
    for (const [area, name] of [
      ["cards", "amex_charge_like.pdf"],
      ["cards", "amex_credit_like.pdf"],
      ["retirement", "canara_ppf_like.pdf"],
      ["fixedincome", "stable_bonds_like.pdf"],
    ] as const) {
      expect(await axisCardStatement.detect(fixtureInput(area, name))).toBe(0);
    }
    // the bank's savings statement is another reader's, and stays its
    const savings = { filename: "axis_relationship_like.pdf", bytes: fixtureInput("cards", "../axis/axis_relationship_like.pdf").bytes };
    expect(await axisCardStatement.detect(savings)).toBe(0);
    expect((await detectAll(savings)).map((d) => d.parser.id)).toEqual(["axis_relationship"]);
    // a bank statement that pays the card, or another issuer's card statement, is not this statement
    expect(isAxisCardStatementText("Axis Bank\nStatement of Account\n01/04/2022 BILLDESK AXIS BANK CREDIT CARD 5,000.00")).toBe(false);
    expect(isAxisCardStatementText("Sample Bank Credit Card Statement\nStatement Generation Date\nPrevious Balance 1,000.00\n02/04/2022 AXIS BANK ATM 500.00")).toBe(false);
  });

  it("reads the earlier layout over two pages: late lines, credits, the bank's charges, a wrapped cell, what is owed after each", async () => {
    const r = await axisCardStatement.parse(myzone, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      // dated the day the statement before was made and the day after, both before the printed first day: booked on it
      ["2021-06-09", "CARD_SPEND", "1240.00", "16240.00", "BLUE MEDICALS SAMPLE CITY IN"],
      ["2021-06-09", "CARD_SPEND", "399.00", "16639.00", "24680XY01 GREEN STREAMING SAMPLE TOWN"],
      ["2021-06-10", "CARD_PAYMENT", "15000.00", "1639.00", "NEFT PAYMENT RECEIVED"],
      ["2021-06-11", "CARD_SPEND", "3150.50", "4789.50", "BLUE FUELS SAMPLE CITY IN"],
      // money back is a credit, whatever it is called
      ["2021-06-12", "CARD_PAYMENT", "31.20", "4758.30", "FUEL CASHBACK REBATES"],
      ["2021-06-12", "CARD_PAYMENT", "12.60", "4745.70", "SURCHARGE WAIVER"],
      ["2021-06-14", "CARD_SPEND", "2310.00", "7055.70", "GREEN GROCER SAMPLE CITY IN"],
      ["2021-06-16", "CARD_SPEND", "4620.00", "11675.70", "BLUE CLOTHING SAMPLE TOWN IN"],
      ["2021-06-17", "CARD_PAYMENT", "1100.00", "10575.70", "BLUE CLOTHING SAMPLE TOWN IN"],
      // its details and category wrap: the lines above and below the dated one are its
      ["2021-06-21", "CARD_SPEND", "149.00", "10724.70", "GATEWAY*GREEN BROADBAND SERVICES 0 20210621"],
      ["2021-06-24", "CARD_SPEND", "1946.20", "12670.90", "TINYCLOUD.COM SAN FRANCISCO US"],
      ["2021-06-25", "FEE", "68.12", "12739.02", "FOREIGN CURRENCY TRANSACTION FEE"],
      ["2021-06-25", "FEE", "12.26", "12751.28", "GST"],
      ["2021-06-26", "CARD_SPEND", "1438.50", "14189.78", "LINEWORK.APP LONDON GB"],
      ["2021-06-27", "FEE", "14.39", "14204.17", "DCC MARKUP"],
      ["2021-06-27", "FEE", "2.59", "14206.76", "GST"],
      // a merchant with a category is a purchase, whatever its name says
      ["2021-06-27", "CARD_SPEND", "750.00", "14956.76", "TAX HELPERS SAMPLE CITY IN"],
      ["2021-06-28", "CARD_SPEND", "386.00", "15342.76", "BLUE CAFE SAMPLE CITY IN"],
      ["2021-06-30", "CARD_PAYMENT", "620.00", "14722.76", "IMPS PAYMENT 118112233445"],
      // the second page of the table
      ["2021-07-02", "FEE", "2000.00", "16722.76", "ANNUAL FEE"],
      ["2021-07-02", "FEE", "360.00", "17082.76", "GST"],
      ["2021-07-07", "CARD_SPEND", "812.35", "17895.11", "GREEN BOOKS SAMPLE CITY IN"],
    ]);
    // the statement's own figures: what was owed before it, and on the day it was made
    expect(openingBalanceFromRows(r.rows)).toMatchObject({ date: "2021-06-08", balance: D("15000"), liability: true });
    expect(r.checkpoints.map((c) => [c.date, c.kind, c.value?.toFixed(2)])).toEqual([["2021-07-08", "balance", "17895.11"]]);
    expect(balanceContinuity(r.rows).breaks).toEqual([]);
    expect(r.covers).toEqual({ from: "2021-06-09", to: "2021-07-08" });
    expect(r.accountHints).toEqual([{ institution: "Axis Bank", accountType: "credit_card", currency: "INR", last4: "1007", name: "MY ZONE CREDIT CARD", part: "MY ZONE CREDIT CARD" }]);
    expect(r.accountIdentifiers).toEqual({ last4: "1007" });
  });

  it("keeps what a line says beside its amount: its own day, the merchant's category and country, the card", async () => {
    const r = await axisCardStatement.parse(myzone, INR);
    const raw = (narration: string) => r.rows.find((x) => x.narration === narration)!.raw;
    expect(raw("BLUE MEDICALS SAMPLE CITY IN")).toEqual({ Date: "07/06/2021", "Transaction date": "2021-06-07", "Transaction Details": "BLUE MEDICALS SAMPLE CITY IN", "Merchant Category": "MEDICAL", "Amount (Rs.)": "1,240.00 Dr", Card: "1007", Country: "IN" });
    expect(raw("TINYCLOUD.COM SAN FRANCISCO US")).toMatchObject({ Country: "US", "Merchant Category": "RETAIL STORES" });
    expect(raw("GATEWAY*GREEN BROADBAND SERVICES 0 20210621")).toMatchObject({ "Merchant Category": "ELECTRONIC PAYMENTS", "Amount (Rs.)": "149.00 Dr" });
    // a city is not a country, and the bank's own lines have neither
    expect(raw("24680XY01 GREEN STREAMING SAMPLE TOWN").Country).toBeUndefined();
    expect(raw("ANNUAL FEE")).toEqual({ Date: "02/07/2021", "Transaction Details": "ANNUAL FEE", "Amount (Rs.)": "2,000.00 Dr", Card: "1007" });
  });

  it("reads the later layout: two cards of one account, a previous balance in one piece, a statement that ends with the bank owing", async () => {
    const r = await axisCardStatement.parse(privilege, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map((x) => [...view(x), x.raw.Card])).toEqual([
      ["2023-09-05", "CARD_SPEND", "399.00", "8599.00", "24680XY01 GREEN STREAMING", "2019"],
      ["2023-09-16", "CARD_SPEND", "1860.00", "10459.00", "BLUE CAFE,SAMPLE CITY", "2003"],
      ["2023-09-20", "CARD_SPEND", "2088.60", "12547.60", "TINYCLOUD.COMSAN FRANCISCOUS", "2019"],
      ["2023-09-21", "FEE", "73.10", "12620.70", "FOREIGN CURRENCY TRANSACTION FEE", "2019"],
      ["2023-09-21", "FEE", "13.16", "12633.86", "GST", "2019"],
      ["2023-09-22", "CARD_PAYMENT", "8200.00", "4433.86", "BBPS PAYMENT RECEIVED - DP013265ABCDE1", "2003"],
      ["2023-09-27", "CARD_SPEND", "4275.00", "8708.86", "GREEN AIRWAYSSAMPLE TOWNIN", "2003"],
      ["2023-09-28", "CARD_PAYMENT", "4275.00", "4433.86", "GREEN AIRWAYSSAMPLE TOWNIN", "2019"],
      ["2023-10-01", "CARD_PAYMENT", "5683.86", "-1250.00", "UPI PAYMENT RECEIVED - 327412345678", "2019"],
    ]);
    // made on the 3rd, a day before its printed period ends: its total was owed that day
    expect(r.covers).toEqual({ from: "2023-09-05", to: "2023-10-03" });
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2023-10-03", "-1250.00"]]);
    // the account is the card the statement is of, not the one it replaced
    expect(r.accountHints).toEqual([{ institution: "Axis Bank", accountType: "credit_card", currency: "INR", last4: "2003", name: "Visa Privilege Credit Card", part: "Visa Privilege Credit Card" }]);
    expect(r.accountIdentifiers).toEqual({ last4: "2003" });
  });

  it("reads a month with no lines: the same credit balance before and after", async () => {
    const r = await axisCardStatement.parse(fixtureInput("cards", "axis_quiet_like.pdf"), INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows).toEqual([]);
    expect(r.covers).toEqual({ from: "2023-10-05", to: "2023-11-04" });
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2023-11-04", "-1250.00"]]);
    expect(r.accountHints?.[0]).toMatchObject({ last4: "2003" });
  });

  it("holds the lines to the balances alone when the bank's summary does not add up among its own figures", async () => {
    // "Payments" printed 0.00 in a month with payments among its lines: previous and total due are right all the same
    const r = await axisCardStatement.parse(fixtureInput("cards", "axis_unsummed_like.pdf"), INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows).toHaveLength(9);
    expect(r.rows[r.rows.length - 1]!.balance!.toFixed(2)).toBe("-1250.00");
  });

  it("says so when its lines do not reach the statement's own totals, as lines not read", async () => {
    const r = await axisCardStatement.parse(fixtureInput("cards", "axis_misread_like.pdf"), INR);
    expect(r.warnings).toEqual([
      "The statement's debits come to 9708.86, the debit lines read add up to 8708.86: a line was missed or misread",
      "The statement's closing balance is -250.00, its previous balance and the lines read give -1250.00: a line was missed or misread",
    ]);
    expect(r.warnings.every(isUnreadNote)).toBe(true);
  });

  it("reads the card's name and the rewards box in both its shapes: the points and the day they are of", async () => {
    // the earlier box: "CUSTOMER" over "ID", the figures 20 points under the first heading
    const early = await axisCardStatement.parse(myzone, INR);
    expect(cardFactsParam(early.card!)).toEqual({ date: "2021-07-08", product: "MY ZONE CREDIT CARD", rewards: [{ programme: "eDGE Reward Points", unit: "points", closing: "1200", balanceOn: "2021-07-02" }] });
    // the later box: "CUSTOMER ID" in one piece, the figures further down and to the right, five digits with no comma
    const later = await axisCardStatement.parse(privilege, INR);
    expect(cardFactsParam(later.card!)).toEqual({ date: "2023-10-03", product: "Visa Privilege Credit Card", rewards: [{ programme: "eDGE Reward Points", unit: "points", closing: "12480", balanceOn: "2023-09-28" }] });
    // a statement held for its lines still says them
    const held = await axisCardStatement.parse(fixtureInput("cards", "axis_misread_like.pdf"), INR);
    expect(cardFactsParam(held.card!)).toEqual(cardFactsParam(later.card!));
  });

  it("a box with nothing under its headings, or no box, gives no points; a statement not read says nothing of the card", async () => {
    const blank = await axisCardStatement.parse(fixtureInput("cards", "axis_quiet_like.pdf"), INR);
    expect(blank.warnings).toEqual([]);
    expect(blank.card).toEqual({ date: "2023-11-04", product: "Visa Privilege Credit Card" });
    const none = await axisCardStatement.parse(quietOf("nobox", []), INR);
    expect(none.warnings).toEqual([]);
    expect(none.card).toEqual({ date: "2024-06-11", product: "SAMPLE CREDIT CARD" });
    const unread = await axisCardStatement.parse(typed("nosummary", [...headOf([[44, "see overleaf"]]), ...boxOf([59, "1200"], [111, "02-06-2024"], [166, "80012345"])]), INR);
    expect(unread.card).toBeUndefined();
  });

  it("reads the box's points wherever they are centred, cut off from the customer's id and the address beside them", async () => {
    const rewardsOf = async (name: string, ...under: [number, string][]) => {
      const r = await axisCardStatement.parse(quietOf(name, boxOf(...under)), INR);
      expect(r.warnings, name).toEqual([]);
      expect(r.rows, name).toEqual([]);
      return cardFactsParam(r.card!).rewards;
    };
    expect(await rewardsOf("two digits", [65, "48"], [111, "02-06-2024"], [166, "80012345"])).toEqual([{ programme: "eDGE Reward Points", unit: "points", closing: "48", balanceOn: "2024-06-02" }]);
    expect(await rewardsOf("commas", [55, "1,12,480"], [112, "02-06-2024"], [166, "80012345"])).toEqual([{ programme: "eDGE Reward Points", unit: "points", closing: "112480", balanceOn: "2024-06-02" }]);
    // no customer's id beside them
    expect(await rewardsOf("no id", [59, "1200"], [111, "02-06-2024"])).toEqual([{ programme: "eDGE Reward Points", unit: "points", closing: "1200", balanceOn: "2024-06-02" }]);
    // what is under the headings is not points and a day: no guess is made
    expect(await rewardsOf("no day", [59, "1200"], [166, "80012345"])).toBeUndefined();
    expect(await rewardsOf("no such day", [59, "1200"], [111, "31-06-2024"], [166, "80012345"])).toBeUndefined();
    expect(await rewardsOf("words", [50, "see the app"], [111, "02-06-2024"], [166, "80012345"])).toBeUndefined();
    expect(await rewardsOf("day alone", [111, "02-06-2024"], [166, "80012345"])).toBeUndefined();
  });

  it("names the box's programme by the first of two names printed over one another, and leaves out a box headed any other way", async () => {
    const under: TypedLine = [759, [59, "1200"], [111, "02-06-2024"], [166, "80012345"]];
    const over = await axisCardStatement.parse(
      quietOf("over", [[739, [41, "eDGE REWARD"], [45, "eDGE MILES"], [109, "BALANCE AS"], [166, "CUSTOMER"]], [747, [54, "POINTS"], [54, "POINTS"], [116, "ON DATE"], [183, "ID"]], under]),
      INR,
    );
    expect(cardFactsParam(over.card!).rewards).toEqual([{ programme: "eDGE Reward Points", unit: "points", closing: "1200", balanceOn: "2024-06-02" }]);
    for (const [name, lines] of [
      // two names side by side: which the balance is of is not said
      ["beside", [[739, [10, "eDGE"], [60, "REWARD"], [109, "BALANCE AS"], [166, "CUSTOMER"]], [747, [54, "POINTS"], [116, "ON DATE"], [183, "ID"]], under]],
      // no name over the balance
      ["unnamed", [[739, [109, "BALANCE AS"], [166, "CUSTOMER"]], [747, [116, "ON DATE"], [183, "ID"]], under]],
      // no second line of headings, no customer's column to cut the line at
      ["one line", [[739, [41, "eDGE REWARD"], [109, "BALANCE AS"], [166, "CUSTOMER"]], under]],
      ["two columns", [[739, [41, "eDGE REWARD"], [109, "BALANCE AS"]], [747, [54, "POINTS"], [116, "ON DATE"]], under]],
    ] as [string, TypedLine[]][]) {
      const r = await axisCardStatement.parse(quietOf(name, lines), INR);
      expect(r.warnings, name).toEqual([]);
      expect(r.card, name).toEqual({ date: "2024-06-11", product: "SAMPLE CREDIT CARD" });
    }
  });

  it("reads Dr and Cr printed as pieces of their own, and a card number masked another way", async () => {
    const input = typed("pieces", [
      ...headOf([[44, "250.00"], [84, "Cr"], [113, "0.00"], [167, "50.00"], [207, "1,000.00"], [270, "0.00"], [340, "0.00"], [402, "700.00"], [444, "Dr"]]),
      [339, [35, "13/05/2024"], [90, "BLUE CAFESAMPLE CITYIN"], [360, "RESTAURANTS"], [538, "1,000.00"], [566, "Dr"]],
      [349, [35, "14/05/2024"], [90, "BLUE CAFESAMPLE CITYIN"], [360, "RESTAURANTS"], [546, "50.00"], [566, "Cr"]],
      [363, [248, "**** End of Statement ****"]],
    ]);
    expect(await axisCardStatement.detect(input)).toBe(0.95);
    const r = await axisCardStatement.parse(input, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      ["2024-05-13", "CARD_SPEND", "1000.00", "750.00", "BLUE CAFESAMPLE CITYIN"],
      ["2024-05-14", "CARD_PAYMENT", "50.00", "700.00", "BLUE CAFESAMPLE CITYIN"],
    ]);
    expect(openingBalanceFromRows(r.rows)).toMatchObject({ date: "2024-05-12", balance: D("-250") });
    expect(r.accountHints?.[0]).toMatchObject({ last4: "3001", name: "SAMPLE CREDIT CARD" });
  });

  it("names a line it could not read, and reads nothing after the statement's end", async () => {
    const input = typed("unread", [
      ...headOf([[44, "0.00"], [113, "0.00"], [167, "0.00"], [207, "700.00"], [270, "0.00"], [340, "0.00"], [402, "700.00"], [444, "Dr"]]),
      [339, [35, "13/05/2024"], [90, "BLUE CAFESAMPLE CITYIN"], [360, "RESTAURANTS"], [546, "400.00 Dr"]],
      // no such day; an amount with no date
      [349, [35, "31/06/2024"], [90, "GREEN GROCERSAMPLE CITYIN"], [360, "DEPT STORES"], [546, "200.00 Dr"]],
      [369, [90, "GREEN BOOKSSAMPLE CITYIN"], [360, "BOOKS AND STATIONERY"], [546, "100.00 Dr"]],
      [383, [248, "**** End of Statement ****"]],
      // the bank's notes
      [400, [35, "18/05/2024"], [90, "AN ILLUSTRATION"], [546, "5,000.00 Dr"]],
    ]);
    const r = await axisCardStatement.parse(input, INR);
    expect(r.rows.map(view)).toEqual([["2024-05-13", "CARD_SPEND", "400.00", "400.00", "BLUE CAFESAMPLE CITYIN"]]);
    expect(r.warnings).toEqual([
      'Line "GREEN BOOKSSAMPLE CITYIN BOOKS AND STATIONERY 100.00 Dr": an amount with no date; skipped',
      'Line "31/06/2024 GREEN GROCERSAMPLE CITYIN DEPT STORES 200.00 Dr": could not read its date; skipped',
      "The statement's debits come to 700.00, the debit lines read add up to 400.00: a line was missed or misread",
      "The statement's closing balance is 700.00, its previous balance and the lines read give 400.00: a line was missed or misread",
    ]);
    expect(r.warnings.every(isUnreadNote)).toBe(true);
  });

  it("reads nothing from a statement whose summary it cannot find, and says so", async () => {
    const input = typed("nosummary", headOf([[44, "see overleaf"]]));
    const r = await axisCardStatement.parse(input, INR);
    expect(r.rows).toEqual([]);
    expect(r.checkpoints).toEqual([]);
    expect(r.warnings).toEqual(["The statement's summary of balances could not be read: nothing was read from it"]);
    expect(r.warnings.every(isUnreadNote)).toBe(true);
  });
});
