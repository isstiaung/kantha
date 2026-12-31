// American Express card statements, and what every card reader shares (cards/statement.ts). Fixtures are synthetic
// (scripts/fixtures/amex-card-pdf.mjs).
import { describe, expect, it } from "vitest";
import { fixtureInput } from "@/core/importers/readerFixtures";
import { detectAll } from "@/core/importers/bespoke/registry";
import { isUnreadNote } from "@/core/importers/folder";
import { D } from "@/core/model/decimal";
import { balanceContinuity, openingBalanceFromRows } from "@/core/importers/toTransactions";
import { amexCardStatement, amexRowDate, isAmexStatementText } from "./amex";
import { cardRows, type CardLine } from "./statement";
import { cardFactsParam } from "./facts";

const INR = { accountCurrency: "INR" };
/** What each group's lines come to, credits taken off: by its group and cardmember. */
const netOf = (rows: readonly { type: string; amount: { toFixed(n: number): string }; raw: Record<string, string> }[]) => {
  const net = new Map<string, number>();
  for (const r of rows) {
    if (!r.raw.Section) continue;
    const key = [r.raw.Section, r.raw.Cardmember].filter(Boolean).join(" ");
    net.set(key, (net.get(key) ?? 0) + Number(r.amount.toFixed(2)) * (r.type === "CARD_PAYMENT" ? -100 : 100));
  }
  return Object.fromEntries([...net].map(([k, v]) => [k, (Math.round(v) / 100).toFixed(2)]));
};
const view = (r: { tradeDate: string; type: string; amount: { toFixed(n: number): string }; balance?: { toFixed(n: number): string }; narration?: string }) => [r.tradeDate, r.type, r.amount.toFixed(2), r.balance?.toFixed(2), r.narration];

