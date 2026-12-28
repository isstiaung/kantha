// DBS Bank (Singapore) consolidated statements. Fixtures are synthetic (scripts/fixtures/dbs-consolidated-pdf.mjs): three months
// of one account that follow on from one another, in the bank's two printings, and one whose totals its lines do not reach.
// The statements made of pieces of text below are synthetic too: layouts the fixtures do not hold.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { primePdfPages } from "@/core/importers/bespoke/helpers";
import { detectAll } from "@/core/importers/bespoke/registry";
import type { ParseInput } from "@/core/importers/bespoke/types";
import { isUnreadNote } from "@/core/importers/folder";
import type { PdfPage } from "@/core/importers/pdf/extract";
import { balanceContinuity, openingBalanceFromRows } from "@/core/importers/toTransactions";
import { D as dec } from "@/core/model/decimal";
import { money } from "@/strings/format";
import { dbsConsolidated, dbsCurrency, dbsEntryDay, dbsStatementDay, isDbsConsolidatedText, withoutCardNumber } from "./consolidated";

const fixture = (area: string, name: string): ParseInput => ({ filename: name, bytes: new Uint8Array(readFileSync(join(process.cwd(), "fixtures", area, name))) });
const SCAN = { accountCurrency: "INR" };
const view = (r: { tradeDate: string; type: string; amount: { toFixed(n: number): string }; balance?: { toFixed(n: number): string }; narration?: string }) => [r.tradeDate, r.type, r.amount.toFixed(2), r.balance?.toFixed(2), r.narration];
/** Money as a reader's note shows it. */
const sgd = (amount: string) => money(dec(amount), "SGD");
const HINT = { institution: "DBS", accountType: "bank", currency: "SGD", part: "Autosave Account SGD", name: "Autosave Account", last4: "5678" };

// -- statements made of pieces of text at their places ------------------------------------------------------------------------

type Piece = [x: number, y: number, text: string];
const WIDTH = 4.5;
/** A figure set against the right edge of its column: Withdrawal 397, Deposit 476, Balance 550. */
const under = (edge: number, y: number, text: string): Piece => [edge - text.length * WIDTH, y, text];
const W = 397;
const D = 476;
const B = 550;

/** The later printing's first page, and its heading on a page of the table. */
const summary = (asAt: string): Piece[] => [
  [16, 764, "SG0000000 (08/2014) DBS Co. Reg. No. 000000000E GST Reg No: MR-0000000-0 / POSB Biz Reg No. 00000000A"],
  [401, 75, "Consolidated Statement"],
  [72, 107, "A B SAMPLE"],
  [34, 284, `Account Summary as at ${asAt}`],
];
const heading = (account: string, number: string): Piece[] => [
  [45, 166, account],
  [441, 166, `Account No. ${number}`],
  [45, 188, "Date"],
  [113, 188, "Description"],
  under(W, 188, "Withdrawal (-)"),
  under(D, 188, "Deposit (+)"),
  under(B, 188, "Balance"),
];

function statementOf(name: string, pages: Piece[][]): ParseInput {
  const made: PdfPage[] = pages.map((pieces, i) => ({ pageNumber: i + 1, width: 594, height: 792, items: pieces.map(([x, y, str]) => ({ str, x, y, width: str.length * WIDTH, fontSize: 9 })) }));
  const input: ParseInput = { filename: `${name}.pdf`, bytes: new TextEncoder().encode(name) };
  primePdfPages(input, made);
  return input;
}

