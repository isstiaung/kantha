// Review pass 4 of interest and coupons found in the bank (exact credits first, rows given back before judging, printed amount
// stored). Synthetic rows only. Cases marked FAILS (they did, before the rule) state what the rule should do; SOUND cases hold.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions/journal";
import { buildPositions } from "@/core/engine/positions";
import { attributeReportedIncome, unattributeReportedIncome } from "@/core/income";
import { adjustToStatementCheckpoints } from "@/core/importers/opening";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { createFixedIncomeHolding } from "./book";
import { attributeInterestPaidToBank, listPayoutSuggestions } from "./payouts";
import type { FixedIncomeTerms } from "./terms";

const monthly = (principal: number, rate: string, startDate = "2018-01-15", extra: Partial<FixedIncomeTerms> = {}): FixedIncomeTerms => ({
  kind: "fd",
  principal: D(principal),
  rate: D(rate),
  startDate,
  maturityDate: "2020-11-21",
  compounding: "quarterly",
  payout: "monthly",
  issuer: "Zenith Small Finance Bank",
  platform: "Orchid Deposits",
  ...extra,
});

type Type = "DEPOSIT" | "WITHDRAWAL" | "INTEREST";

async function setup() {
  const { db, close } = await testDb();
  const platform = await repo.createAccount(db, { name: "FD", institution: "Orchid Deposits", type: "fd_platform", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const other = await repo.createAccount(db, { name: "Savings", institution: "Other Bank", type: "bank", currency: "INR", country: "IN" });
  const row = (accountId: string, date: string, amount: string, narration: string, type: Type = "DEPOSIT", instrumentId: string | null = null) =>
    repo.createTransaction(db, { accountId, instrumentId, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, sourceRowHash: `${accountId}-${date}-${narration}` });
  const credit = (accountId: string, date: string, amount: string, narration: string) => row(accountId, date, amount, narration);
  const deposit = (name: string, terms: FixedIncomeTerms, accountId = platform.id) => createFixedIncomeHolding(db, { accountId, name, terms, booking: "opening_balance" });
  const rows = async () => {
    const names = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.name]));
    return (await repo.allTransactions(db))
      .filter((t) => t.accountId === bank.id || t.accountId === other.id)
      .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.amount.cmp(b.amount) || (a.narration ?? "").localeCompare(b.narration ?? ""))
      .map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)} ${t.taxes.toFixed(2)}${t.instrumentId ? ` → ${names.get(t.instrumentId)}` : ""}`);
  };
  /** The account's cash through `on`, as the engine holds it. */
  const cashOn = async (accountId: string, on = "2099-12-31") =>
    (buildPositions((await repo.allTransactions(db)).filter((t) => t.tradeDate <= on)).find((p) => p.accountId === accountId && p.instrumentId === null)?.quantity ?? ZERO).toFixed(2);
  /** The user confirms every sender To settle suggests. */
  const acceptAll = async () => {
    for (const s of await listPayoutSuggestions(db)) await perform(db, "payout.accept", { instrumentId: s.instrumentId, sender: s.sender });
  };
  return { db, close, platform, bank, other, row, credit, deposit, rows, cashOn, acceptAll };
}

/**
 * A row as an earlier version left it: the 822 credit read as 913 less 91 tax. The rule no
 * longer makes such rows; a database from before it still holds them.
 */
async function legacyTaxed(db: Awaited<ReturnType<typeof testDb>>["db"], id: string, instrumentId: string) {
  await repo.updateTransaction(db, id, { type: "INTEREST", instrumentId, amount: D(913), taxes: D(91), raw: { payoutOf: instrumentId, payoutPrinted: "822" } });
}

const OWN = "NEFT CR-SMPL0000123-A B SAMPLE HOLDER-A B SAMPLE HOLDER-SMPLN";
const NAMED = "NEFT/SMPLN0001/A B Sample Holder/ZENITH SMALL FINANCE /";
const FINANCE = "NEFT CR-OTHR0000045-SAMPLE FINANCE LTD-";

/** The row form's edit of a typed row: every field as shown, the type made a plain deposit and the holding cleared. */
async function retypePlain(db: Awaited<ReturnType<typeof testDb>>["db"], id: string) {
  const t = (await repo.getTransaction(db, id))!;
  const { accountId, tradeDate, quantity, price, amount, fees, taxes, currency, narration, notes } = t;
  await perform(db, "txn.update", { id, patch: { accountId, instrumentId: null, type: "DEPOSIT", tradeDate, quantity, price, amount, fees, taxes, currency, narration, notes } });
}

describe("payout interest review 4: the bank's cash when the user undoes a taxed reading", () => {
  // The rule no longer reads 822 as 913 less tax, so the taxed row these tests undo is written directly, as a
  // database from an earlier version holds it (as payouts.review4.fixes.test.ts does).
  async function taxed() {
    const s = await setup();
    const d = await s.deposit("Deposit N", monthly(132000, "8.3", "2018-01-05", { issuer: "Sample Finance Ltd" }));
    const made = [];
    for (const [date, amount] of [["2018-02-21", "913"], ["2018-03-22", "913"], ["2018-04-21", "822"], ["2018-05-23", "822"]] as const) made.push(await s.credit(s.bank.id, date, amount, `${FINANCE}${date}`));
    return { ...s, made, instrumentId: d.instrument.id };
  }

  it("right after the user retypes an old taxed row (no import, no reopen) the bank holds what it printed", async () => {
    const { db, close, bank, made, cashOn, instrumentId } = await taxed();
    const before = await cashOn(bank.id);
    await attributeInterestPaidToBank(db);
    await legacyTaxed(db, made[2]!.id, instrumentId);
    expect(await cashOn(bank.id)).toBe(before);
    await retypePlain(db, made[2]!.id);
    // 822 arrived; the row is now DEPOSIT 913 with taxes 91, and a plain deposit's cash is its whole amount
    expect(await cashOn(bank.id)).toBe(before);
    close();
  });

  it("with a statement-gap adjustment after an old taxed row, the user's retype and the next runs leave the printed balance exact", async () => {
    const { db, close, bank, made, cashOn, instrumentId } = await taxed();
    // the four credits are 3,470; the bank prints 4,470 on 30 June: a gap of 1,000, recorded as an adjustment
    await repo.addCheckpoint(db, { accountId: bank.id, date: "2018-06-30", kind: "balance", value: D(4470), currency: "INR", source: "test" });
    expect((await adjustToStatementCheckpoints(db, bank.id)).map((a) => a.amount.toFixed())).toEqual(["1000"]);
    await attributeInterestPaidToBank(db);
    await legacyTaxed(db, made[2]!.id, instrumentId);
    expect(await cashOn(bank.id, "2018-06-30")).toBe("4470.00");
    await retypePlain(db, made[2]!.id);
    await attributeInterestPaidToBank(db);
    await attributeInterestPaidToBank(db);
    expect(await cashOn(bank.id, "2018-06-30")).toBe("4470.00");
    close();
  });
});

describe("payout interest review 4: a period the deposit already has interest for", () => {
  // A's sender is the one the user typed its March from, so A is typed on its own; B's credits from the same
  // sender (it names nobody) wait for the user's word, and once confirmed the split is one credit a month each.
  it("of two deposits of the same terms, one whose March credit the user typed by hand does not take the other's March credit", async () => {
    const { db, close, bank, row, credit, deposit, rows, acceptAll } = await setup();
    const a = await deposit("Deposit A", monthly(60000, "9", "2018-01-15"));
    await deposit("Deposit B", monthly(60000, "9", "2018-01-16"));
    for (const date of ["2018-02-28", "2018-03-31", "2018-04-30", "2018-05-31"]) {
      if (date === "2018-03-31") await row(bank.id, date, "447", `${OWN}${date}a`, "INTEREST", a.instrument.id);
      else await credit(bank.id, date, "447", `${OWN}${date}a`);
      await credit(bank.id, date, "447", `${OWN}${date}b`);
    }
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r.startsWith("2018-03-31"))).toEqual(["2018-03-31 INTEREST 447.00 0.00 → Deposit A", "2018-03-31 DEPOSIT 447.00 0.00"]);
    await acceptAll();
    // each deposit is paid once a month; A's March is the row typed by hand, so the free March credit is B's
    expect((await rows()).filter((r) => r.startsWith("2018-03-31"))).toEqual(["2018-03-31 INTEREST 447.00 0.00 → Deposit A", "2018-03-31 INTEREST 447.00 0.00 → Deposit B"]);
    close();
  });

  it("FAILS: five months typed by hand do not count as the sender's: the next two credits from it are left plain deposits", async () => {
    const { db, close, bank, row, credit, deposit, rows } = await setup();
    const a = await deposit("Deposit A", monthly(60000, "9", "2018-01-15"));
    for (const date of ["2018-02-28", "2018-03-31", "2018-04-30", "2018-05-31", "2018-06-30"]) await row(bank.id, date, "447", `${OWN}${date}`, "INTEREST", a.instrument.id);
    for (const date of ["2018-07-31", "2018-08-31"]) await credit(bank.id, date, "447", `${OWN}${date}`);
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r >= "2018-07")).toEqual(["2018-07-31 INTEREST 447.00 0.00 → Deposit A", "2018-08-31 INTEREST 447.00 0.00 → Deposit A"]);
    close();
  });
});

describe("payout interest review 4: the reading less tax", () => {
  // No credit is read as interest less tax. 402 is 10% under 446.67 and 450, outside the 5% band: it is no
  // period's interest by the terms, and stays the plain deposit the bank printed.
  it("a credit that is exactly nine tenths of the discounted monthly interest is booked as it arrived, no tax: here it fits no period, so it stays a plain deposit", async () => {
    const { db, close, bank, credit, deposit, rows } = await setup();
    // 60,000 at 9%: a twelfth of the year is 450.00; the quarter discounted to the month is 446.67, and less 10% that is 402.00
    await deposit("Deposit A", monthly(60000, "9"));
    for (const date of ["2018-02-28", "2018-03-31", "2018-04-30"]) await credit(bank.id, date, "402", NAMED);
    await attributeInterestPaidToBank(db);
    expect(await rows()).toEqual(["2018-02-28", "2018-03-31", "2018-04-30"].map((d) => `${d} DEPOSIT 402.00 0.00`));
    close();
  });

  // With no tax reading, 402 is B's interest as the terms give it and 361.80 is no one's; the sender
  // names nobody, so B's credits are a suggestion, confirmed here. A earns nothing from these credits.
  it("two deposits a tenth apart, paid less tax: each credit is booked as it arrived, so the 402s are the smaller's and the 361.80s stay plain", async () => {
    const { db, close, bank, credit, deposit, rows, acceptAll } = await setup();
    // A 60,000 at 9% pays 446.67, less tax 402.00; B 54,000 at 9% pays 402.00, less tax 361.80
    await deposit("Deposit A", monthly(60000, "9", "2018-01-15"));
    await deposit("Deposit B", monthly(54000, "9", "2018-01-16"));
    for (const date of ["2018-02-28", "2018-03-31", "2018-04-30"]) {
      await credit(bank.id, date, "361.80", `${OWN}${date}a`);
      await credit(bank.id, date, "402", `${OWN}${date}b`);
    }
    await attributeInterestPaidToBank(db);
    await acceptAll();
    const whose = (await rows()).map((r) => `${r.split(" ")[0]} ${r.includes("→") ? r.slice(r.indexOf("→")) : "plain"}`);
    // 361.80 sorts first each day: plain; 402.00 is B's
    expect(whose).toEqual(["2018-02-28", "2018-03-31", "2018-04-30"].flatMap((d) => [`${d} plain`, `${d} → Deposit B`]));
    close();
  });
});

describe("bond coupon review 4: a credit the bank's rule had typed interest, taken over by a report and given back", () => {
  it("FAILS: unmatched again it is a plain deposit, not the interest the bank printed", async () => {
    const { db, close, bank, row } = await setup();
    const bonds = await repo.createAccount(db, { name: "Bonds", institution: "Orchid Bonds", type: "bond_platform", currency: "INR", country: "IN" });
    const terms: FixedIncomeTerms = { kind: "bond", principal: D(100000), rate: D("9.9"), startDate: "2017-12-12", maturityDate: "2019-05-24", compounding: "simple", payout: "monthly", faceValue: D(100000), couponRate: D("9.9"), couponFrequency: "monthly", issuer: "Example Finance Ltd" };
    const b = await createFixedIncomeHolding(db, { accountId: bonds.id, name: "Example NCD", terms, units: D(1), booking: "opening_balance", tradeDate: terms.startDate });
    // the bank's preset reads "INT PAID" as interest at import
    const c = await row(bank.id, "2018-04-24", "825.00", "NEFT CR-OTHR0000045-EXAMPLE FINANCE LTD-A B SAMPLE HOLDER-INT PAID", "INTEREST");
    await attributeInterestPaidToBank(db);
    expect((await repo.getTransaction(db, c.id))!.instrumentId).toBe(b.instrument.id);
    await repo.insertReportedIncome(db, [{ id: "line-1", accountId: bonds.id, instrumentId: b.instrument.id, importBatchId: null, kind: "INTEREST", date: "2018-04-23", quantity: D(1), perUnit: D("825.00"), amount: D("825.00"), currency: "INR", symbol: null, isin: "INE000A07AA1", source: "test", matchedTxnId: null, matchedPriorType: null, createdAt: "2019-01-01T00:00:00.000Z" }]);
    expect(await attributeReportedIncome(db)).toHaveLength(1);
    // the report is deleted (or replaced by a later download): its match is undone
    await unattributeReportedIncome(db, await repo.allReportedIncome(db));
    const t = (await repo.getTransaction(db, c.id))!;
    expect([t.type, t.instrumentId, t.amount.toFixed(2)]).toEqual(["INTEREST", null, "825.00"]);
    close();
  });
});

describe("payout interest review 4: checked and sound", () => {
  it("SOUND: a like-sized debit in another bank beside one credit: the same rows and cash whichever statement came first, and after one run or three", async () => {
    const DATES = ["2018-02-28", "2018-03-31", "2018-04-30"];
    const run = async (debitFirst: boolean, times: number) => {
      const s = await setup();
      await s.deposit("Deposit A", monthly(60000, "9"));
      const debit = () => s.row(s.other.id, "2018-03-31", "447", "POS 4321 CORNER GROCER", "WITHDRAWAL");
      if (debitFirst) await debit();
      for (const d of DATES) await s.credit(s.bank.id, d, "447", NAMED);
      const before = await s.cashOn(s.bank.id);
      await attributeInterestPaidToBank(s.db);
      if (!debitFirst) await debit();
      for (let i = 0; i < times; i++) await attributeInterestPaidToBank(s.db);
      const out = { rows: await s.rows(), same: (await s.cashOn(s.bank.id)) === before };
      s.close();
      return out;
    };
    const [a, b, c] = [await run(true, 1), await run(false, 1), await run(false, 3)];
    expect(a.same && b.same && c.same).toBe(true);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });

  it("SOUND: deleting the deposit gives every row back as the bank printed it, taxed readings included", async () => {
    const s = await setup();
    const d = await s.deposit("Deposit N", monthly(132000, "8.3", "2018-01-05", { issuer: "Sample Finance Ltd" }));
    for (const [date, amount] of [["2018-02-21", "913"], ["2018-03-22", "913"], ["2018-04-21", "822"], ["2018-05-23", "822"]] as const) await s.credit(s.bank.id, date, amount, `${FINANCE}${date}`);
    await attributeInterestPaidToBank(s.db);
    for (const t of (await repo.allTransactions(s.db)).filter((x) => x.accountId === s.platform.id)) await repo.deleteTransaction(s.db, t.id);
    await perform(s.db, "instrument.delete", { id: d.instrument.id });
    await attributeInterestPaidToBank(s.db);
    expect(await s.rows()).toEqual(["2018-02-21 DEPOSIT 913.00 0.00", "2018-03-22 DEPOSIT 913.00 0.00", "2018-04-21 DEPOSIT 822.00 0.00", "2018-05-23 DEPOSIT 822.00 0.00"]);
    s.close();
  });
});
