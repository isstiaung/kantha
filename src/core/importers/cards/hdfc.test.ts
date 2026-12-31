// HDFC Bank credit card statements, the older and the newer layout. Fixtures are synthetic
// (scripts/fixtures/hdfc-card-pdf.mjs).
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fixtureInput } from "@/core/importers/readerFixtures";
import { detectAll } from "@/core/importers/bespoke/registry";
import { isUnreadNote } from "@/core/importers/folder";
import { D } from "@/core/model/decimal";
import { balanceContinuity, openingBalanceFromRows } from "@/core/importers/toTransactions";
import { allLines, pdfPagesFor, type TextLine } from "@/core/importers/bespoke/helpers";
import { cardFactsParam } from "./facts";
import { hdfcCardFacts, hdfcCardStatement, hdfcProductName, isHdfcCardStatementText } from "./hdfc";

const INR = { accountCurrency: "INR" };
const view = (r: { tradeDate: string; type: string; amount: { toFixed(n: number): string }; balance?: { toFixed(n: number): string }; narration?: string }) => [r.tradeDate, r.type, r.amount.toFixed(2), r.balance?.toFixed(2), r.narration];
const FIXTURES = ["hdfc_older_like.pdf", "hdfc_older_first_like.pdf", "hdfc_older_stays_like.pdf", "hdfc_newer_like.pdf", "hdfc_newer_credit_like.pdf", "hdfc_newer_empty_like.pdf", "hdfc_newer_miles_like.pdf", "hdfc_misread_like.pdf"];
/** What a statement prints of the card, as an import records it: figures as text, nothing absent written. */
const factsOf = async (name: string) => {
  const r = await hdfcCardStatement.parse(fixtureInput("cards", name), INR);
  return { warnings: r.warnings, card: r.card ? cardFactsParam(r.card) : null };
};