describe("DBS consolidated statement (PDF)", () => {
  const january = fixture("dbs", "dbs_consolidated_january_like.pdf");
  const february = fixture("dbs", "dbs_consolidated_empty_like.pdf");
  const march = fixture("dbs", "dbs_consolidated_like.pdf");
  const misread = fixture("dbs", "dbs_consolidated_misread_like.pdf");

  it("is recognised by what it prints, by this reader only, and claims no other PDF", async () => {
    for (const input of [january, february, march, misread]) {
      // a file's name says nothing: the same pages under another name are the same statement
      expect(await dbsConsolidated.detect({ ...input, filename: "download.pdf" })).toBe(0.95);
      expect((await detectAll(input)).map((d) => d.parser.id)).toEqual(["dbs_consolidated_pdf"]);
    }
    for (const [area, name] of [
      ["axis", "axis_relationship_like.pdf"],
      ["hdfc", "hdfc_savings_like.pdf"],
      ["cards", "sbi_card_like.pdf"],
      ["retirement", "canara_ppf_like.pdf"],
      ["fixedincome", "stable_bonds_like.pdf"],
    ] as const) {
      expect(await dbsConsolidated.detect(fixture(area, name)), name).toBe(0);
    }
    expect(await dbsConsolidated.detect({ filename: "DBS consolidated statement.csv", bytes: new TextEncoder().encode("Date,Description\n") })).toBe(0);
    // every marker is needed: the bank, the title and the summary on the first page, the table's heading somewhere
    const first = "DBS Bank Ltd\nCONSOLIDATED STATEMENT\nACCOUNT SUMMARY | As at 31 Mar 2024";
    const table = "Date Description Withdrawal Deposit Balance";
    expect(isDbsConsolidatedText(first, `${first}\n${table}`)).toBe(true);
    expect(isDbsConsolidatedText(first, first)).toBe(false);
    expect(isDbsConsolidatedText(first.replace("DBS Bank Ltd", "Sample Bank Ltd"), `${first}\n${table}`)).toBe(false);
    expect(isDbsConsolidatedText(first.replace("CONSOLIDATED STATEMENT", "STATEMENT OF ACCOUNT"), `${first}\n${table}`)).toBe(false);
  });

  it("a table over two pages: every entry once, with its detail lines, typed as a bank's rows and adding up", async () => {
    const r = await dbsConsolidated.parse(march, SCAN);
    expect(r.warnings).toEqual([]);
    expect(r.accountHints).toEqual([HINT]);
    expect(r.accountIdentifiers).toEqual({ last4: "5678" });
    expect(r.covers).toEqual({ from: "2024-03-01", to: "2024-03-31" });
    expect(r.period).toBeUndefined();
    // the fixture prints a card's whole number on its card entries; no row keeps it, in its narration or in the line as printed
    expect(JSON.stringify(r.rows.map((row) => [row.narration, row.raw]))).not.toMatch(/\d{4}[- ]\d{4}[- ]\d{4}[- ]\d{4}/);
    expect(r.rows.map(view)).toEqual([
      ["2024-03-01", "WITHDRAWAL", "12.50", "2777.31", "Debit Card Transaction SAMPLE TRANSIT SI NG 27FEB xxxx-xxxx-xxxx-1007"],
      ["2024-03-02", "WITHDRAWAL", "9.00", "2768.31", "Debit Card Transaction BLUE CAB PTE LTD SI NG 01MAR xxxx-xxxx-xxxx-1007"],
      ["2024-03-02", "WITHDRAWAL", "127.50", "2640.81", "Point-of-Sale Transaction 0000003,RED BOOKS PTE LTD NETS"],
      ["2024-03-02", "WITHDRAWAL", "30.70", "2610.11", "Point-of-Sale Transaction 0000004,GREEN GROCER & SONS NETS"],
      ["2024-03-04", "DEPOSIT", "640.00", "3250.11", "GIRO Payments / Collections via GIRO SAMPLE TRADING CO PTE. LTD transfer 2 Other"],
      ["2024-03-05", "WITHDRAWAL", "2500.00", "750.11", "Advice Funds Transfer MB0000000000A12 0016OT0000000 Value Date : 05 Mar"],
      ["2024-03-09", "WITHDRAWAL", "1.00", "749.11", "Advice Funds Transfer 000-00000-1 : I-BANK"],
      ["2024-03-09", "DEPOSIT", "460.00", "1209.11", "Advice Funds Transfer I-BANK sample payer"],
      // after the page break: the heading, the currency line and the balance brought forward are no entries
      ["2024-03-12", "FEE", "2.00", "1207.11", "Service Charge"],
      ["2024-03-20", "WITHDRAWAL", "20.00", "1187.11", "Debit Card Transaction SAMPLE NOODLE BAR-SAMPLE SI NG 18MAR xxxx-xxxx-xxxx-1007"],
    ]);
    expect(r.rows.every((x) => x.currency === "SGD")).toBe(true);
    // the line with the month's last day and a balance only, and the dated line of the bank's table of eligible transactions
    // under the account's own, are no entries
    expect(r.rows.some((x) => /GIRO CREDIT/.test(x.narration ?? "") || x.tradeDate === "2024-03-31")).toBe(false);
    // what the statement prints of a row is kept: a balance only where it prints one
    expect(r.rows[1]!.raw).toEqual({ Date: "02 Mar", Description: "Debit Card Transaction BLUE CAB PTE LTD SI NG 01MAR xxxx-xxxx-xxxx-1007", Withdrawal: "9.00", Deposit: "", Balance: "" });
    expect(r.rows[4]!.raw).toMatchObject({ Date: "04 Mar", Withdrawal: "", Deposit: "640.00", Balance: "3,250.11" });
    expect(balanceContinuity(r.rows).breaks).toEqual([]);
    // the balance on the statement's own day, whatever day its last entry is
    expect(r.checkpoints.map((c) => [c.date, c.kind, c.value?.toFixed(2), c.currency])).toEqual([["2024-03-31", "balance", "1187.11", "SGD"]]);
  });

  it("an entry dated in the month before is booked on the statement's first day, its own day kept", async () => {
    const r = await dbsConsolidated.parse(march, SCAN);
    expect(r.rows[0]).toMatchObject({ tradeDate: "2024-03-01", raw: { Date: "29 Feb", "Transaction date": "2024-02-29" } });
    expect(r.rows.filter((x) => "Transaction date" in x.raw)).toHaveLength(1);
    // so the statement starts from the balance February closed on, the day February closed
    const opening = openingBalanceFromRows(r.rows)!;
    expect([opening.date, opening.balance.toFixed(2)]).toEqual(["2024-02-29", "2789.81"]);
  });

  it("a January statement's December entry is of the year before", async () => {
    const r = await dbsConsolidated.parse(january, SCAN);
    expect(r.warnings).toEqual([]);
    expect(r.covers).toEqual({ from: "2024-01-01", to: "2024-01-31" });
    expect(r.rows.map(view)).toEqual([
      ["2024-01-01", "WITHDRAWAL", "18.40", "1781.60", "Debit Card Transaction BLUE MART PTE LTD SI NG 30DEC xxxx-xxxx-xxxx-1007"],
      ["2024-01-04", "WITHDRAWAL", "42.00", "1739.60", "Point-of-Sale Transaction 0000001,GREEN GROCER PTE LTD NETS"],
      ["2024-01-04", "WITHDRAWAL", "100.00", "1639.60", "ATM Cash Withdrawal 0000002,SAMPLE JUNCTION B1"],
      ["2024-01-15", "DEPOSIT", "1150.00", "2789.60", "GIRO Payments / Collections via GIRO SAMPLE TRADING CO PTE. LTD transfer 1 Other"],
      ["2024-01-31", "INTEREST", "0.21", "2789.81", "Interest Earned"],
    ]);
    expect(r.rows[0]!.raw).toMatchObject({ Date: "31 Dec", "Transaction date": "2023-12-31" });
    const opening = openingBalanceFromRows(r.rows)!;
    expect([opening.date, opening.balance.toFixed(2)]).toEqual(["2023-12-31", "1800.00"]);
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2024-01-31", "2789.81"]]);
  });

  it("a month in which nothing happened is a statement of its month with a closing balance and no rows", async () => {
    const r = await dbsConsolidated.parse(february, SCAN);
    expect(r.rows).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.accountHints).toEqual([HINT]);
    expect(r.covers).toEqual({ from: "2024-02-01", to: "2024-02-29" });
    expect(r.checkpoints.map((c) => [c.date, c.kind, c.value?.toFixed(2), c.currency])).toEqual([["2024-02-29", "balance", "2789.81", "SGD"]]);
  });

  it("the three months follow on: each starts from the balance the one before closed on", async () => {
    const [a, b, c] = await Promise.all([january, february, march].map((f) => dbsConsolidated.parse(f, SCAN)));
    expect(b!.checkpoints[0]!.value!.eq(a!.checkpoints[0]!.value!)).toBe(true);
    expect(openingBalanceFromRows(c!.rows)!.balance.eq(b!.checkpoints[0]!.value!)).toBe(true);
  });

  it("a statement whose lines do not reach its own figures says so, in words the folder import holds it by", async () => {
    const r = await dbsConsolidated.parse(misread, SCAN);
    expect(r.warnings).toEqual([
      `The balance printed for 2024-03-31 is ${sgd("1087.11")}, the lines read give ${sgd("1187.11")}: a line was missed or misread`,
      `The statement's withdrawals come to ${sgd("2802.70")}, the withdrawal lines read add up to ${sgd("2702.70")}: a line was missed or misread`,
    ]);
    expect(r.warnings.every(isUnreadNote)).toBe(true);
  });

  it("read into an account: its own currency's part; another currency's account gets nothing and is told why", async () => {
    const sgd = await dbsConsolidated.parse(march, { accountCurrency: "SGD", account: { institution: "DBS", name: "SGD savings", type: "bank" } });
    expect(sgd.rows).toHaveLength(10);
    expect(sgd.warnings).toEqual([]);
    const inr = await dbsConsolidated.parse(march, { accountCurrency: "INR", account: { institution: "DBS", name: "Savings", type: "bank" } });
    expect(inr.rows).toEqual([]);
    expect(inr.checkpoints).toEqual([]);
    expect(inr.warnings).toEqual(["Nothing in this statement is in INR: it is in SGD"]);
    expect(inr.warnings.some(isUnreadNote)).toBe(false);
  });
});

