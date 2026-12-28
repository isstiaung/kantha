// A payout deposit's interest is the bank credit its terms foretell. Synthetic rows only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { confirmTransfer } from "@/core/transfers";
import { createFixedIncomeHolding, updateFixedIncomeHolding } from "./book";
import { perform } from "@/core/decisions/journal";
import { asPayout, attributeInterestPaidToBank, expectedPayouts, listPayoutSuggestions, releaseDepositPayouts, senderKey } from "./payouts";
import type { FixedIncomeTerms } from "./terms";

const monthly = (principal: number, rate: string, startDate = "2014-01-15", extra: Partial<FixedIncomeTerms> = {}): FixedIncomeTerms => ({
  kind: "fd",
  principal: D(principal),
  rate: D(rate),
  startDate,
  maturityDate: "2016-11-26",
  compounding: "quarterly",
  payout: "monthly",
  issuer: "Zenith Small Finance Bank",
  platform: "Orchid Deposits",
  ...extra,
});

async function setup() {
  const { db, close } = await testDb();
  const platform = await repo.createAccount(db, { name: "FD", institution: "Orchid Deposits", type: "fd_platform", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const other = await repo.createAccount(db, { name: "Savings", institution: "Other Bank", type: "bank", currency: "INR", country: "IN" });
  const credit = (accountId: string, date: string, amount: string, narration: string) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type: "DEPOSIT", tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, sourceRowHash: `${accountId}-${date}-${narration}` });
  const deposit = (name: string, terms: FixedIncomeTerms, accountId = platform.id) => createFixedIncomeHolding(db, { accountId, name, terms, booking: "opening_balance" });
  /** Bank rows as "date type amount taxes → deposit's name". */
  const rows = async () => {
    const names = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.name]));
    return (await repo.allTransactions(db))
      .filter((t) => t.accountId === bank.id || t.accountId === other.id)
      .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || (a.narration ?? "").localeCompare(b.narration ?? ""))
      .map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)} ${t.taxes.toFixed(2)}${t.instrumentId ? ` → ${names.get(t.instrumentId)}` : ""}`);
  };
  const cashOf = async (accountId: string) => (await repo.allTransactions(db)).filter((t) => t.accountId === accountId).reduce((s, t) => s.plus(t.amount).minus(t.taxes), ZERO).toFixed(2);
  /** The user confirms every sender To settle suggests: a recorded decision each. */
  const acceptAll = async () => {
    for (const s of await listPayoutSuggestions(db)) await perform(db, "payout.accept", { instrumentId: s.instrumentId, sender: s.sender });
  };
  return { db, close, platform, bank, other, credit, deposit, rows, cashOf, acceptAll };
}

const OWN = "NEFT CR-SMPL0000123-A B SAMPLE HOLDER-A B SAMPLE HOLDER-SMPLN";

describe("what a period pays by the terms", () => {
  it("a monthly payout is a twelfth of the year's interest, or the quarter's interest discounted to the month", () => {
    const [simple, discounted] = expectedPayouts(monthly(60000, "9") as never);
    expect([simple!.toFixed(2), discounted!.toFixed(2)]).toEqual(["450.00", "446.67"]);
    expect(expectedPayouts({ ...monthly(60000, "9"), payout: "quarterly" } as never).map((e) => e.toFixed(2))).toEqual(["1350.00"]);
  });

  it("a credit within 5% is the interest, booked as it arrived; nine tenths of it is not read as the interest less tax", () => {
    const t = monthly(96000, "8.5") as never;
    expect(asPayout(D(680), t)).toEqual({ amount: D(680), taxes: ZERO });
    expect(asPayout(D(648), t)).toEqual({ amount: D(648), taxes: ZERO });
    expect(asPayout(D(612), t)).toBeNull();
    expect(asPayout(D(600), t)).toBeNull();
    expect(asPayout(D(1000), t)).toBeNull();
  });

  it("the sender is the bank account, the narration's words and its bank code; references are left out", () => {
    expect(senderKey({ accountId: "a", narration: `${OWN}60001234` })).toBe(senderKey({ accountId: "a", narration: "neft cr-SMPL0000999-A B Sample Holder-A B SAMPLE HOLDER-SMPLN20007777" }));
    expect(senderKey({ accountId: "a", narration: `${OWN}1` })).not.toBe(senderKey({ accountId: "a", narration: OWN.replace("SMPL0000123", "OTHR0000123") }));
  });
});

describe("a payout deposit's interest in the bank", () => {
  it("three monthly credits of what the terms pay, from one sender naming neither issuer nor platform, are a suggestion; confirmed, they become the deposit's interest; the bank's money is unchanged", async () => {
    const { db, close, bank, credit, deposit, rows, cashOf, acceptAll } = await setup();
    await deposit("Deposit A", monthly(60000, "9"));
    for (const [date, amount] of [["2014-02-28", "447"], ["2014-03-31", "447"], ["2014-04-30", "446"]] as const) await credit(bank.id, date, amount, `${OWN}${date}`);
    await credit(bank.id, "2014-03-15", "447", "UPI-SOMEBODY ELSE-0001");
    const before = await cashOf(bank.id);
    expect(await attributeInterestPaidToBank(db)).toEqual(["Deposit A: 3 credits in Sample Bank · Savings look like its interest (₹1,340); say whether they are on To settle"]);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toEqual([]);
    await acceptAll();
    expect(await rows()).toEqual([
      "2014-02-28 INTEREST 447.00 0.00 → Deposit A",
      "2014-03-15 DEPOSIT 447.00 0.00",
      "2014-03-31 INTEREST 447.00 0.00 → Deposit A",
      "2014-04-30 INTEREST 446.00 0.00 → Deposit A",
    ]);
    expect(await cashOf(bank.id)).toBe(before);
    // nothing changes on a second run
    expect(await attributeInterestPaidToBank(db)).toEqual([]);
    close();
  });

  it("two credits that name nobody are not enough; one that names the issuer is", async () => {
    const { db, close, bank, credit, deposit, rows } = await setup();
    await deposit("Deposit A", monthly(60000, "9"));
    await credit(bank.id, "2014-02-28", "447", `${OWN}1`);
    await credit(bank.id, "2014-03-31", "447", `${OWN}2`);
    expect(await attributeInterestPaidToBank(db)).toEqual([]);
    await credit(bank.id, "2014-04-30", "447", "NEFT/SMPLN0001/A B Sample Holder/ZENITH SMALL FINANCE /");
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toEqual(["2014-04-30 INTEREST 447.00 0.00 → Deposit A"]);
    close();
  });

  it("a credit nine tenths of the interest is not read as the interest less tax: from the issuer's sender, on the schedule, it is the interest as it arrived", async () => {
    const { db, close, bank, credit, deposit, rows, cashOf } = await setup();
    await deposit("Deposit N", monthly(96000, "8.5", "2014-01-10", { issuer: "Sample Finance Ltd" }));
    for (const [date, amount] of [["2014-02-26", "680"], ["2014-03-27", "680"], ["2014-04-26", "612"], ["2014-05-28", "612"]] as const) await credit(bank.id, date, amount, `NEFT CR-OTHR0000045-SAMPLE FINANCE LTD-${date}`);
    const before = await cashOf(bank.id);
    await attributeInterestPaidToBank(db);
    expect(await rows()).toEqual([
      "2014-02-26 INTEREST 680.00 0.00 → Deposit N",
      "2014-03-27 INTEREST 680.00 0.00 → Deposit N",
      "2014-04-26 INTEREST 612.00 0.00 → Deposit N",
      "2014-05-28 INTEREST 612.00 0.00 → Deposit N",
    ]);
    expect(await cashOf(bank.id)).toBe(before);
    close();
  });

  it("deposits of the same terms paid on the same day each get one credit a period, into whichever bank; a larger one gets its own", async () => {
    const { db, close, bank, other, credit, deposit, rows, acceptAll } = await setup();
    await deposit("Deposit 1", monthly(50000, "9", "2020-07-06", { maturityDate: "2023-05-18" }));
    await deposit("Deposit 2", monthly(50000, "9", "2020-07-23", { maturityDate: "2023-05-18" }));
    await deposit("Deposit 3", monthly(110000, "9", "2020-08-03", { maturityDate: "2023-05-18" }));
    for (const date of ["2020-08-31", "2020-09-30", "2020-10-31", "2020-11-30"]) {
      await credit(bank.id, date, "372", `${OWN}${date}a`);
      await credit(bank.id, date, "819", `${OWN}${date}b`);
      if (date > "2020-08-31") await credit(other.id, date, "372", `NEFT/SMPLN${date}/A B Sample Holder/ZENITH SMALL FINANCE /`);
    }
    await attributeInterestPaidToBank(db);
    // Deposit 1 takes the sender naming the issuer at once, though it pays three months to the other's four; the rest wait
    expect((await rows()).filter((r) => r.includes("INTEREST")).map((r) => r.slice(r.indexOf("→")))).toEqual(["→ Deposit 1", "→ Deposit 1", "→ Deposit 1"]);
    await acceptAll();
    const got = await rows();
    expect(got.filter((r) => r.includes("DEPOSIT"))).toEqual([]);
    const count = (name: string) => got.filter((r) => r.endsWith(`→ ${name}`)).length;
    expect([count("Deposit 1"), count("Deposit 2"), count("Deposit 3")]).toEqual([3, 4, 4]);
    expect(got.filter((r) => r.includes(" 819.00 ")).every((r) => r.endsWith("→ Deposit 3"))).toBe(true);
    close();
  });

  it("the first, broken period's smaller credit from the same sender is the deposit's too", async () => {
    const { db, close, bank, credit, deposit, rows, acceptAll } = await setup();
    await deposit("Deposit A", monthly(60000, "9", "2014-01-15"));
    await credit(bank.id, "2014-01-31", "235", `${OWN}0`);
    await credit(bank.id, "2014-01-31", "20", `${OWN}tiny`);
    for (const date of ["2014-02-28", "2014-03-31", "2014-04-30"]) await credit(bank.id, date, "447", `${OWN}${date}`);
    await attributeInterestPaidToBank(db);
    await acceptAll();
    expect((await rows()).slice(0, 2).sort()).toEqual(["2014-01-31 DEPOSIT 20.00 0.00", "2014-01-31 INTEREST 235.00 0.00 → Deposit A"]);
    close();
  });

  it("a cumulative deposit, a deposit held in the bank itself, a transfer's leg and a credit after the deposit ended are left alone", async () => {
    const { db, close, bank, other, credit, deposit, rows, acceptAll } = await setup();
    await deposit("Cumulative", monthly(60000, "9", "2014-01-15", { payout: "cumulative" }));
    await deposit("Bank's own", monthly(60000, "9", "2014-01-15"), bank.id);
    for (const date of ["2014-02-28", "2014-03-31", "2014-04-30"]) await credit(bank.id, date, "447", `${OWN}${date}`);
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toEqual([]);
    // a third deposit that does pay out, one of whose credits is a transfer from another own account, and one long after it ended
    await deposit("Paying", monthly(60000, "9", "2014-01-15", { maturityDate: "2014-05-15" }));
    const leg = await credit(bank.id, "2014-05-12", "447", `${OWN}leg`);
    const out = await repo.createTransaction(db, { accountId: other.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2014-05-12", quantity: null, price: null, amount: D(447), fees: ZERO, taxes: ZERO, currency: "INR", narration: "to own account" });
    await confirmTransfer(db, { fromTxnId: out.id, toTxnId: leg.id, madeBy: "you" });
    await credit(bank.id, "2014-07-31", "447", `${OWN}late`);
    await attributeInterestPaidToBank(db);
    await acceptAll();
    expect((await rows()).filter((r) => r.includes("INTEREST")).map((r) => r.slice(0, 10))).toEqual(["2014-02-28", "2014-03-31", "2014-04-30"]);
    close();
  });

  it("terms corrected so the credits no longer fit, or the deposit released: the bank's rows are plain deposits of what arrived again", async () => {
    const { db, close, bank, credit, deposit, rows, cashOf } = await setup();
    const a = await deposit("Deposit N", monthly(96000, "8.5", "2014-01-10"));
    for (const [date, amount] of [["2014-02-26", "680"], ["2014-03-27", "680"], ["2014-04-26", "681"]] as const) await credit(bank.id, date, amount, `NEFT/SMPLN${date}/A B Sample Holder/ZENITH SMALL FINANCE /`);
    const before = [await rows(), await cashOf(bank.id)];
    await attributeInterestPaidToBank(db);
    await updateFixedIncomeHolding(db, a.instrument.id, { name: "Deposit N", isin: null, terms: monthly(96000, "8.5", "2014-01-10", { payout: "cumulative" }), notes: null });
    await attributeInterestPaidToBank(db);
    expect([await rows(), await cashOf(bank.id)]).toEqual(before);
    // and by the release a delete makes first
    await updateFixedIncomeHolding(db, a.instrument.id, { name: "Deposit N", isin: null, terms: monthly(96000, "8.5", "2014-01-10"), notes: null });
    await attributeInterestPaidToBank(db);
    expect(await releaseDepositPayouts(db, a.instrument.id)).toBe(3);
    expect([await rows(), await cashOf(bank.id)]).toEqual(before);
    close();
  });

  it("a row the user has since typed otherwise is left as they made it", async () => {
    const { db, close, bank, credit, deposit, rows, acceptAll } = await setup();
    await deposit("Deposit A", monthly(60000, "9"));
    const made = [];
    for (const date of ["2014-02-28", "2014-03-31", "2014-04-30"]) made.push(await credit(bank.id, date, "447", `${OWN}${date}`));
    await attributeInterestPaidToBank(db);
    await acceptAll();
    await repo.updateTransaction(db, made[1]!.id, { type: "DEPOSIT", instrumentId: null });
    await attributeInterestPaidToBank(db);
    expect(await rows()).toEqual(["2014-02-28 INTEREST 447.00 0.00 → Deposit A", "2014-03-31 DEPOSIT 447.00 0.00", "2014-04-30 INTEREST 447.00 0.00 → Deposit A"]);
    close();
  });
});

describe("a bond's coupons in the bank", () => {
  const bondTerms = (maturityDate: string, extra: Partial<FixedIncomeTerms> = {}): FixedIncomeTerms => ({
    kind: "bond",
    principal: D(100000),
    rate: D("10.4"),
    startDate: "2019-07-16",
    maturityDate,
    compounding: "simple",
    payout: "monthly",
    faceValue: D(100000),
    couponRate: D("10.4"),
    couponFrequency: "monthly",
    issuer: "Example Finance Ltd",
    ...extra,
  });

  async function bondSetup() {
    const base = await setup();
    const bonds = await repo.createAccount(base.db, { name: "Bonds", institution: "Orchid Bonds", type: "bond_platform", currency: "INR", country: "IN" });
    const bond = (name: string, terms: FixedIncomeTerms) => createFixedIncomeHolding(base.db, { accountId: bonds.id, name, terms, units: D(1), booking: "opening_balance", tradeDate: terms.startDate });
    return { ...base, bonds, bond };
  }
  const PAYER = "NEFT CR-OTHR0000045-EXAMPLE FINANCE LTD-A B SAMPLE HOLDER-";

  it("credits that name the issuer, near the coupon dates counted back from maturity, in the range the terms give, are the bond's coupons", async () => {
    const { db, close, bank, credit, bond, rows, cashOf } = await bondSetup();
    // bought on the 16th, coupons on the 7th (the maturity's day); the rate on record is the yield, and tax is deducted
    await bond("Example NCD", bondTerms("2021-03-07"));
    await credit(bank.id, "2019-08-07", "867", `${PAYER}1`);
    await credit(bank.id, "2019-10-07", "780", `${PAYER}2`);
    await credit(bank.id, "2019-09-09", "867", `${PAYER}3`); // the 7th a Saturday, the next working day the 9th
    await credit(bank.id, "2019-09-28", "1", `${PAYER}test`); // a one-rupee test credit
    await credit(bank.id, "2019-10-07", "867", "NEFT CR-OTHR0000045-SOMEBODY ELSE LTD-A B SAMPLE HOLDER-4"); // names nobody
    await credit(bank.id, "2019-11-22", "867", `${PAYER}5`); // no coupon date near
    await credit(bank.id, "2019-12-09", "50867", `${PAYER}6`); // an instalment of principal with its coupon
    const before = await cashOf(bank.id);
    expect(await attributeInterestPaidToBank(db)).toEqual(["Example NCD: 3 interest payments found in the bank (₹2,514)"]);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toEqual([
      "2019-08-07 INTEREST 867.00 0.00 → Example NCD",
      "2019-09-09 INTEREST 867.00 0.00 → Example NCD",
      "2019-10-07 INTEREST 780.00 0.00 → Example NCD",
    ]);
    expect(await cashOf(bank.id)).toBe(before);
    expect(await attributeInterestPaidToBank(db)).toEqual([]);
    close();
  });

  it("two bonds of one issuer are told apart by their coupon dates, and on a shared date by the amount", async () => {
    const { db, close, bank, credit, bond, rows } = await bondSetup();
    await bond("Example A", bondTerms("2021-03-07"));
    await bond("Example B", bondTerms("2021-05-24"));
    await bond("Example Q", bondTerms("2021-11-07", { couponFrequency: "quarterly", payout: "quarterly", couponRate: D(12), rate: D(12) }));
    await credit(bank.id, "2019-11-07", "867", `${PAYER}a`);
    await credit(bank.id, "2019-11-07", "2700", `${PAYER}q`);
    await credit(bank.id, "2019-11-25", "840", `${PAYER}b`);
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toEqual([
      "2019-11-07 INTEREST 867.00 0.00 → Example A",
      "2019-11-07 INTEREST 2700.00 0.00 → Example Q",
      "2019-11-25 INTEREST 840.00 0.00 → Example B",
    ]);
    close();
  });

  it("a bond that pays everything at maturity, and one whose units are all gone, take nothing", async () => {
    const { db, close, bank, bonds, credit, bond, rows } = await bondSetup();
    await bond("Example MLD", bondTerms("2021-03-07", { couponFrequency: "at_maturity", payout: "cumulative" }));
    const gone = await bond("Example Gone", bondTerms("2021-03-07"));
    await repo.createTransaction(db, { accountId: bonds.id, instrumentId: gone.instrument.id, type: "MATURITY", tradeDate: "2019-08-29", quantity: D(1), price: D(100000), amount: D(100000), fees: ZERO, taxes: ZERO, currency: "INR" });
    await credit(bank.id, "2019-10-07", "867", `${PAYER}1`);
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toEqual([]);
    close();
  });

  it("a report that later lists the coupon takes the credit over with its gross and tax, and gives back a plain deposit when it goes", async () => {
    const { db, close, bank, bonds, credit, bond, rows } = await bondSetup();
    const b = await bond("Example NCD", bondTerms("2021-03-07", { couponRate: D("10.95"), rate: D("10.95") }));
    const row = await credit(bank.id, "2019-08-07", "837.00", `${PAYER}1`);
    await attributeInterestPaidToBank(db);
    expect(await rows()).toEqual(["2019-08-07 INTEREST 837.00 0.00 → Example NCD"]);
    await repo.insertReportedIncome(db, [{ id: "line-1", accountId: bonds.id, instrumentId: b.instrument.id, importBatchId: null, kind: "INTEREST", date: "2019-08-06", quantity: D(1), perUnit: D("930.00"), amount: D("930.00"), currency: "INR", symbol: null, isin: "INE000A07AA1", source: "test", matchedTxnId: null, matchedPriorType: null, createdAt: "2020-01-01T00:00:00.000Z" }]);
    const { attributeReportedIncome, unattributeReportedIncome } = await import("@/core/income");
    expect(await attributeReportedIncome(db)).toHaveLength(1);
    expect(await rows()).toEqual(["2019-08-07 INTEREST 930.00 93.00 → Example NCD"]);
    // the terms' rule leaves the report's row alone
    await attributeInterestPaidToBank(db);
    expect(await rows()).toEqual(["2019-08-07 INTEREST 930.00 93.00 → Example NCD"]);
    expect(((await repo.getTransaction(db, row.id))!.raw as Record<string, unknown> | null)?.payoutOf).toBeUndefined();
    await unattributeReportedIncome(db, await repo.allReportedIncome(db));
    expect(await rows()).toEqual(["2019-08-07 DEPOSIT 837.00 0.00"]);
    close();
  });
});