describe("American Express card statement (PDF)", () => {
  const charge = fixtureInput("cards", "amex_charge_like.pdf");
  const credit = fixtureInput("cards", "amex_credit_like.pdf");

  it("is recognised, by this reader only, and claims no other PDF", async () => {
    for (const input of [charge, credit]) {
      expect(await amexCardStatement.detect(input)).toBe(0.95);
      expect((await detectAll(input)).map((d) => d.parser.id)).toEqual(["amex_card_pdf"]);
    }
    for (const [area, name] of [
      ["retirement", "canara_ppf_like.pdf"],
      ["retirement", "nps_protean_like.pdf"],
      ["fixedincome", "stable_bonds_like.pdf"],
    ] as const) {
      expect(await amexCardStatement.detect(fixtureInput(area, name))).toBe(0);
    }
    // a bank statement whose narration names the issuer is not its statement
    expect(isAmexStatementText("Sample Bank\nStatement of Account\n01/04/26 BILLDK AMERICAN EXPRESS 5,000.00")).toBe(false);
  });

  it("reads a charge card's lines over two pages: the year from the statement's date, credits, fees, what is owed after each", async () => {
    const r = await amexCardStatement.parse(charge, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      // a January statement's December lines are last year's; the 17 December line is a foreign purchase with its currency below it
      ["2022-12-09", "CARD_SPEND", "1276.00", "44776.00", "GATEWAY*Blue Grocer Jaipur"],
      ["2022-12-09", "CARD_SPEND", "5.00", "44781.00", "PAYCO*TINYCLOUD DEL"],
      ["2022-12-09", "CARD_PAYMENT", "5.00", "44776.00", "PAYCO*TINYCLOUD DEL"],
      ["2022-12-13", "CARD_SPEND", "2874.36", "47650.36", "LINEWORK.APP SAN FRANCISCO"],
      ["2022-12-16", "CARD_SPEND", "386.92", "48037.28", "SKYFLARE SAN FRANCISCO"],
      ["2022-12-16", "FEE", "13.54", "48050.82", "ISSUER MARKUP ASSESSMENT"],
      ["2022-12-16", "FEE", "2.44", "48053.26", "GST/IGST@18%"],
      ["2022-12-17", "CARD_SPEND", "1698.15", "49751.41", "CORNER STORE #0142 TORONTO"],
      ["2022-12-17", "FEE", "59.44", "49810.85", "FOREX MARKUP"],
      ["2022-12-17", "FEE", "10.70", "49821.55", "GST/IGST@18%"],
      ["2022-12-18", "CARD_PAYMENT", "1521.25", "48300.30", "RECORD SHOP PL TORONTO"],
      ["2022-12-20", "CARD_PAYMENT", "43500.00", "4800.30", "PAYMENT RECEIVED. THANK YOU"],
      ["2022-12-24", "CARD_SPEND", "1940.65", "6740.95", "Blue Books 8 Nagpur"],
      ["2023-01-01", "CARD_SPEND", "3.00", "6743.95", "SAMPLE AIRPORT SERV 000300"],
      ["2023-01-03", "CARD_SPEND", "4200.00", "10943.95", "GATEWAY*Green Dairy Jaipur"],
      ["2023-01-03", "FEE", "28.60", "10972.55", "1% CONVENIENCE FEE ON FUEL"],
      ["2023-01-04", "FEE", "5.15", "10977.70", "GST/IGST@18%"],
      ["2023-01-05", "CARD_SPEND", "575.00", "11552.70", "Blue Cinema LUCKNOW"],
      ["2023-01-08", "FEE", "5000.00", "16552.70", "MEMBERSHIP FEE"],
      ["2023-01-08", "FEE", "900.00", "17452.70", "GST/IGST@18%"],
    ]);
    // the statement's own figures: what was owed before it, and on its day
    expect(openingBalanceFromRows(r.rows)).toMatchObject({ date: "2022-12-08", balance: D("43500"), liability: true });
    expect(r.checkpoints.map((c) => [c.date, c.kind, c.value?.toFixed(2)])).toEqual([["2023-01-08", "balance", "17452.70"]]);
    expect(balanceContinuity(r.rows).breaks).toEqual([]);
    expect(r.covers).toEqual({ from: "2022-12-09", to: "2023-01-08" });
    expect(r.accountHints).toEqual([{ institution: "American Express", accountType: "credit_card", currency: "INR", last4: "1007", name: "Platinum Card", part: "Platinum Card" }]);
    expect(r.accountIdentifiers).toEqual({ last4: "1007" });
  });

  it("keeps what a line says beside its amount: the foreign amount and currency, the cardmember, the card that paid", async () => {
    const r = await amexCardStatement.parse(charge, INR);
    const raw = (narration: string) => r.rows.find((x) => x.narration === narration)!.raw;
    expect(raw("SKYFLARE SAN FRANCISCO")).toMatchObject({ Date: "December 16", "Foreign Spending": "4.15", Currency: "USD", Section: "overseas", Cardmember: "A B SAMPLE" });
    // the address at the page's foot, far under the row, is not its currency
    expect(raw("CORNER STORE #0142 TORONTO")).toMatchObject({ "Foreign Spending": "27.35", Currency: "CANADIAN DOLLAR" });
    expect(raw("RECORD SHOP PL TORONTO")).toMatchObject({ Currency: "CANADIAN DOLLAR" });
    expect(raw("Blue Cinema LUCKNOW")).toMatchObject({ Cardmember: "SAMPLE OFFICE", Section: "domestic" });
    expect(raw("PAYMENT RECEIVED. THANK YOU")).toMatchObject({ Card: "1007" });
    expect(raw("MEMBERSHIP FEE")).toMatchObject({ Section: "other" });
  });

  it("names each line's group and cardmember on a charge card: the heading above the group, its sum under it", async () => {
    const r = await amexCardStatement.parse(charge, INR);
    // as printed: the payment before any heading is in no group; the mark-up and its tax are with the purchases abroad
    expect([...r.rows].sort((a, b) => a.rowIndex! - b.rowIndex!).map((x) => [x.narration, x.raw.Section ?? null, x.raw.Cardmember ?? null])).toEqual([
      ["PAYMENT RECEIVED. THANK YOU", null, null],
      ["GATEWAY*Blue Grocer Jaipur", "domestic", "A B SAMPLE"],
      ["PAYCO*TINYCLOUD DEL", "domestic", "A B SAMPLE"],
      ["PAYCO*TINYCLOUD DEL", "domestic", "A B SAMPLE"],
      ["Blue Books 8 Nagpur", "domestic", "A B SAMPLE"],
      ["SAMPLE AIRPORT SERV 000300", "domestic", "A B SAMPLE"],
      ["CORNER STORE #0142 TORONTO", "domestic", "A B SAMPLE"],
      ["GATEWAY*Green Dairy Jaipur", "domestic", "A B SAMPLE"],
      ["LINEWORK.APP SAN FRANCISCO", "overseas", "A B SAMPLE"],
      ["SKYFLARE SAN FRANCISCO", "overseas", "A B SAMPLE"],
      ["ISSUER MARKUP ASSESSMENT", "overseas", "A B SAMPLE"],
      ["GST/IGST@18%", "overseas", "A B SAMPLE"],
      ["FOREX MARKUP", "overseas", "A B SAMPLE"],
      ["GST/IGST@18%", "overseas", "A B SAMPLE"],
      ["RECORD SHOP PL TORONTO", "overseas", "A B SAMPLE"],
      ["Blue Cinema LUCKNOW", "domestic", "SAMPLE OFFICE"],
      ["1% CONVENIENCE FEE ON FUEL", "other", null],
      ["GST/IGST@18%", "other", null],
      ["MEMBERSHIP FEE", "other", null],
      ["GST/IGST@18%", "other", null],
    ]);
    // each group's lines, its refunds taken off, come to the sum printed under it
    expect(netOf(r.rows)).toEqual({ "domestic A B SAMPLE": "9117.80", "overseas A B SAMPLE": "1826.15", "domestic SAMPLE OFFICE": "575.00", other: "5933.75" });
  });

  it("names each line's group and cardmember on a credit card: no heading above the group, its name and sum under it", async () => {
    const r = await amexCardStatement.parse(credit, INR);
    // as printed: the payments first, in no group; then the lines the line under them names
    expect([...r.rows].sort((a, b) => a.rowIndex! - b.rowIndex!).map((x) => [x.narration, x.raw.Section ?? null, x.raw.Cardmember ?? null])).toEqual([
      ["PAYMENT RECEIVED. THANK YOU", null, null],
      ["PAYMENT RECEIVED. THANK YOU", null, null],
      ["Blue Cafe Indore", "domestic", "A B SAMPLE"],
      ["Blue Cafe Indore", "domestic", "A B SAMPLE"],
      ["SKYFLARE SAN FRANCISCO", "overseas", "A B SAMPLE"],
      ["LINEWORK.APP SAN FRANCISCO", "overseas", "A B SAMPLE"],
    ]);
    expect(netOf(r.rows)).toEqual({ "domestic A B SAMPLE": "1645.00", "overseas A B SAMPLE": "541.00" });
    expect(r.rows.find((x) => x.narration === "LINEWORK.APP SAN FRANCISCO")!.raw).toEqual({ Date: "October 9", Details: "LINEWORK.APP SAN FRANCISCO", "Amount Rs": "499.50", "Foreign Spending": "6.00", Currency: "UNITED STATES DOLLAR", Section: "overseas", Cardmember: "A B SAMPLE" });
  });

  it("keeps the card's name on the statement's day, and no rewards: the statement prints none", async () => {
    expect(cardFactsParam((await amexCardStatement.parse(charge, INR)).card!)).toEqual({ date: "2023-01-08", product: "Platinum Card" });
    expect(cardFactsParam((await amexCardStatement.parse(credit, INR)).card!)).toEqual({ date: "2023-10-19", product: "Platinum Reserve Credit Card" });
    // a statement held back for its lines names its card all the same
    expect(cardFactsParam((await amexCardStatement.parse(fixtureInput("cards", "amex_misread_like.pdf"), INR)).card!)).toEqual({ date: "2023-10-19", product: "Platinum Reserve Credit Card" });
  });

  it("reads a credit card's statement: its printed period, single-digit days, a credit balance", async () => {
    const r = await amexCardStatement.parse(credit, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      ["2023-09-20", "CARD_SPEND", "912.00", "9312.00", "Blue Cafe Indore"],
      ["2023-09-29", "CARD_SPEND", "733.00", "10045.00", "Blue Cafe Indore"],
      ["2023-10-02", "CARD_PAYMENT", "8400.00", "1645.00", "PAYMENT RECEIVED. THANK YOU"],
      // bought abroad, and a refund from abroad: the currency's name under each, "CR" beside the refund's
      ["2023-10-04", "CARD_SPEND", "1040.50", "2685.50", "SKYFLARE SAN FRANCISCO"],
      ["2023-10-09", "CARD_PAYMENT", "499.50", "2186.00", "LINEWORK.APP SAN FRANCISCO"],
      ["2023-10-16", "CARD_PAYMENT", "3436.00", "-1250.00", "PAYMENT RECEIVED. THANK YOU"],
    ]);
    expect(r.covers).toEqual({ from: "2023-09-20", to: "2023-10-19" });
    // "1,250.00CR": the issuer owes the cardholder
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2023-10-19", "-1250.00"]]);
    expect(r.accountHints?.[0]).toMatchObject({ last4: "1003", name: "Platinum Reserve Credit Card" });
  });

  it("says so when its lines do not reach the statement's own totals, as lines not read", async () => {
    const r = await amexCardStatement.parse(fixtureInput("cards", "amex_misread_like.pdf"), INR);
    expect(r.warnings).toEqual([
      "The statement's debits come to 3685.50, the debit lines read add up to 2685.50: a line was missed or misread",
      "The statement's closing balance is -250.00, its previous balance and the lines read give -1250.00: a line was missed or misread",
    ]);
    expect(r.warnings.every(isUnreadNote)).toBe(true);
  });

  it("dates a line with no year by the statement's date", () => {
    expect(amexRowDate("December", 31, "2020-01-08")).toBe("2019-12-31");
    expect(amexRowDate("January", 5, "2020-01-08")).toBe("2020-01-05");
    expect(amexRowDate("may", 5, "2020-05-17")).toBe("2020-05-05");
    expect(amexRowDate("Smarch", 5, "2020-05-17")).toBeNull();
  });
});