describe("DBS consolidated statement: its days and currencies", () => {
  it("reads the statement's day, and gives a day without a year the latest year that is not after it", () => {
    expect(dbsStatementDay(["CONSOLIDATED STATEMENT", "ACCOUNT SUMMARY | As at 30 Jun 2024"])).toBe("2024-06-30");
    expect(dbsStatementDay(["Account Summary as at 30 Nov 2025"])).toBe("2025-11-30");
    expect(dbsStatementDay(["As at 31 Feb 2022", "nothing"])).toBeNull();
    expect(dbsEntryDay("31 May", "2024-06-30")).toBe("2024-05-31");
    expect(dbsEntryDay("30 Jun", "2024-06-30")).toBe("2024-06-30");
    expect(dbsEntryDay("31 Dec", "2023-01-31")).toBe("2022-12-31");
    expect(dbsEntryDay("02 Jan", "2023-01-31")).toBe("2023-01-02");
    // 29 February: the leap year before
    expect(dbsEntryDay("29 Feb", "2023-03-31")).toBe("2020-02-29");
    expect(dbsEntryDay("28/02/2023", "2023-02-28")).toBe("2023-02-28");
    expect(dbsEntryDay("31/02/2023", "2023-02-28")).toBeNull();
    expect(dbsEntryDay("Total", "2023-02-28")).toBeNull();
    expect(dbsEntryDay("12 Xyz", "2023-02-28")).toBeNull();
  });

  it("a card's number keeps its last four digits only; a date, an amount or a reference is left as printed", () => {
    expect(withoutCardNumber("Debit Card Transaction BLUE CAB PTE LTD SI NG 01MAR 4000-0000-0000-1007")).toBe("Debit Card Transaction BLUE CAB PTE LTD SI NG 01MAR xxxx-xxxx-xxxx-1007");
    expect(withoutCardNumber("CARD 4000 0000 0000 1007 REFUND")).toBe("CARD xxxx xxxx xxxx 1007 REFUND");
    expect(withoutCardNumber("3700-000000-01007")).toBe("3700-000000-01007");
    expect(withoutCardNumber("REF 20230301-0001 12,345.00 Value Date : 01/03/2023")).toBe("REF 20230301-0001 12,345.00 Value Date : 01/03/2023");
    // a run of digits with no groups is not taken for a card's number
    expect(withoutCardNumber("REF 4000000000001007")).toBe("REF 4000000000001007");
  });

  it("names a currency by its words, or takes a code as it is", () => {
    expect(dbsCurrency("SINGAPORE DOLLAR")).toBe("SGD");
    expect(dbsCurrency("UNITED STATES DOLLAR")).toBe("USD");
    expect(dbsCurrency("US DOLLAR")).toBe("USD");
    expect(dbsCurrency("STERLING POUND")).toBe("GBP");
    expect(dbsCurrency("JAPANESE YEN")).toBe("JPY");
    expect(dbsCurrency("EUR")).toBe("EUR");
    expect(dbsCurrency("SAMPLE POINTS")).toBeNull();
  });
});

