// SBI Card statements. Fixtures are synthetic (scripts/fixtures/sbi-card-pdf.mjs): three months of one card that follow
// on from one another, and one whose summary its lines do not reach.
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
import { isSbiCardStatementText, sbiCardDay, sbiCardHint, sbiCardStatement } from "./sbi";

const INR = { accountCurrency: "INR" };
const view = (r: { tradeDate: string; type: string; amount: { toFixed(n: number): string }; balance?: { toFixed(n: number): string }; narration?: string }) => [r.tradeDate, r.type, r.amount.toFixed(2), r.balance?.toFixed(2), r.narration];

/** A statement made of pieces of text at their places: `[x, y, text]`, all on its first page. */
function statementOf(name: string, summary: string[], lines: [number, number, string][]): ParseInput {
  const pieces: [number, number, string][] = [
    [19, 47, "GSTIN of SBI Card : 00AAAAA0000A1Z0"],
    [47, 61, "A B SAMPLE"],
    [323, 61, "Credit Card Number"],
    [317, 83, "XXXX XXXX XXXX XX42"],
    [43, 189, "Credit Limit"],
    [331, 189, "Statement Date"],
    [66, 206, "50,000.00"],
    [334, 206, "07 Sep 2023"],
    [184, 278, "ACCOUNT SUMMARY"],
    [30, 311, "Previous Balance"],
    [357, 311, "Total Outstanding"],
    ...summary.map((s, i): [number, number, string] => [40 + 80 * i, 341, s]),
    [35, 439, "Date"],
    [178, 439, "Transaction Details"],
    [371, 439, "Amount"],
    [157, 448, "for Statement Period: 08 Aug 23 to 07 Sep 23"],
    ...lines,
  ];
  const page: PdfPage = { pageNumber: 1, width: 595, height: 1010, items: pieces.map(([x, y, str]) => ({ str, x, y, width: str.length * 3.5, fontSize: 7 })) };
  const input: ParseInput = { filename: `${name}.pdf`, bytes: new TextEncoder().encode(name) };
  primePdfPages(input, [page]);
  return input;
}

/** The line of points under its headings, as pieces: the third heading's second line, the figures, the expiry. */
const pointsOf = (second: string, figures: [number, string][], expiry: string): [number, number, string][] => [
  [175, 372, "SHOP & SMILE SUMMARY"],
  [160, 393, "Redeemed/Expired"],
  [28, 398, "Previous Balance"],
  [108, 398, "Earned"],
  [172, 398, second],
  [230, 398, "Closing Balance"],
  [326, 398, "Points Expiry Details"],
  ...figures.map(([x, str]): [number, number, string] => [x, 413, str]),
  [342, 413, expiry],
];
/** The section of savings and benefits, as pieces under the lines: its three headings, then its lines. */
const benefitsOf = (headings: [string, string, string], lines: [string, string, string, string][]): [number, number, string][] => [
  [235, 571, "SAVINGS AND BENEFITS SECTION"],
  ...headings.map((h, i): [number, number, string] => [[220, 354, 456][i]!, 593, h]),
  ...lines.flatMap(([label, ...figures], n) => [[37, 606 + 11 * n, label], ...figures.map((f, i) => [[250, 369, 499][i]!, 606 + 11 * n, f])] as [number, number, string][]),
];
const HEADINGS: [string, string, string] = ["For this statement", "For this year", "From the card issue date"];
/** A statement with nothing owed and no lines, and these pieces besides. */
const quietOf = (name: string, pieces: [number, number, string][]) => statementOf(name, ["0.00", "0.00", "0.00", "0.00", "0.00"], pieces);