describe("card statement rows", () => {
  const line = (date: string, amount: string, credit = false): CardLine => ({ date, narration: `line ${amount}`, amount: D(amount), credit, raw: { Date: date } });

  it("books a line dated before the statement's first day on that day, its own day kept", () => {
    // bought on the 25th, posted after the statement of the 26th was made up: what was owed on the 26th did not include it
    const { rows, warnings } = cardRows([line("2020-03-09", "500"), line("2020-02-25", "120"), line("2020-03-04", "1000", true)], { previous: D("1000"), closing: D("620"), credits: D("1000"), debits: D("620") }, "INR", "2020-02-27");
    expect(warnings).toEqual([]);
    expect(rows.map((r) => [r.tradeDate, r.type, r.amount.toFixed(), r.balance!.toFixed(), r.raw["Transaction date"] ?? null, r.rowIndex])).toEqual([
      ["2020-02-27", "CARD_SPEND", "120", "1120", "2020-02-25", 1],
      ["2020-03-04", "CARD_PAYMENT", "1000", "120", null, 2],
      ["2020-03-09", "CARD_SPEND", "500", "620", null, 0],
    ]);
    expect(openingBalanceFromRows(rows)).toMatchObject({ date: "2020-02-26", balance: D("1000") });
  });

  it("a statement with no lines says nothing is wrong when its balances agree", () => {
    expect(cardRows([], { previous: D("-250"), closing: D("-250"), credits: D(0), debits: D(0) }, "INR")).toEqual({ rows: [], warnings: [] });
  });
});