describe("HDFC Bank card statement (PDF)", () => {
  const older = fixtureInput("cards", "hdfc_older_like.pdf");
  const first = fixtureInput("cards", "hdfc_older_first_like.pdf");
  const newer = fixtureInput("cards", "hdfc_newer_like.pdf");

  it("is recognised in both layouts, by this reader only, and claims no other PDF", async () => {
    for (const name of FIXTURES) {
      const input = fixtureInput("cards", name);
      expect(await hdfcCardStatement.detect(input)).toBe(0.95);
      expect((await detectAll(input)).map((d) => d.parser.id)).toEqual(["hdfc_card_pdf"]);
    }
    for (const [area, name] of [
      ["retirement", "canara_ppf_like.pdf"],
      ["fixedincome", "stable_bonds_like.pdf"],
    ] as const) {
      expect(await hdfcCardStatement.detect(fixtureInput(area, name))).toBe(0);
    }
    // no other issuer's card statement
    for (const name of readdirSync(join(process.cwd(), "fixtures", "cards")).filter((n) => n.endsWith(".pdf") && !n.startsWith("hdfc_"))) {
      expect([name, await hdfcCardStatement.detect(fixtureInput("cards", name))]).toEqual([name, 0]);
    }
    // a bank statement whose narration names the card is not its statement, nor is another issuer's card statement
    expect(isHdfcCardStatementText("HDFC Bank\nStatement of Account\n01/04/26 CC 000012XXXXXX3401 AUTOPAY HDFC BANK CREDIT CARD STATEMENT 5,000.00")).toBe(false);
    expect(isHdfcCardStatementText("Sample Bank Credit Card Statement\nPREVIOUS STATEMENT DUES\nTOTAL AMOUNT DUE")).toBe(false);
  });

  it("reads the older layout over two pages: charges, credits, instalments, both tables, what is owed after each", async () => {
    const r = await hdfcCardStatement.parse(older, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      // dated the 6th, the day the statement before was made: booked on this one's first day
      ["2022-08-07", "FEE", "13.50", "8425.85", "SGST-VPS2221812345678-RATE 9.0 -27 (Ref# 09999999980000000001)"],
      ["2022-08-07", "FEE", "13.50", "8439.35", "CGST-VPS2221812345678-RATE 9.0 -27 (Ref# 09999999980000000001)"],
      ["2022-08-07", "CARD_SPEND", "1640.00", "10079.35", "THE SAMPLE KITCHEN PUNE"],
      ["2022-08-09", "CARD_SPEND", "3725.50", "13804.85", "PAY*Blue Grocer MUMBAI"],
      ["2022-08-14", "CARD_SPEND", "3000.00", "16804.85", "1234 SAMPLE MAIN ROAD PUNE"],
      ["2022-08-15", "FEE", "300.00", "17104.85", "CASH ADVANCE FEE (Ref# 09999999980000000002)"],
      ["2022-08-15", "FEE", "27.00", "17131.85", "CGST-VPS2222712345678-RATE 9.0 -27 (Ref# 09999999980000000002)"],
      ["2022-08-15", "FEE", "27.00", "17158.85", "SGST-VPS2222712345678-RATE 9.0 -27 (Ref# 09999999980000000002)"],
      // a merchant's line carries no reference of the bank's: a purchase, whatever its name says
      ["2022-08-20", "CARD_SPEND", "320.00", "17478.85", "GREEN CLUB FEES COUNTER NAGPUR"],
      ["2022-08-22", "CARD_PAYMENT", "9.00", "17469.85", "PETRO SURCHARGE WAIVER"],
      ["2022-08-24", "CARD_PAYMENT", "8412.00", "9057.85", "IMPS PMT 000000000000 0000 (Ref# 09999999980000000003)"],
      ["2022-08-27", "CARD_PAYMENT", "1250.00", "7807.85", "Blue Stays India Jaipur"],
      ["2022-08-28", "CARD_SPEND", "480.00", "8287.85", "RED CINEMA PUNE"],
      ["2022-09-02", "CARD_SPEND", "1512.90", "9800.75", "SKYFLARE SAN FRANCISCO"],
      ["2022-09-04", "CARD_PAYMENT", "830.00", "8970.75", "RECORD SHOP PL BERLIN"],
      // finance charges are a line like any other; an instalment's interest and fee are the bank's, its principal the purchase
      ["2022-09-06", "FEE", "41.30", "9012.05", "FINANCE CHARGES (Ref# 09999999980000000004)"],
      ["2022-09-06", "FEE", "187.45", "9199.50", "MER EMI ,INT NBR:02,000012345678 (Ref# 09999999980000000005)"],
      ["2022-09-06", "CARD_SPEND", "3410.25", "12609.75", "M-SAMPLE PAYMENTS ,P:02,0000123 (Ref# 09999999980000000006)"],
      ["2022-09-06", "FEE", "149.00", "12758.75", "MER EMI ,PROCNG FEE,000012345678 (Ref# 09999999980000000007)"],
      // a cashback is the bank's own entry and a credit like any other
      ["2022-09-06", "CARD_PAYMENT", "50.00", "12708.75", "5% Cashback Sample Business Spends (Ref# 09999999980000000009)"],
      ["2022-09-06", "FEE", "52.95", "12761.70", "CONSOLIDATED FCY MARKUP FEE (Ref# MT222490000000008)"],
    ]);
    // the statement's own figures: what was owed before it, and on its day to the paisa (it prints 12,762.00 to pay)
    expect(openingBalanceFromRows(r.rows)).toMatchObject({ date: "2022-08-06", balance: D("8412.35"), liability: true });
    expect(r.checkpoints.map((c) => [c.date, c.kind, c.value?.toFixed(2)])).toEqual([["2022-09-06", "balance", "12761.70"]]);
    expect(balanceContinuity(r.rows).breaks).toEqual([]);
    // the older layout prints no period: the month ending on the statement's day
    expect(r.covers).toEqual({ from: "2022-08-07", to: "2022-09-06" });
    expect(r.accountHints).toEqual([{ institution: "HDFC Bank", accountType: "credit_card", currency: "INR", last4: "3401", name: "Sample Gold MasterCard", part: "Sample Gold MasterCard" }]);
    expect(r.accountIdentifiers).toEqual({ last4: "3401" });
  });

  it("keeps what an older line says beside its amount: its own day and time, reward points, the foreign amount, whose card", async () => {
    const r = await hdfcCardStatement.parse(older, INR);
    const raw = (narration: string) => r.rows.find((x) => x.narration === narration)!.raw;
    expect(raw("THE SAMPLE KITCHEN PUNE")).toEqual({ Date: "06/08/2022 20:14:09", Description: "THE SAMPLE KITCHEN PUNE", Amount: "1,640.00", "Reward Points": "44", Section: "domestic", Cardholder: "A B SAMPLE", "Transaction date": "2022-08-06" });
    // the first foreign line follows a "null" the layout leaves before its date
    expect(raw("SKYFLARE SAN FRANCISCO")).toEqual({ Date: "02/09/2022 13:26:48", Description: "SKYFLARE SAN FRANCISCO", Amount: "1,512.90", "Foreign Amount": "18.00", Currency: "USD", "Reward Points": "40", Section: "international", Cardholder: "A B SAMPLE" });
    expect(raw("RECORD SHOP PL BERLIN")).toMatchObject({ Amount: "830.00 Cr", "Foreign Amount": "15.00", Currency: "EUR", "Reward Points": "-20" });
    expect(raw("RED CINEMA PUNE")).toMatchObject({ Cardholder: "A B SAMPLE", Section: "domestic" });
    expect(raw("Blue Stays India Jaipur")).toMatchObject({ Amount: "1,250.00 Cr", "Reward Points": "-32" });
  });

  it("reads the older layout's first form: no times, no points, loose figures above the name, a card's first statement", async () => {
    const r = await hdfcCardStatement.parse(first, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      ["2019-03-18", "CARD_SPEND", "714.30", "714.30", "SKYFLARE 415-0000000"],
      ["2019-03-19", "CARD_SPEND", "1875.00", "2589.30", "Blue Sports Store NAGPUR"],
      ["2019-03-20", "FEE", "2.25", "2591.55", "CGST-VPS1907912345678-RATE 9.0 -27 (Ref# MT190790000000001)"],
      ["2019-03-20", "CARD_SPEND", "640.00", "3231.55", "THE SAMPLE CORNER PUNE"],
      ["2019-03-20", "FEE", "2.25", "3233.80", "SGST-VPS1907912345678-RATE 9.0 -27 (Ref# MT190790000000001)"],
      ["2019-04-02", "FEE", "25.00", "3258.80", "CONSOLIDATED FCY MARKUP FEE (Ref# MT190920000000002)"],
    ]);
    expect(r.rows[0]!.raw).toEqual({ Date: "18/03/2019", Description: "SKYFLARE 415-0000000", Amount: "714.30", "Foreign Amount": "9.50", Currency: "USD", Section: "international", Cardholder: "A B SAMPLE" });
    expect(r.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2019-04-02", "3258.80"]]);
    expect(r.covers).toEqual({ from: "2019-03-03", to: "2019-04-02" });
    expect(r.accountHints?.[0]).toMatchObject({ last4: "3400", name: "Sample Gold Start MasterCard" });
  });

  it("reads the newer layout: its printed period, a table set to the right on page one, descriptions printed around their rows, a + before a credit", async () => {
    const r = await hdfcCardStatement.parse(newer, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      ["2025-12-11", "FEE", "16.20", "41224.60", "CGST-VPS2534412345678-RATE 9.0 -27 (Ref# ST253450000000001)"],
      ["2025-12-11", "FEE", "16.20", "41240.80", "SGST-VPS2534412345678-RATE 9.0 -27 (Ref# ST253450000000001)"],
      ["2025-12-14", "CARD_SPEND", "745.80", "41986.60", "BLUE GROCERMUMBAI"],
      ["2025-12-14", "CARD_SPEND", "1320.45", "43307.05", "GREEN DAIRYPUNE"],
      ["2025-12-14", "CARD_SPEND", "5890.00", "49197.05", "PAY*Sample Fitness CoMumbai"],
      ["2025-12-15", "CARD_SPEND", "1836.00", "51033.05", "RED CAFEPUNE"],
      ["2025-12-16", "CARD_SPEND", "4800.00", "55833.05", "M S SAMPLE CLINICPUNE"],
      ["2025-12-22", "CARD_SPEND", "872.50", "56705.55", "SKYFLARE.COMDUBLIN"],
      ["2025-12-27", "CARD_PAYMENT", "41208.00", "15497.55", "CREDIT CARD PAYMENTNet Banking (Ref# ST253610000000002)"],
      ["2025-12-30", "CARD_PAYMENT", "9.00", "15488.55", "PETRO SURCHARGE WAIVER"],
      ["2026-01-02", "CARD_PAYMENT", "1250.00", "14238.55", "BLUE STAYSJAIPUR"],
      ["2026-01-06", "CARD_SPEND", "8340.00", "22578.55", "SAMPLE HANDLOOMSNAGPUR"],
      ["2026-01-10", "FEE", "1500.00", "24078.55", "RENEWAL MEMBERSHIP FEE (Ref# 000000000000003)"],
      ["2026-01-10", "FEE", "30.54", "24109.09", "CONSOLIDATED FCY MARKUP FEE (Ref# MT260100000000004)"],
    ]);
    expect(openingBalanceFromRows(r.rows)).toMatchObject({ date: "2025-12-10", balance: D("41208.4"), liability: true });
    expect(r.checkpoints.map((c) => [c.date, c.kind, c.value?.toFixed(2)])).toEqual([["2026-01-10", "balance", "24109.09"]]);
    expect(balanceContinuity(r.rows).breaks).toEqual([]);
    expect(r.covers).toEqual({ from: "2025-12-11", to: "2026-01-10" });
    expect(r.accountHints).toEqual([{ institution: "HDFC Bank", accountType: "credit_card", currency: "INR", last4: "3402", name: "Sample Gold", part: "Sample Gold" }]);
    expect(r.accountIdentifiers).toEqual({ last4: "3402" });

    const raw = (narration: string) => r.rows.find((x) => x.narration === narration)!.raw;
    expect(raw("SKYFLARE.COMDUBLIN")).toEqual({ Date: "22/12/2025 | 08:31", Description: "SKYFLARE.COMDUBLIN", Amount: "872.50", "Foreign Amount": "10.00", Currency: "USD", "Reward Points": "+20", Section: "international", Cardholder: "A B SAMPLE" });
    expect(raw("M S SAMPLE CLINICPUNE")).toMatchObject({ Cardholder: "SAMPLE OFFICE", EMI: "can be converted", "Reward Points": "+120" });
    expect(raw("BLUE STAYSJAIPUR")).toMatchObject({ Amount: "+ 1,250.00", "Reward Points": "-32" });
    expect(raw("CGST-VPS2534412345678-RATE 9.0 -27 (Ref# ST253450000000001)")).toMatchObject({ Date: "10/12/2025| 00:00", "Transaction date": "2025-12-10", Section: "domestic" });
    expect(raw("CONSOLIDATED FCY MARKUP FEE (Ref# MT260100000000004)")).toMatchObject({ Section: "international" });
  });

  it("reads a credit balance, and a statement with no lines at all", async () => {
    const credit = await hdfcCardStatement.parse(fixtureInput("cards", "hdfc_newer_credit_like.pdf"), INR);
    expect(credit.warnings).toEqual([]);
    expect(credit.rows.map(view)).toEqual([["2025-10-18", "CARD_PAYMENT", "6205.00", "-0.18", "BPPY CC PAYMENT DP015291000000AbCdE (Ref# ST252910000000005)"]]);
    // "-0.18": the bank owes the cardholder
    expect(credit.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2025-11-12", "-0.18"]]);
    // a co-branded card's title is printed in pieces around a registered mark: the partner's name is the card's
    expect(credit.accountHints?.[0]).toMatchObject({ last4: "3403", name: "Sample Miles" });

    const empty = await hdfcCardStatement.parse(fixtureInput("cards", "hdfc_newer_empty_like.pdf"), INR);
    expect(empty.warnings).toEqual([]);
    expect(empty.rows).toEqual([]);
    expect(empty.checkpoints.map((c) => [c.date, c.value?.toFixed(2)])).toEqual([["2025-12-12", "-0.18"]]);
    expect(empty.covers).toEqual({ from: "2025-11-13", to: "2025-12-12" });
    expect(empty.accountHints?.[0]).toMatchObject({ last4: "3403", name: "Sample Miles" });
  });

  it("says so when its lines do not reach the statement's own totals, as lines not read", async () => {
    const r = await hdfcCardStatement.parse(fixtureInput("cards", "hdfc_misread_like.pdf"), INR);
    expect(r.warnings).toEqual([
      "The statement's debits come to 26367.69, the debit lines read add up to 25367.69: a line was missed or misread",
      "The statement's closing balance is 25109.09, its previous balance and the lines read give 24109.09: a line was missed or misread",
    ]);
    expect(r.warnings.every(isUnreadNote)).toBe(true);
  });

  it("reads the older layout's points: the balance after a loose digit, the bonus lines as labelled with their total, the cashback's total", async () => {
    expect(await factsOf("hdfc_older_like.pdf")).toEqual({
      warnings: [],
      card: {
        date: "2022-09-06",
        product: "Sample Gold MasterCard",
        rewards: [
          {
            programme: "Reward Points",
            unit: "points",
            // "3 | 1,200 | 299 | 100 | 72 | 1,327 | 15 | 0": the last seven, the points expiring in 30 days the sixth
            opening: "1200",
            earned: "299",
            redeemed: "100",
            adjusted: "72",
            closing: "1327",
            expiring: "15",
            // a reversal is printed with its minus, a marker line of one point is a line; the total is printed "79.00"
            bonus: [
              { label: "Rev Sample Points_on_Grocery", points: "-20" },
              { label: "Sample Points_on_Grocery", points: "58" },
              { label: "SAMPLE LOUNGE ELIGIBLE", points: "1" },
              { label: "2X RP Sample_Air _Hotels", points: "40" },
            ],
            bonusTotal: "79",
          },
        ],
        given: [{ kind: "cashback", amount: "50" }],
      },
    });
  });

  it("reads the first form's points under its plain headings, and no bonus points where none are printed", async () => {
    expect(await factsOf("hdfc_older_first_like.pdf")).toEqual({
      warnings: [],
      card: { date: "2019-04-02", product: "Sample Gold Start MasterCard", rewards: [{ programme: "Reward Points", unit: "points", opening: "0", earned: "84", redeemed: "0", adjusted: "0", closing: "84", expiring: "0" }] },
    });
  });

  it("reads a partner's programme in the older layout: what went to the partner as redeemed, and the cycle before as the days it was earned over", async () => {
    const r = await hdfcCardStatement.parse(fixtureInput("cards", "hdfc_older_stays_like.pdf"), INR);
    expect(r.warnings).toEqual([]);
    // the partner's column of points is empty, its notes and summaries are no lines
    expect(r.rows.map(view)).toEqual([
      ["2025-03-25", "CARD_SPEND", "2450.00", "7450.00", "BLUE GROCER MUMBAI"],
      ["2025-04-02", "CARD_SPEND", "860.00", "8310.00", "RED CAFE PUNE"],
      ["2025-04-10", "CARD_PAYMENT", "5000.00", "3310.00", "NETBANKING TRANSFER (Ref# 09999999980000000011)"],
      ["2025-04-12", "FEE", "2500.00", "5810.00", "FIRST YEAR MEMBERSHIP FEE (Ref# 09999999980000000012)"],
      ["2025-04-12", "FEE", "225.00", "6035.00", "CGST-VPS2510212345678-RATE 9.0 -27 (Ref# 09999999980000000012)"],
      ["2025-04-12", "FEE", "225.00", "6260.00", "SGST-VPS2510212345678-RATE 9.0 -27 (Ref# 09999999980000000012)"],
    ]);
    expect(r.rows.some((x) => "Reward Points" in x.raw)).toBe(false);
    expect(r.covers).toEqual({ from: "2025-03-19", to: "2025-04-18" });
    expect(r.accountHints?.[0]).toMatchObject({ last4: "3404", name: "Sample Stays" });
    expect(cardFactsParam(r.card!)).toEqual({
      date: "2025-04-18",
      product: "Sample Stays",
      rewards: [
        {
          // "Sample Stays Summary" is of the partner's points
          programme: "Sample Stays Points",
          unit: "points",
          opening: "0",
          earned: "1480",
          redeemed: "1480",
          adjusted: "0",
          closing: "0",
          bonus: [
            { label: "2_Sample_Stays_Grocery_Core", points: "71" },
            { label: "Retail Spends Greater 15K", points: "1" },
            { label: "4_Sample_Stays_All_spends", points: "1408" },
          ],
          bonusTotal: "1480",
          // "earned in the previous statement cycle": the month that ended the day before this statement's began; the same
          // note's "settled in previous calendar month" is not about when they were earned
          earnedOver: { from: "2025-02-19", to: "2025-03-18" },
        },
      ],
    });
  });

  it("reads the newer layout's points: what is left under the programme's name, each figure under its heading, the points expiring, the bonus lines in pts", async () => {
    expect(await factsOf("hdfc_newer_like.pdf")).toEqual({
      warnings: [],
      card: {
        date: "2026-01-10",
        product: "Sample Gold",
        rewards: [
          {
            programme: "Reward Points",
            unit: "points",
            opening: "2160",
            earned: "650",
            redeemed: "400",
            adjusted: "32",
            closing: "2378",
            expiring: "120",
            bonus: [
              { label: "FCYConversion", points: "1" },
              { label: "Sample Points_on_Grocery", points: "133" },
              { label: "Sample Points_on_Utility", points: "100" },
            ],
            bonusTotal: "234",
          },
        ],
      },
    });
    // the statement's figures agree with themselves: the points beside its lines and its bonus lines are what it says was earned
    const r = await hdfcCardStatement.parse(newer, INR);
    const beside = r.rows.map((x) => Number((x.raw["Reward Points"] ?? "0").replace("+", "")));
    expect(beside.filter((n) => n > 0).reduce((a, b) => a + b, 0) + 234).toBe(650);
    expect(-beside.filter((n) => n < 0).reduce((a, b) => a + b, 0)).toBe(32);
  });

  it("reads a partner's programme in the newer layout: what is left printed alone under the other figures, and the cycle before", async () => {
    expect(await factsOf("hdfc_newer_credit_like.pdf")).toEqual({
      warnings: [],
      card: {
        date: "2025-11-12",
        product: "Sample Miles",
        rewards: [
          {
            programme: "Sample Miles Points",
            unit: "points",
            opening: "0",
            earned: "4260",
            redeemed: "1520",
            adjusted: "740",
            closing: "2000",
            bonus: [
              { label: "2_Sample_Miles_All_spends", points: "1258" },
              { label: "Sample Miles campaign 3L", points: "3000" },
              { label: "Retail Spends Greater15K", points: "1" },
              { label: "Sample_Fresh_2L_Milestone", points: "1" },
            ],
            bonusTotal: "4260",
            // the statement is of 13 Oct to 12 Nov: the cycle before
            earnedOver: { from: "2025-09-13", to: "2025-10-12" },
          },
        ],
      },
    });
  });

  it("reads the bonus points alone where no balance is printed, over the calendar month before; a note with no points gives none", async () => {
    expect(await factsOf("hdfc_newer_miles_like.pdf")).toEqual({
      warnings: [],
      card: {
        date: "2026-01-12",
        product: "Sample Miles",
        rewards: [
          {
            programme: "Sample Miles Points",
            unit: "points",
            bonus: [
              { label: "2_Sample_Miles_All_spends", points: "168" },
              { label: "4_Sample Miles Core_Tra_Ent_Din", points: "45" },
            ],
            bonusTotal: "213",
            // "earned in the previous calendar month", on a statement of 12 Jan
            earnedOver: { from: "2025-12-01", to: "2025-12-31" },
          },
        ],
      },
    });
    const miles = await hdfcCardStatement.parse(fixtureInput("cards", "hdfc_newer_miles_like.pdf"), INR);
    expect(miles.rows.map(view)).toEqual([
      ["2025-12-20", "CARD_SPEND", "6400.00", "6399.82", "BLUE STAYSJAIPUR"],
      ["2026-01-02", "CARD_SPEND", "380.50", "6780.32", "GREEN DAIRYPUNE"],
      ["2026-01-05", "CARD_PAYMENT", "2000.00", "4780.32", "CREDIT CARD PAYMENTNet Banking (Ref# ST260050000000006)"],
    ]);
    // the statement with no table prints the note and no points: the card's name and day, nothing of rewards, and no note of the reader's
    expect(await factsOf("hdfc_newer_empty_like.pdf")).toEqual({ warnings: [], card: { date: "2025-12-12", product: "Sample Miles" } });
  });

  it("keeps the card's facts of a statement whose lines do not add up, and says nothing of its own about them", async () => {
    const r = await factsOf("hdfc_misread_like.pdf");
    expect(r.card).toMatchObject({ date: "2026-01-10", product: "Sample Gold", rewards: [{ programme: "Reward Points", closing: "2378", bonusTotal: "234" }] });
    expect(r.warnings).toHaveLength(2);
  });

  it("leaves out a block that is not as expected, guessing nothing and saying nothing", async () => {
    const lines = allLines(await pdfPagesFor(fixtureInput("cards", "hdfc_older_like.pdf")));
    const changed = (change: (l: TextLine) => TextLine | null) => hdfcCardFacts(lines.flatMap((l) => change(l) ?? []));
    const whole = hdfcCardFacts(lines)!;
    expect(cardFactsParam(whole)).toEqual((await factsOf("hdfc_older_like.pdf")).card);
    const figures = (l: TextLine) => /^3 1,200 299 /.test(l.text);
    // a figure short: the balance is left out, the bonus lines and the cashback stay
    const short = changed((l) => (figures(l) ? { ...l, items: l.items.slice(0, -2) } : l))!;
    expect(short.rewards).toEqual([{ programme: "Rewards Program Points", unit: "points", bonus: whole.rewards![0]!.bonus, bonusTotal: whole.rewards![0]!.bonusTotal }]);
    expect(short.given).toEqual(whole.given);
    // a figure that is no whole number
    expect(changed((l) => (figures(l) ? { ...l, items: l.items.map((it) => (it.str === "299" ? { ...it, str: "29x" } : it)) } : l))!.rewards![0]).not.toHaveProperty("earned");
    // a bonus line whose figure does not read: the lines and their total are left out, the balance stays
    const line = changed((l) => (/^2 Sample Points_on_Grocery/.test(l.text) ? { ...l, items: l.items.map((it) => (it.str === "58" ? { ...it, str: "n/a" } : it)) } : l))!;
    expect(line.rewards).toEqual([{ programme: "Reward Points", unit: "points", opening: D(1200), earned: D(299), redeemed: D(100), adjusted: D(72), closing: D(1327), expiring: D(15) }]);
    // no total under the bonus lines: the lines without one
    const noTotal = changed((l) => (/^Total 79\.00$/.test(l.text) ? null : l))!;
    expect(noTotal.rewards![0]!.bonus).toEqual(whole.rewards![0]!.bonus);
    expect(noTotal.rewards![0]).not.toHaveProperty("bonusTotal");
    // no total under the cashback: nothing is added up in its place
    expect(changed((l) => (/^Total 50\.00$/.test(l.text) ? null : l))!.given).toBeUndefined();
    // two notes that say different days: neither is taken
    const stays = allLines(await pdfPagesFor(fixtureInput("cards", "hdfc_older_stays_like.pdf")));
    expect(hdfcCardFacts(stays)!.rewards![0]!.earnedOver).toEqual({ from: "2025-02-19", to: "2025-03-18" });
    const both = hdfcCardFacts(stays.map((l) => (/^1\. The 'Sample Stays Points Summary'/.test(l.text) ? { ...l, text: l.text.replace("statement cycle", "calendar month") } : l)))!;
    expect(both.rewards![0]).not.toHaveProperty("earnedOver");
    // the newer balance: a figure that stands under no heading, or a heading with no figure under it, and the balance is left
    // out; the bonus lines stay, under the name their own title gives
    const newerLines = allLines(await pdfPagesFor(newer));
    const balance = (l: TextLine) => /^2,378 2,160 650 400 32$/.test(l.text);
    const aside = hdfcCardFacts(newerLines.map((l) => (balance(l) ? { ...l, items: l.items.map((it) => (it.str === "650" ? { ...it, x: it.x + 30 } : it)) } : l)))!;
    expect(cardFactsParam(aside).rewards).toEqual([{ programme: "Rewards Program Points", unit: "points", bonus: [{ label: "FCYConversion", points: "1" }, { label: "Sample Points_on_Grocery", points: "133" }, { label: "Sample Points_on_Utility", points: "100" }], bonusTotal: "234" }]);
    const fewer = hdfcCardFacts(newerLines.map((l) => (balance(l) ? { ...l, items: l.items.filter((it) => it.str !== "400") } : l)))!;
    expect(fewer.rewards![0]).not.toHaveProperty("opening");
    // the same table printed twice: which is the statement's is not known
    const twice = hdfcCardFacts([...newerLines, ...newerLines.filter((l) => l.page === 2)])!;
    expect(cardFactsParam(twice).rewards).toEqual([{ programme: "Reward Points", unit: "points", opening: "2160", earned: "650", redeemed: "400", adjusted: "32", closing: "2378", expiring: "120" }]);
    // a statement whose day does not read has no facts
    expect(hdfcCardFacts(lines.filter((l) => !/Statement Date/.test(l.text)))).toBeNull();
  });

  it("names the card as its title does, without the bank's own name", () => {
    expect(hdfcProductName("Sample Gold MasterCard Credit Card Statement")).toBe("Sample Gold MasterCard");
    expect(hdfcProductName("Sample Miles® HDFC Bank Credit Card Statement")).toBe("Sample Miles");
    expect(hdfcProductName("Sample Miles Hdfc Bank Credit Card Statement")).toBe("Sample Miles");
    // the mark as a piece of its own, with no letter behind it
    expect(hdfcProductName("Sample Miles \u0001 HDFC Bank Credit Card Statement")).toBe("Sample Miles");
  });
});
