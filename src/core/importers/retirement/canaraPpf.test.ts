import { describe, expect, it } from "vitest";
import { fixtureInput } from "@/core/importers/readerFixtures";
import { detectAll } from "@/core/importers/bespoke/registry";
import { isUnreadNote } from "@/core/importers/folder";
import { openingBalanceFromRows, checkpointFromRows } from "@/core/importers/toTransactions";
import { withDays } from "@/strings/format";
import { canaraPpfHint, canaraPpfStatement, isCanaraPpfText, ppfLineType } from "./canaraPpf";

const INR = { accountCurrency: "INR" };
const view = (r: { tradeDate: string; type: string; amount: { toFixed(): string }; balance?: { toFixed(): string }; narration?: string }) => [r.tradeDate, r.type, r.amount.toFixed(), r.balance?.toFixed() ?? null, r.narration ?? ""];

describe("Canara Bank PPF statement (PDF)", () => {
  const input = fixtureInput("retirement", "canara_ppf_like.pdf");

  it("is recognised, by this reader only", async () => {
    expect(await canaraPpfStatement.detect(input)).toBe(0.95);
    const all = await detectAll(input);
    expect(all.map((d) => d.parser.id)).toEqual(["canara_ppf"]);
  });

  it("never claims another PDF", async () => {
    for (const [area, name] of [
      ["retirement", "nps_protean_like.pdf"],
      ["retirement", "epfo_passbook_like.pdf"],
      ["fixedincome", "stable_bonds_like.pdf"],
    ] as const) {
      expect(await canaraPpfStatement.detect(fixtureInput(area, name))).toBe(0);
    }
    // a Canara savings statement whose narration names PPF is not the PPF statement
    expect(isCanaraPpfText("CANARA BANK\nAccount Statement\nDate Narration DR or CR Balance\n06-Nov-2019 TO PPF SUBSCRIPTION 500.00")).toBe(false);
    // nor is another bank's PPF statement
    expect(isCanaraPpfText("PPF Statement\nBank Name SOME OTHER BANK\nModule Name PUBLIC PROVIDENT FUND\nNarration DR or CR Balance")).toBe(false);
  });

  it("reads every line across both pages with its type, amount and printed balance; wrapped narrations joined", async () => {
    const r = await canaraPpfStatement.parse(input, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map(view)).toEqual([
      ["2018-06-10", "DEPOSIT", "15000", "40000", expect.stringMatching(/^ACCOUNT ?SUBSCRIPTION$/)],
      ["2019-03-31", "INTEREST", "2900", "42900", expect.stringMatching(/^PPF interest ?Paid$/)],
      ["2019-04-05", "DEPOSIT", "5000", "47900", expect.stringMatching(/^PPF ?Subscription ?through Net ?Banking$/)],
      ["2020-03-31", "INTEREST", "3750", "51650", expect.stringMatching(/^PPF interest ?Paid$/)],
      ["2020-04-08", "DEPOSIT", "5000", "56650", expect.stringMatching(/^PPF ?Subscription ?through Mobile ?Banking$/)],
      ["2021-03-31", "INTEREST", "4000", "60650", expect.stringMatching(/^PPF interest ?Paid$/)],
      ["2022-03-31", "INTEREST", "4300", "64950", expect.stringMatching(/^PPF interest ?Paid$/)],
      ["2022-05-09", "DEPOSIT", "1000", "65950", expect.stringMatching(/^PPF ?Subscription ?through Net ?Banking$/)],
      // the penalty: money paid in to cover it, then the penalty itself
      ["2022-05-09", "DEPOSIT", "50", "66000", "PPF Penalty"],
      ["2022-05-09", "FEE", "50", "65950", "PPF Penalty"],
      ["2023-03-31", "INTEREST", "4650", "70600", expect.stringMatching(/^PPF interest ?Paid$/)],
      ["2023-12-12", "DEPOSIT", "20000", "90600", expect.stringMatching(/^PPF ?Subscription ?through Mobile ?Banking$/)],
      ["2024-03-31", "INTEREST", "5350", "95950", expect.stringMatching(/^PPF interest ?Paid$/)],
    ]);
    expect(r.rows.every((x) => x.currency === "INR" && x.fees.isZero() && x.taxes.isZero())).toBe(true);
    // the statement's date range is what it covers; no report period that would replace other imports
    expect(r.covers).toEqual({ from: "2018-06-10", to: "2024-06-30" });
    expect(r.period).toBeUndefined();
    // the account: its number's tail, PPF at Canara Bank
    expect(r.accountHints).toEqual([{ institution: "Canara Bank PPF", accountType: "ppf", currency: "INR", part: "PPF", last4: "5432" }]);
    expect(r.accountIdentifiers).toEqual({ last4: "5432" });
    expect(r.checkpoints).toEqual([]);
    expect(r.instrumentsSeen).toEqual([]);
    expect(r.rows[0]!.raw).toMatchObject({ "Transaction ID": "7100001", "DR or CR": "C", "Credit Amount": "15,000.00", "Debit Amount": "0.00", Balance: "40,000.00" });
  });

  it("money held before the statement's range shows as its start; the last line's balance is its close", async () => {
    const r = await canaraPpfStatement.parse(input, INR);
    const opening = openingBalanceFromRows(r.rows)!;
    // the first line credits 15,000 onto a balance of 40,000: 25,000 was there before it (the app's statement-start rule)
    expect([opening.date, opening.balance.toFixed()]).toEqual(["2018-06-09", "25000"]);
    const closing = checkpointFromRows(r.rows)!;
    expect([closing.date, closing.balance.toFixed()]).toEqual(["2024-03-31", "95950"]);
  });

  it("a narration it does not know is read by its column and named in a note that holds the file for import by hand; a balance that does not follow is named too", async () => {
    const r = await canaraPpfStatement.parse(fixtureInput("retirement", "canara_ppf_unknown_like.pdf"), INR);
    expect(r.rows.map(view)).toEqual([
      ["2017-01-02", "DEPOSIT", "5000", "5000", expect.any(String)],
      ["2017-02-20", "DEPOSIT", "2000", "7000", expect.stringMatching(/^PPF Transfer ?In$/)],
      ["2017-03-14", "WITHDRAWAL", "1000", "6000", expect.stringMatching(/^PPF Loan ?Disbursed$/)],
      ["2017-03-28", "DEPOSIT", "500", "6600", expect.any(String)],
    ]);
    expect(r.warnings).toHaveLength(3);
    expect(r.warnings[0]).toMatch(/^Line 2 \(20-Feb-2017, PPF Transfer ?In, 2,000\.00\): narration "PPF Transfer ?In" not recognised; read as a deposit by its column$/);
    expect(r.warnings[1]).toMatch(/^Line 3 \(14-Mar-2017, PPF Loan ?Disbursed, 1,000\.00\): narration .* not recognised; read as a withdrawal by its column$/);
    expect(r.warnings[2]).toMatch(/^Line 4 \(2017-03-28, .*\): the statement prints a balance of ₹6,600, the lines before it add up to ₹6,500; a line may be missing or misread$/);
    // money in the note is written as the app writes money; its day is kept as the app keeps a day and shown as a day
    expect(withDays(r.warnings[2]!)).toMatch(/^Line 4 \(28 Mar 2017, .*\): the statement prints a balance of ₹6,600, the lines before it add up to ₹6,500; a line may be missing or misread$/);
    // each is a line the folder import holds the file for: read from the words, which the formats leave alone
    expect(r.warnings.every(isUnreadNote)).toBe(true);
    expect(r.warnings.map(withDays).every(isUnreadNote)).toBe(true);
    expect(r.accountHints?.[0]?.last4).toBe("2222");
    expect(r.covers).toEqual({ from: "2017-01-02", to: "2017-03-28" });
  });

  it("the account number's tail, printed plain or masked, with or without its PPF prefix", () => {
    expect(canaraPpfHint(["PPF Account Number - PPF0000098765432"]).last4).toBe("5432");
    expect(canaraPpfHint(["PPF Account Number - PPFXXXXXXXX5432"]).last4).toBe("5432");
    expect(canaraPpfHint(["PPF Account Number : 0000098765432"]).last4).toBe("5432");
    expect(canaraPpfHint(["PPF Statement"]).last4).toBeUndefined();
  });

  it("types by narration: subscription in, interest in, penalty out as a fee and in as a deposit; anything else unknown", () => {
    expect(ppfLineType("ACCOUNT SUBSCRIPTION", true)).toEqual({ type: "DEPOSIT", known: true });
    expect(ppfLineType("PPF Subscriptionthrough Net Banking", true)).toEqual({ type: "DEPOSIT", known: true });
    expect(ppfLineType("PPF interestPaid", true)).toEqual({ type: "INTEREST", known: true });
    expect(ppfLineType("PPF Penalty", false)).toEqual({ type: "FEE", known: true });
    expect(ppfLineType("PPF Penalty", true)).toEqual({ type: "DEPOSIT", known: true });
    // a debit naming interest or a subscription is not what those words mean on a credit
    expect(ppfLineType("PPF interest reversal", false)).toEqual({ type: "WITHDRAWAL", known: false });
    expect(ppfLineType("SUBSCRIPTION REVERSED", false)).toEqual({ type: "WITHDRAWAL", known: false });
    expect(ppfLineType("PPF Withdrawal", false)).toEqual({ type: "WITHDRAWAL", known: false });
  });
});