describe("SBI Card statement (PDF)", () => {
  const third = fixtureInput("cards", "sbi_card_like.pdf");
  const first = fixtureInput("cards", "sbi_card_credit_like.pdf");
  const second = fixtureInput("cards", "sbi_card_empty_like.pdf");

  it("is recognised, by this reader only, and claims no other PDF", async () => {
    for (const input of [third, first, second, fixtureInput("cards", "sbi_card_misread_like.pdf")]) {
      expect(await sbiCardStatement.detect(input)).toBe(0.95);
      expect((await detectAll(input)).map((d) => d.parser.id)).toEqual(["sbi_card_pdf"]);
    }
    for (const [area, name] of [
      ["cards", "amex_charge_like.pdf"],
      ["cards", "amex_credit_like.pdf"],
      ["retirement", "canara_ppf_like.pdf"],
      ["retirement", "nps_protean_like.pdf"],
      ["fixedincome", "stable_bonds_like.pdf"],
    ] as const) {
      expect(await sbiCardStatement.detect(fixtureInput(area, name))).toBe(0);
    }
    // a bank statement whose narration names the issuer is not its statement
    expect(isSbiCardStatementText("Sample Bank\nAccount Summary\nTransaction Details\n01/04/26 BILLDESK SBI CARD 5,000.00")).toBe(false);
  });

  it("reads the lines over two pages: credits, the issuer's fees and the tax under one, what is owed after each", async () => {
    const r = await sbiCardStatement.parse(third, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      // the two lines of 7 August reached the issuer after that day's statement was made up: booked on this one's first day
      ["2023-08-08", "CARD_PAYMENT", "20.00", "-20.64", "FUEL SURCHARGE WAIVER EXCL TAX"],
      ["2023-08-08", "CARD_SPEND", "2368.40", "2347.76", "BLUE FUELS SAMPLEPUR IN"],
      ["2023-08-11", "CARD_SPEND", "1786.15", "4133.91", "GREEN GROCER SAMPLEPUR IN"],
      ["2023-08-14", "CARD_SPEND", "899.00", "5032.91", "GATEWAY*BLUE BOOKS SAMPLE CITY IN"],
      ["2023-08-17", "CARD_PAYMENT", "899.00", "4133.91", "GATEWAY*BLUE BOOKS SAMPLE CITY IN"],
      // a debit among the account's own lines that is no charge of the issuer's
      ["2023-08-19", "CARD_SPEND", "249.00", "4382.91", "POINTS + PAY AMOUNT DR"],
      ["2023-08-23", "CARD_SPEND", "1951.28", "6334.19", "LINEWORK.APP SAN FRANCISCO US"],
      ["2023-08-24", "CARD_PAYMENT", "5500.00", "834.19", "PAYMENT RECEIVED 000AB067890JKLMNP"],
      // a merchant with a tax in its name, among a cardholder's purchases, on the second page
      ["2023-08-29", "CARD_SPEND", "3000.00", "3834.19", "SAMPLE TAX SERVICES SAMPLEPUR IN"],
      ["2023-09-01", "CARD_SPEND", "640.00", "4474.19", "BLUE CINEMA SAMPLE CITY IN"],
      ["2023-09-03", "FEE", "999.00", "5473.19", "ANNUAL FEE CHARGED (EXCL TAX 179.82)"],
      // printed with no date, under the fee it is the tax on
      ["2023-09-03", "FEE", "179.82", "5653.01", "IGST DB @ 18.00%"],
    ]);
    // the statement's own figures: what was owed before it (0.64 in credit), and on its day to the paisa (printed as 5,653.00)
    expect(openingBalanceFromRows(r.rows)).toMatchObject({ date: "2023-08-07", balance: D("-0.64"), liability: true });
    expect(r.checkpoints.map((c) => [c.date, c.kind, c.value?.toFixed(2)])).toEqual([["2023-09-07", "balance", "5653.01"]]);
    expect(balanceContinuity(r.rows).breaks).toEqual([]);
    expect(r.covers).toEqual({ from: "2023-08-08", to: "2023-09-07" });
    // the statement prints two digits of the number and no name for the card
    expect(r.accountHints).toEqual([{ institution: "SBI Card", accountType: "credit_card", currency: "INR" }]);
    expect(r.accountIdentifiers).toBeUndefined();
  });

  it("keeps what a line prints: its date, its C or D, the cardholder, the country of a purchase", async () => {
    const r = await sbiCardStatement.parse(third, INR);
    const raw = (narration: string, type = "CARD_SPEND") => r.rows.find((x) => x.narration === narration && x.type === type)!.raw;
    expect(raw("LINEWORK.APP SAN FRANCISCO US")).toEqual({ Date: "23 Aug 23", "Transaction Details": "LINEWORK.APP SAN FRANCISCO US", Amount: "1,951.28", "C/D": "D", Cardmember: "A B SAMPLE", Country: "US" });
    expect(raw("BLUE CINEMA SAMPLE CITY IN")).toMatchObject({ Cardmember: "C D SAMPLE", Country: "IN" });
    expect(raw("GATEWAY*BLUE BOOKS SAMPLE CITY IN", "CARD_PAYMENT")).toMatchObject({ Date: "17 Aug 23", "C/D": "C" });
    expect(raw("BLUE FUELS SAMPLEPUR IN")).toMatchObject({ Date: "07 Aug 23", "Transaction date": "2023-08-07" });
    // the account's own lines belong to no cardholder; the tax line prints no date
    expect(raw("PAYMENT RECEIVED 000AB067890JKLMNP", "CARD_PAYMENT")).toEqual({ Date: "24 Aug 23", "Transaction Details": "PAYMENT RECEIVED 000AB067890JKLMNP", Amount: "5,500.00", "C/D": "C" });
    expect(raw("IGST DB @ 18.00%", "FEE")).toEqual({ "Transaction Details": "IGST DB @ 18.00%", Amount: "179.82", "C/D": "D" });
  });

  it("reads an older statement: no printed period, a payment that leaves a credit balance printed to the whole rupee", async () => {
    const r = await sbiCardStatement.parse(first, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([["2023-06-16", "CARD_PAYMENT", "2818.00", "-0.64", "PAYMENT RECEIVED 000AB012345CDEFGH"]]);
    // "for Statement dated 07 Jul 2023": the month ending that day
    expect(r.covers).toEqual({ from: "2023-06-08", to: "2023-07-07" });
    expect(openingBalanceFromRows(r.rows)).toMatchObject({ date: "2023-06-15", balance: D("2817.36") });
    // "1.00 CR" is printed; the next statement's previous balance is "0.64 CR"
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2023-07-07", "-0.64"]]);
  });

  it("reads a statement with no lines cleanly", async () => {
    const r = await sbiCardStatement.parse(second, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows).toEqual([]);
    expect(r.covers).toEqual({ from: "2023-07-08", to: "2023-08-07" });
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2023-08-07", "-0.64"]]);
  });

  it("says so when its lines do not reach the statement's own totals, as lines not read", async () => {
    const r = await sbiCardStatement.parse(fixtureInput("cards", "sbi_card_misread_like.pdf"), INR);
    expect(r.warnings).toEqual([
      "The statement's debits come to 13072.65, the debit lines read add up to 12072.65: a line was missed or misread",
      "The statement's closing balance is 6653.01, its previous balance and the lines read give 5653.01: a line was missed or misread",
    ]);
    expect(r.warnings.every(isUnreadNote)).toBe(true);
  });

  it("a dated line that ends in neither C nor D is a line not read", async () => {
    const input = statementOf("marker", ["0.00", "0.00", "500.00", "0.00", "500.00"], [
      [26, 468, "22 Aug 23"],
      [71, 468, "BLUE BOOKS SAMPLE CITY IN"],
      [380, 468, "500.00"],
      [415, 468, "D"],
      [26, 480, "25 Aug 23"],
      [71, 480, "SAMPLE INSTALMENT"],
      [380, 480, "250.00"],
      [415, 480, "M"],
    ]);
    expect(await sbiCardStatement.detect(input)).toBe(0.95);
    const r = await sbiCardStatement.parse(input, INR);
    expect(r.rows.map(view)).toEqual([["2023-08-22", "CARD_SPEND", "500.00", "500.00", "BLUE BOOKS SAMPLE CITY IN"]]);
    expect(r.warnings).toEqual(['Line "25 Aug 23 SAMPLE INSTALMENT 250.00 M": could not read its amount or whether it is a credit or a debit; skipped']);
    expect(r.warnings.every(isUnreadNote)).toBe(true);
  });

  it("a summary whose total is not within a rupee of its own figures is not read at all", async () => {
    const input = statementOf("summary", ["100.00", "0.00", "500.00", "0.00", "700.00"], [
      [26, 468, "22 Aug 23"],
      [71, 468, "BLUE BOOKS SAMPLE CITY IN"],
      [380, 468, "500.00"],
      [415, 468, "D"],
    ]);
    const r = await sbiCardStatement.parse(input, INR);
    expect(r.rows).toEqual([]);
    expect(r.checkpoints).toEqual([]);
    expect(r.warnings).toEqual(["The statement's summary could not be read: previous ₹100 less credits ₹0 plus debits and charges ₹500 is not its total outstanding ₹700"]);
    expect(r.warnings.every(isUnreadNote)).toBe(true);
  });

  it("notes, without holding the file, when the lines taken as charges are not the charges the statement counts", async () => {
    // a fee printed among a cardholder's purchases: read as a purchase, its tax line as a charge; every line is in
    const input = statementOf("charges", ["0.38 CR", "0.00", "500.00", "118.00", "618.00"], [
      [71, 468, "TRANSACTIONS FOR A B SAMPLE"],
      [26, 480, "22 Aug 23"],
      [71, 480, "BLUE BOOKS SAMPLE CITY IN"],
      [380, 480, "500.00"],
      [415, 480, "D"],
      [26, 492, "23 Aug 23"],
      [71, 492, "SAMPLE ADVANCE FEE"],
      [380, 492, "100.00"],
      [415, 492, "D"],
      [71, 504, "IGST DB @ 18.00%"],
      [385, 504, "18.00"],
      [415, 504, "D"],
    ]);
    const r = await sbiCardStatement.parse(input, INR);
    expect(r.rows.map(view)).toEqual([
      ["2023-08-22", "CARD_SPEND", "500.00", "499.62", "BLUE BOOKS SAMPLE CITY IN"],
      ["2023-08-23", "CARD_SPEND", "100.00", "599.62", "SAMPLE ADVANCE FEE"],
      ["2023-08-23", "FEE", "18.00", "617.62", "IGST DB @ 18.00%"],
    ]);
    expect(r.warnings).toEqual(["The statement's fees, taxes and interest come to ₹118, the lines taken as the issuer's charges add up to ₹18: a charge may be booked as a purchase, or a purchase as a charge"]);
    expect(r.warnings.some(isUnreadNote)).toBe(false);
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2023-09-07", "617.62"]]);
  });

  it("reads what the card gave: the line of points, and the cash back, fuel waiver and points of the benefits section", async () => {
    // the later wording ("Redeemed/Expired" over "/Reversed"), five digits with no comma, a waiver since issue with one
    const r = await sbiCardStatement.parse(third, INR);
    expect(cardFactsParam(r.card!)).toEqual({
      date: "2023-09-07",
      rewards: [{ programme: "Shop & Smile", unit: "points", opening: "1540", earned: "10460", redeemed: "1000", closing: "11000", earnedInAll: "25660" }],
      given: [
        { kind: "cashback", amount: "150", inAll: "150" },
        { kind: "fuelWaiver", amount: "20", inAll: "1310" },
      ],
    });
    // no product is printed, and the expiry ("NONE") is not kept
    expect(r.card!.product).toBeUndefined();
    expect(r.card!.rewards![0]!.expiring).toBeUndefined();
  });

  it("reads the earlier wording of the points' heading, and the months' points follow on from one another", async () => {
    const one = await sbiCardStatement.parse(first, INR);
    const two = await sbiCardStatement.parse(second, INR);
    expect(cardFactsParam(one.card!)).toEqual({
      date: "2023-07-07",
      rewards: [{ programme: "Shop & Smile", unit: "points", opening: "1200", earned: "340", redeemed: "0", closing: "1540", earnedInAll: "15200" }],
      given: [
        { kind: "cashback", amount: "0", inAll: "0" },
        { kind: "fuelWaiver", amount: "0", inAll: "1290" },
      ],
    });
    // a month with no lines: nothing earned, what was there still there
    expect(cardFactsParam(two.card!)).toEqual({
      date: "2023-08-07",
      rewards: [{ programme: "Shop & Smile", unit: "points", opening: "1540", earned: "0", redeemed: "0", closing: "1540", earnedInAll: "15200" }],
      given: [
        { kind: "cashback", amount: "0", inAll: "0" },
        { kind: "fuelWaiver", amount: "0", inAll: "1290" },
      ],
    });
    const three = await sbiCardStatement.parse(third, INR);
    const points = [one, two, three].map((r) => r.card!.rewards![0]!);
    for (const p of points) expect(p.opening!.plus(p.earned!).minus(p.redeemed!).eq(p.closing!)).toBe(true);
    expect(points[0]!.closing!.eq(points[1]!.opening!) && points[1]!.closing!.eq(points[2]!.opening!)).toBe(true);
    expect(points[2]!.earnedInAll!.minus(points[1]!.earnedInAll!).eq(points[2]!.earned!)).toBe(true);
    // a statement held for its lines still says what the card gave
    const held = await sbiCardStatement.parse(fixtureInput("cards", "sbi_card_misread_like.pdf"), INR);
    expect(cardFactsParam(held.card!)).toEqual(cardFactsParam(three.card!));
  });

  it("a statement that prints neither block says only its day, and one not read says nothing of the card", async () => {
    const r = await sbiCardStatement.parse(quietOf("bare", []), INR);
    expect(r.warnings).toEqual([]);
    expect(r.card).toEqual({ date: "2023-09-07" });
    const unread = await sbiCardStatement.parse(statementOf("unread", ["100.00", "0.00", "500.00", "0.00", "700.00"], pointsOf("/Forfeited", [[38, "1200"], [108, "340"], [179, "0"], [240, "1540"]], "NONE")), INR);
    expect(unread.rows).toEqual([]);
    expect(unread.card).toBeUndefined();
  });

  it("reads the points by their order wherever each is centred, with commas or without, and keeps no expiry it prints", async () => {
    const r = await sbiCardStatement.parse(quietOf("wide", pointsOf("/Forfeited", [[36, "12,345"], [113, "0"], [170, "10,000"], [240, "2345"]], "250 on 31 Mar 2024")), INR);
    expect(r.warnings).toEqual([]);
    expect(cardFactsParam(r.card!)).toEqual({ date: "2023-09-07", rewards: [{ programme: "Shop & Smile", unit: "points", opening: "12345", earned: "0", redeemed: "10000", closing: "2345" }] });
    // the figures in one piece of text, as some files give a line
    const glued = await sbiCardStatement.parse(quietOf("glued", pointsOf("/Reversed", [[38, "1200 340 0 1540"]], "NONE")), INR);
    expect(cardFactsParam(glued.card!).rewards).toEqual([{ programme: "Shop & Smile", unit: "points", opening: "1200", earned: "340", redeemed: "0", closing: "1540" }]);
  });

  it("leaves out a block that does not read as it should, with nothing said, and reads the other", async () => {
    const benefits = benefitsOf(HEADINGS, [
      ["Cash Back ( ` )#", "12.50", "40.00", "1,040.00"],
      ["Petrol Surcharge Waiver ( ` )#", "20.00", "140.00", "310.00"],
      ["Reward Points", "340", "1900", "5200"],
    ]);
    const given = [
      { kind: "cashback", amount: "12.5", inAll: "1040" },
      { kind: "fuelWaiver", amount: "20", inAll: "310" },
    ];
    for (const [name, points] of [
      // a figure missing: which three they are is not known
      ["three", pointsOf("/Forfeited", [[38, "1200"], [108, "340"], [240, "1540"]], "NONE")],
      // a figure that is no count of points
      ["dashed", pointsOf("/Forfeited", [[38, "1200"], [108, "340"], [179, "-"], [240, "1540"]], "NONE")],
      // a third column that is not what was redeemed
      ["other", pointsOf("Adjusted", [[38, "1200"], [108, "340"], [179, "0"], [240, "1540"]], "NONE").filter(([, , str]) => str !== "Redeemed/Expired")],
    ] as const) {
      const r = await sbiCardStatement.parse(quietOf(name, [...points, ...benefits]), INR);
      expect(r.warnings, name).toEqual([]);
      // the section's own line of points still says what was earned, in this statement and since the card was issued
      expect(cardFactsParam(r.card!), name).toEqual({ date: "2023-09-07", rewards: [{ unit: "points", earned: "340", earnedInAll: "5200" }], given });
    }
    // the section's columns in another order, or a line of it with a figure short: the line of points alone
    const points = pointsOf("/Forfeited", [[38, "1200"], [108, "340"], [179, "0"], [240, "1540"]], "NONE");
    const alone = { date: "2023-09-07", rewards: [{ programme: "Shop & Smile", unit: "points", opening: "1200", earned: "340", redeemed: "0", closing: "1540" }] };
    const reordered = await sbiCardStatement.parse(quietOf("reordered", [...points, ...benefitsOf(["For this year", "For this statement", "From the card issue date"], [["Reward Points", "1900", "340", "5200"]])]), INR);
    expect(reordered.warnings).toEqual([]);
    expect(cardFactsParam(reordered.card!)).toEqual(alone);
    const short = await sbiCardStatement.parse(quietOf("short", [...points, ...benefitsOf(HEADINGS, [["Cash Back ( ` )#", "12.50", "40.00", ""], ["Petrol Surcharge Waiver ( ` )#", "20.00", "140.00", "310.00"]])]), INR);
    expect(short.warnings).toEqual([]);
    expect(cardFactsParam(short.card!)).toEqual({ ...alone, given: [{ kind: "fuelWaiver", amount: "20", inAll: "310" }] });
  });

  it("reads the days it prints, and gives a card's last four digits only where four are printed", () => {
    expect(sbiCardDay("18 Jul 2024")).toBe("2024-07-18");
    expect(sbiCardDay("03 Sep 24")).toBe("2024-09-03");
    expect(sbiCardDay("3 Sept 24")).toBe("2024-09-03");
    expect(sbiCardDay("32 Jan 24")).toBeNull();
    expect(sbiCardDay("18 Foo 24")).toBeNull();
    expect(sbiCardHint("XXXX XXXX XXXX XX42")).toEqual({ institution: "SBI Card", accountType: "credit_card", currency: "INR" });
    expect(sbiCardHint("XXXX XXXX XXXX 4321")).toEqual({ institution: "SBI Card", accountType: "credit_card", currency: "INR", last4: "4321" });
  });
});
