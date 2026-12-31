// ICICI Bank card statements. Fixtures are synthetic (scripts/fixtures/icici-card-pdf.mjs).
import { describe, expect, it } from "vitest";
import { fixtureInput } from "@/core/importers/readerFixtures";
import { detectAll } from "@/core/importers/bespoke/registry";
import { isUnreadNote } from "@/core/importers/folder";
import { D } from "@/core/model/decimal";
import { balanceContinuity, openingBalanceFromRows } from "@/core/importers/toTransactions";
import { pdfPagesFor, primePdfPages } from "@/core/importers/bespoke/helpers";
import type { ParseInput } from "@/core/importers/bespoke/types";
import type { PdfTextItem } from "@/core/importers/pdf/extract";
import { cardFactsParam, printedPoints } from "./facts";
import { iciciCardStatement, isIciciCardStatementText, isIciciCharge } from "./icici";

const INR = { accountCurrency: "INR" };
const view = (r: { tradeDate: string; type: string; amount: { toFixed(n: number): string }; balance?: { toFixed(n: number): string }; narration?: string }) => [r.tradeDate, r.type, r.amount.toFixed(2), r.balance?.toFixed(2), r.narration];

describe("ICICI Bank card statement (PDF)", () => {
  const card = fixtureInput("cards", "icici_card_like.pdf");
  const credit = fixtureInput("cards", "icici_credit_like.pdf");
  const empty = fixtureInput("cards", "icici_empty_like.pdf");
  const misread = fixtureInput("cards", "icici_misread_like.pdf");

  it("is recognised, by this reader only, and claims no other PDF", async () => {
    for (const input of [card, credit, empty, misread]) {
      expect(await iciciCardStatement.detect(input)).toBe(0.95);
      expect((await detectAll(input)).map((d) => d.parser.id)).toEqual(["icici_card_pdf"]);
    }
    for (const [area, name] of [
      ["cards", "amex_charge_like.pdf"],
      ["cards", "amex_credit_like.pdf"],
      ["retirement", "canara_ppf_like.pdf"],
      ["fixedincome", "stable_bonds_like.pdf"],
    ] as const) {
      expect(await iciciCardStatement.detect(fixtureInput(area, name))).toBe(0);
    }
    // another issuer's statement with a payment to this bank among its lines, or a bank statement naming a card bill, is not this statement
    expect(isIciciCardStatementText("Sample Bank\nCREDIT CARD STATEMENT\nTotal Amount due\n01/04/2026 ICICI BANK CREDIT CARD BILL 5,000.00")).toBe(false);
    expect(isIciciCardStatementText("ICICI Bank\nStatement of Transactions in Savings Account\nPayments / Credits")).toBe(false);
  });

  it("reads two cards' lines over two pages: credits, the bank's charges, what is owed after each", async () => {
    const r = await iciciCardStatement.parse(card, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      // bought on the 2nd, printed in the statement that starts on the 4th: booked on its first day
      ["2024-10-04", "CARD_SPEND", "1240.00", "16240.00", "BLUE GROCER LUCKNOW IN"],
      ["2024-10-04", "CARD_PAYMENT", "15000.00", "1240.00", "CLICK TO PAY PAYMENT RECEIVED"],
      ["2024-10-05", "CARD_SPEND", "1180.00", "2420.00", "SKYLINE BOOKS HTTP://WWW.SK IN"],
      // the merchant's country is on a line of its own under the row
      ["2024-10-09", "CARD_SPEND", "6320.00", "8740.00", "GREEN DAIRY PRIVATE LIM JAIPUR IN"],
      ["2024-10-12", "CARD_SPEND", "2150.75", "10890.75", "TINYCLOUD SAN FRANCISCO US"],
      ["2024-10-17", "CARD_SPEND", "12480.00", "23370.75", "SKYLINE BOOKS HTTP://WWW.SK IN"],
      ["2024-10-24", "CARD_PAYMENT", "12480.00", "10890.75", "SKYLINE BOOKS HTTP://WWW.SK IN"],
      // the second page
      ["2024-10-25", "FEE", "500.00", "11390.75", "Late Payment Fee"],
      ["2024-10-25", "FEE", "90.00", "11480.75", "IGST-CI@18%"],
      // the second card's lines: the same account
      ["2024-10-27", "CARD_SPEND", "640.00", "12120.75", "BLUE CINEMA LUCKNOW IN"],
      ["2024-10-28", "CARD_PAYMENT", "1000.00", "11120.75", "BBPS Payment received"],
      // a merchant with "fee" in its name is a purchase
      ["2024-10-31", "CARD_SPEND", "3000.00", "14120.75", "PARKING FEE DESK LUCKNOW IN"],
      ["2024-11-03", "CARD_SPEND", "2000.00", "16120.75", "ATM CASH ADVANCE LUCKNOW IN"],
    ]);
    // the statement's own figures: what was owed before it, and on its own day, the last of its period
    expect(openingBalanceFromRows(r.rows)).toMatchObject({ date: "2024-10-03", balance: D("15000"), liability: true });
    expect(r.checkpoints.map((c) => [c.date, c.kind, c.value?.toFixed(2)])).toEqual([["2024-11-03", "balance", "16120.75"]]);
    expect(balanceContinuity(r.rows).breaks).toEqual([]);
    expect(r.covers).toEqual({ from: "2024-10-04", to: "2024-11-03" });
    // the card printed last among the lines; the name from the way to the card's terms
    expect(r.accountHints).toEqual([{ institution: "ICICI Bank", accountType: "credit_card", currency: "INR", last4: "1028", name: "Skyline Credit Card", part: "Skyline Credit Card" }]);
    expect(r.accountIdentifiers).toEqual({ last4: "1028" });
  });

  it("keeps what a line says beside its amount: its serial number, its card, the points, the foreign amount and currency, its own day", async () => {
    const r = await iciciCardStatement.parse(card, INR);
    const raw = (narration: string, n = 0) => r.rows.filter((x) => x.narration === narration)[n]!.raw;
    expect(raw("TINYCLOUD SAN FRANCISCO US")).toEqual({ Date: "12/10/2024", "SerNo.": "7300000104", "Transaction Details": "TINYCLOUD SAN FRANCISCO US", "Reward Points": "21", "Intl. amount": "25.00 USD", Currency: "USD", Amount: "2,150.75", Card: "1001" });
    expect(raw("GREEN DAIRY PRIVATE LIM JAIPUR IN")).toMatchObject({ "Transaction Details": "GREEN DAIRY PRIVATE LIM JAIPUR IN", "Reward Points": "63" });
    expect(raw("SKYLINE BOOKS HTTP://WWW.SK IN", 2)).toMatchObject({ "Reward Points": "-624", Amount: "12,480.00 CR" });
    expect(raw("BLUE GROCER LUCKNOW IN")).toMatchObject({ Date: "02/10/2024", "Transaction date": "2024-10-02" });
    expect(raw("BLUE CINEMA LUCKNOW IN")).toMatchObject({ Card: "1028" });
    expect(raw("Late Payment Fee")).not.toHaveProperty("Intl. amount");
  });

  it("reads what the card earned from the EARNINGS block: earned and paid out, in money where the statement says they come as a balance", async () => {
    const r = await iciciCardStatement.parse(card, INR);
    // of the statement's own day, under the name the account has
    expect(cardFactsParam(r.card!)).toEqual({ date: "2024-11-03", product: "Skyline Credit Card", rewards: [{ programme: "Skyline Pay balance", unit: "money", earned: "191", redeemed: "191" }] });
    // Earned is the points beside the lines added up, the refund's taken off, both cards' lines
    const beside = r.rows.map((x) => printedPoints(x.raw)!);
    expect(beside).toHaveLength(13);
    expect(beside.reduce((a, b) => a.plus(b), D(0)).toFixed()).toBe("191");
    // a statement of refunds alone, one with no lines, and one whose lines do not reach its totals say theirs all the same
    expect(cardFactsParam((await iciciCardStatement.parse(credit, INR)).card!)).toEqual({ date: "2025-06-03", product: "Harbour Credit Card", rewards: [{ programme: "Harbour Pay balance", unit: "money", earned: "-45", redeemed: "-45" }] });
    expect(cardFactsParam((await iciciCardStatement.parse(empty, INR)).card!)).toEqual({ date: "2025-08-03", product: "Harbour Credit Card", rewards: [{ programme: "Harbour Pay balance", unit: "money", earned: "0", redeemed: "0" }] });
    expect(cardFactsParam((await iciciCardStatement.parse(misread, INR)).card!)).toMatchObject({ date: "2025-06-03", rewards: [{ earned: "-45" }] });
  });

  it("counts the earnings in points where no note says they are a balance, reads long figures, and says nothing where the block is not printed", async () => {
    const pages = await pdfPagesFor(card);
    let n = 10;
    const reread = async (change: (it: PdfTextItem) => PdfTextItem | null) => {
      const bare: ParseInput = { filename: "bare.pdf", bytes: new Uint8Array([7, 7, n++]) };
      primePdfPages(
        bare,
        pages.map((p) => ({ ...p, items: p.items.flatMap((it) => change(it) ?? []) })),
      );
      return iciciCardStatement.parse(bare, INR);
    };
    const whole = await iciciCardStatement.parse(card, INR);
    // the note is what makes them money
    const noNote = await reread((it) => (/Earnings will be in the form of/.test(it.str) ? null : it));
    expect(cardFactsParam(noNote.card!).rewards).toEqual([{ programme: "Skyline Pay balance", unit: "points", earned: "191", redeemed: "191" }]);
    // a comma in a long figure; each figure is the one under its own label
    let seen = 0;
    const long = await reread((it) => (it.str.trim() === "191" ? { ...it, str: seen++ === 0 ? "12,191" : "9,000" } : it));
    expect(cardFactsParam(long.card!).rewards).toEqual([{ programme: "Skyline Pay balance", unit: "money", earned: "12191", redeemed: "9000" }]);
    // no heading, or no figure under the labels: the card and its day, no rewards, and no note of it; the lines as they were
    for (const without of [await reread((it) => (it.str.trim() === "EARNINGS" ? null : it)), await reread((it) => (it.str.trim() === "191" ? null : it))]) {
      expect(cardFactsParam(without.card!)).toEqual({ date: "2024-11-03", product: "Skyline Credit Card" });
      expect(without.warnings).toEqual([]);
      expect(without.rows).toEqual(whole.rows);
    }
  });

  it("keeps a line's points however they are printed: a comma in a long count, a sign before it", async () => {
    const pages = await pdfPagesFor(card);
    const bare: ParseInput = { filename: "bare.pdf", bytes: new Uint8Array([7, 8, 9]) };
    const printed: Record<string, string> = { "624": "1,624", "59": "+59", "63": "+ 63" };
    primePdfPages(
      bare,
      pages.map((p, i) => (i === 0 ? { ...p, items: p.items.map((it) => ({ ...it, str: printed[it.str.trim()] ?? it.str })) } : p)),
    );
    const r = await iciciCardStatement.parse(bare, INR);
    expect(r.warnings).toEqual([]);
    const raw = (narration: string) => r.rows.find((x) => x.narration === narration)!.raw;
    expect(r.rows.filter((x) => x.raw["Intl. amount"] !== undefined).map((x) => x.narration)).toEqual(["TINYCLOUD SAN FRANCISCO US"]);
    expect([raw("SKYLINE BOOKS HTTP://WWW.SK IN")["Reward Points"], raw("GREEN DAIRY PRIVATE LIM JAIPUR IN")["Reward Points"]]).toEqual(["+59", "+ 63"]);
    expect(r.rows.map((x) => printedPoints(x.raw)?.toFixed() ?? null)).toEqual(["12", "0", "59", "63", "21", "1624", "-624", "0", "0", "6", "0", "30", "0"]);
  });

  it("ends the table at the note under its last line, and carries it onto a page that does not print its heading again", async () => {
    // the fixture prints a loan's table, with a dated line, under the note on its second page: 13 lines all the same
    const pages = await pdfPagesFor(card);
    expect(pages[1]!.items.some((it) => it.str.trim() === "11/09/2024")).toBe(true);
    const heading = /^(?:Date|SerNo\.|Transaction Details|Reward|Intl\.|Amount \(in|Points|amount)$/;
    const bare: ParseInput = { filename: "bare.pdf", bytes: new Uint8Array([1, 2, 3]) };
    primePdfPages(
      bare,
      pages.map((p, i) => (i === 1 ? { ...p, items: p.items.filter((it) => !heading.test(it.str.trim())) } : p)),
    );
    const r = await iciciCardStatement.parse(bare, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map((x) => x.narration)).toEqual((await iciciCardStatement.parse(card, INR)).rows.map((x) => x.narration));
    expect(r.rows).toHaveLength(13);
  });

  it("names the card by the number in the file's name, where the bank names the file by it", async () => {
    const r = await iciciCardStatement.parse({ ...card, filename: "statements/4000XXXXXXXX1001_123456_Retail_NORM.pdf" }, INR);
    expect(r.accountHints?.[0]).toMatchObject({ last4: "1001" });
    expect(r.accountIdentifiers).toEqual({ last4: "1001" });
  });

  it("reads a statement that ends in credit", async () => {
    const r = await iciciCardStatement.parse(credit, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      ["2025-05-06", "CARD_PAYMENT", "1250.00", "0.00", "CLICK TO PAY PAYMENT RECEIVED"],
      ["2025-05-24", "CARD_PAYMENT", "600.00", "-600.00", "BBPS Payment received"],
      ["2025-05-31", "CARD_PAYMENT", "900.00", "-1500.00", "BLUE GROCER LUCKNOW IN"],
    ]);
    expect(r.covers).toEqual({ from: "2025-05-04", to: "2025-06-03" });
    // "1,500.00 CR": the bank owes the cardholder
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2025-06-03", "-1500.00"]]);
    expect(r.accountHints?.[0]).toMatchObject({ last4: "2003", name: "Harbour Credit Card" });
  });

  it("takes the month ending on the statement date as its period where none is printed", async () => {
    // the fixture's own period is two months long; without it, the month to its statement date
    const pages = await pdfPagesFor(empty);
    const bare: ParseInput = { filename: "bare.pdf", bytes: new Uint8Array([4, 5, 6]) };
    primePdfPages(
      bare,
      pages.map((p) => ({ ...p, items: p.items.filter((it) => !/^Statement period/i.test(it.str)) })),
    );
    const r = await iciciCardStatement.parse(bare, INR);
    expect(r.warnings).toEqual([]);
    expect(r.covers).toEqual({ from: "2025-07-04", to: "2025-08-03" });
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2025-08-03", "-1500.00"]]);
  });

  it("reads a statement with no lines: the balance carried, nothing wrong", async () => {
    const r = await iciciCardStatement.parse(empty, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows).toEqual([]);
    expect(r.covers).toEqual({ from: "2025-06-04", to: "2025-08-03" });
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2025-08-03", "-1500.00"]]);
    // no line, so no card number among them: the account is named by the file where the bank names it so
    expect(r.accountHints).toEqual([{ institution: "ICICI Bank", accountType: "credit_card", currency: "INR", name: "Harbour Credit Card", part: "Harbour Credit Card" }]);
    const named = await iciciCardStatement.parse({ ...empty, filename: "4000XXXXXXXX2003_654321_Retail_NORM.pdf" }, INR);
    expect(named.accountIdentifiers).toEqual({ last4: "2003" });
  });

  it("says so when its lines do not reach the statement's own totals, as lines not read", async () => {
    const r = await iciciCardStatement.parse(misread, INR);
    expect(r.warnings).toEqual([
      "The statement's debits come to 1000.00, the debit lines read add up to 0.00: a line was missed or misread",
      "The statement's closing balance is -500.00, its previous balance and the lines read give -1500.00: a line was missed or misread",
    ]);
    expect(r.warnings.every(isUnreadNote)).toBe(true);
  });

  it("tells the bank's own charges from purchases", () => {
    for (const s of ["Late Payment Fee", "Card Replacement Fee", "IGST-CI@18%", "CGST-CI@9%", "Interest Charges", "FINANCE CHARGES", "Over Limit Fee"]) expect([s, isIciciCharge(s)]).toEqual([s, true]);
    for (const s of ["PARKING FEE DESK LUCKNOW IN", "BLUE GROCER LUCKNOW IN", "CLICK TO PAY PAYMENT RECEIVED", "GST SUVIDHA KENDRA LUCKNOW IN"]) expect([s, isIciciCharge(s)]).toEqual([s, false]);
  });
});