describe("DBS consolidated statement: layouts the fixtures do not hold (synthetic)", () => {
  it("the later printing with entries: days with their year, one line for the totals and the closing balance", async () => {
    const input = statementOf("later-with-entries", [
      summary("30 Jun 2022"),
      [
        ...heading("DBS Autosave Account", "012-34567-8"),
        [53, 218, "CURRENCY: SINGAPORE DOLLAR"],
        [113, 243, "Balance Brought Forward"],
        under(B, 243, "SGD 812.40"),
        [45, 261, "31/05/2022"],
        [113, 261, "Interest Earned"],
        under(D, 261, "0.05"),
        under(B, 261, "812.45"),
        [45, 280, "06/06/2022"],
        [113, 280, "Debit Card Transaction"],
        under(W, 280, "112.45"),
        under(B, 280, "700.00"),
        [113, 290, "BLUE MART PTE LTD SI NG 04JUN"],
        [45, 310, "30/06/2022"],
        under(B, 310, "700.00"),
        [113, 330, "Total Balance Carried Forward in SGD:"],
        under(W, 330, "112.45"),
        under(D, 330, "0.05"),
        under(B, 330, "700.00"),
        [41, 771, "Transaction Details as of 30 Jun 2022"],
        [511, 771, "Page 2 of 3"],
      ],
    ]);
    expect(await dbsConsolidated.detect(input)).toBe(0.95);
    const r = await dbsConsolidated.parse(input, SCAN);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      ["2022-06-01", "INTEREST", "0.05", "812.45", "Interest Earned"],
      ["2022-06-06", "WITHDRAWAL", "112.45", "700.00", "Debit Card Transaction BLUE MART PTE LTD SI NG 04JUN"],
    ]);
    expect(r.rows[0]!.raw).toMatchObject({ Date: "31/05/2022", "Transaction date": "2022-05-31" });
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2022-06-30", "700.00"]]);
    expect(r.covers).toEqual({ from: "2022-06-01", to: "2022-06-30" });
  });

  const twoCurrencies = () =>
    statementOf("two-currencies", [
      summary("30 Jun 2022"),
      [
        ...heading("DBS Autosave Account", "012-34567-8"),
        [53, 218, "CURRENCY: SINGAPORE DOLLAR"],
        [113, 243, "Balance Brought Forward"],
        under(B, 243, "SGD 700.00"),
        [45, 261, "12/06/2022"],
        [113, 261, "Advice Funds Transfer"],
        under(W, 261, "200.00"),
        under(B, 261, "500.00"),
        [113, 271, "I-BANK"],
        [113, 290, "Total Balance Carried Forward in SGD:"],
        under(W, 290, "200.00"),
        under(D, 290, "0.00"),
        under(B, 290, "500.00"),
        [53, 320, "CURRENCY: UNITED STATES DOLLAR"],
        [113, 345, "Balance Brought Forward"],
        under(B, 345, "USD 0.00"),
        [45, 363, "12/06/2022"],
        [113, 363, "Advice Funds Transfer"],
        under(D, 363, "148.00"),
        under(B, 363, "148.00"),
        [113, 373, "I-BANK"],
        [113, 392, "Total Balance Carried Forward in USD:"],
        under(W, 392, "0.00"),
        under(D, 392, "148.00"),
        under(B, 392, "148.00"),
      ],
    ]);

  it("two currencies of one account are two parts, each read in its own currency and never added together", async () => {
    const scan = await dbsConsolidated.parse(twoCurrencies(), SCAN);
    expect(scan.warnings).toEqual([]);
    expect(scan.accountHints).toEqual([
      { institution: "DBS", accountType: "bank", currency: "SGD", part: "Autosave Account SGD", name: "Autosave Account", last4: "5678" },
      { institution: "DBS", accountType: "bank", currency: "USD", part: "Autosave Account USD", name: "Autosave Account", last4: "5678" },
    ]);
    // the folder's first reading sees every part, each row in its own currency
    expect(scan.rows.map((x) => [x.currency, x.type, x.amount.toFixed(2), x.balance?.toFixed(2)])).toEqual([
      ["SGD", "WITHDRAWAL", "200.00", "500.00"],
      ["USD", "DEPOSIT", "148.00", "148.00"],
    ]);
    // a part read for its account: only its own rows and its own closing balance
    const usd = await dbsConsolidated.parse(twoCurrencies(), { accountCurrency: "USD", part: "Autosave Account USD" });
    expect(usd.rows.map((x) => [x.currency, x.type, x.amount.toFixed(2)])).toEqual([["USD", "DEPOSIT", "148.00"]]);
    expect(usd.checkpoints.map((c) => [c.value?.toFixed(2), c.currency])).toEqual([["148.00", "USD"]]);
    // read by hand into an account: the part in the account's currency
    const sgd = await dbsConsolidated.parse(twoCurrencies(), { accountCurrency: "SGD", account: { institution: "DBS", name: "Anything", type: "bank" } });
    expect(sgd.rows.map((x) => [x.currency, x.amount.toFixed(2)])).toEqual([["SGD", "200.00"]]);
    expect(sgd.checkpoints.map((c) => [c.value?.toFixed(2), c.currency])).toEqual([["500.00", "SGD"]]);
  });

  it("two accounts in one statement are told apart, by their numbers when they share a name and a currency", async () => {
    const table = (y: number, opening: string): Piece[] => [
      [53, y, "CURRENCY: SINGAPORE DOLLAR"],
      [113, y + 20, "Balance Brought Forward"],
      under(B, y + 20, opening),
      [113, y + 40, "Total Balance Carried Forward in SGD:"],
      under(W, y + 40, "0.00"),
      under(D, y + 40, "0.00"),
      under(B, y + 40, opening),
    ];
    const input = statementOf("two-accounts", [
      summary("30 Jun 2022"),
      [...heading("POSB Savings Account", "111-22222-3"), ...table(218, "10.00")],
      [...heading("POSB Savings Account", "444-55555-6"), ...table(218, "20.00")],
      [...heading("DBS Autosave Account", "012-34567-8"), ...table(218, "30.00")],
    ]);
    const scan = await dbsConsolidated.parse(input, SCAN);
    expect(scan.accountHints?.map((h) => [h.name, h.part, h.last4])).toEqual([
      ["Savings Account 2223", "Savings Account 2223 SGD", "2223"],
      ["Savings Account 5556", "Savings Account 5556 SGD", "5556"],
      ["Autosave Account", "Autosave Account SGD", "5678"],
    ]);
    const second = await dbsConsolidated.parse(input, { accountCurrency: "SGD", part: "Savings Account 5556 SGD" });
    expect(second.checkpoints.map((c) => c.value?.toFixed(2))).toEqual(["20.00"]);
    expect(second.accountIdentifiers).toEqual({ last4: "5556" });
    // by hand, into an account named as one of them: that one; into one that names none of three in its currency: nothing
    const named = await dbsConsolidated.parse(input, { accountCurrency: "SGD", account: { institution: "DBS", name: "autosave account", type: "bank" } });
    expect(named.checkpoints.map((c) => c.value?.toFixed(2))).toEqual(["30.00"]);
    const unnamed = await dbsConsolidated.parse(input, { accountCurrency: "SGD", account: { institution: "DBS", name: "SGD savings", type: "bank" } });
    expect(unnamed.checkpoints).toEqual([]);
    expect(unnamed.warnings).toHaveLength(1);
    expect(unnamed.warnings.every(isUnreadNote)).toBe(true);
  });

  it("a part whose currency is not known, or not printed, is not read, and the statement is held", async () => {
    const part = (currency: Piece[]): ParseInput =>
      statementOf(`currency-${currency.length}`, [
        summary("30 Jun 2022"),
        [...heading("DBS Autosave Account", "012-34567-8"), ...currency, [113, 243, "Balance Brought Forward"], under(B, 243, "5.00"), [113, 284, "Total Balance Carried Forward:"], under(B, 284, "5.00")],
      ]);
    const unknown = await dbsConsolidated.parse(part([[53, 218, "CURRENCY: SAMPLE POINTS"]]), SCAN);
    expect(unknown.rows).toEqual([]);
    expect(unknown.accountHints).toEqual([]);
    expect(unknown.warnings).toEqual(['The currency "SAMPLE POINTS" of DBS Autosave Account was not recognised: its lines were not read']);
    const none = await dbsConsolidated.parse(part([]), SCAN);
    expect(none.warnings).toEqual(["The statement prints no currency for DBS Autosave Account: its lines were not read"]);
    expect([...unknown.warnings, ...none.warnings].every(isUnreadNote)).toBe(true);
  });

  it("a line it cannot place holds the statement: an entry with no amount, a missing line after a page break", async () => {
    const input = statementOf("unplaced", [
      summary("30 Jun 2022"),
      [
        ...heading("DBS Autosave Account", "012-34567-8"),
        [53, 218, "CURRENCY: SINGAPORE DOLLAR"],
        [113, 243, "Balance Brought Forward"],
        under(B, 243, "100.00"),
        [45, 261, "05/06/2022"],
        [113, 261, "Debit Card Transaction"],
        under(W, 261, "10.00"),
        [45, 280, "06/06/2022"],
        [113, 280, "Point-of-Sale Transaction"],
        [113, 300, "Balance Carried Forward"],
        under(B, 300, "90.00"),
      ],
      [
        ...heading("DBS Autosave Account", "012-34567-8"),
        [53, 218, "CURRENCY: SINGAPORE DOLLAR"],
        [113, 243, "Balance Brought Forward"],
        under(B, 243, "70.00"),
        [113, 284, "Total Balance Carried Forward in SGD:"],
        under(W, 284, "30.00"),
        under(D, 284, "0.00"),
        under(B, 284, "70.00"),
      ],
    ]);
    const r = await dbsConsolidated.parse(input, SCAN);
    expect(r.rows).toHaveLength(1);
    expect(r.warnings).toEqual([
      'Line "06/06/2022 Point-of-Sale Transaction": could not read its amount (none is printed under Withdrawal or Deposit); skipped',
      `A balance brought forward is ${sgd("70")}, the lines read before it give ${sgd("90")}: a line was missed or misread`,
      `The statement's withdrawals come to ${sgd("30")}, the withdrawal lines read add up to ${sgd("10")}: a line was missed or misread`,
    ]);
    expect(r.warnings.every(isUnreadNote)).toBe(true);
  });

  it("a statement with no date or no table it can read says so", async () => {
    const noTable = await dbsConsolidated.parse(statementOf("no-table", [summary("30 Jun 2022")]), SCAN);
    expect(noTable.warnings).toEqual(["The statement's account table could not be read: nothing was read from it"]);
    const noDate = await dbsConsolidated.parse(statementOf("no-date", [[[34, 284, "Account Summary"]]]), SCAN);
    expect(noDate.warnings).toEqual(["The statement's date could not be read: nothing was read from it"]);
    expect([...noTable.warnings, ...noDate.warnings].every(isUnreadNote)).toBe(true);
  });
});
