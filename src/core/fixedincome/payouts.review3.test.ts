// Adversarial review of a payout deposit's interest and a bond's coupons found in the bank.
// Synthetic rows only. Cases marked FAILS (they did, before the rule) state what a general rule should do; cases marked SOUND
// were checked and hold.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildAnalytics } from "@/core/analytics/context";
import { extractFlows } from "@/core/analytics/flows";
import { perform } from "@/core/decisions/journal";
import { buildPositionBook } from "@/core/engine/positions";
import { attributeReportedIncome } from "@/core/income";
import { D, ZERO } from "@/core/model/decimal";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { autoConfirm, listTransferLinks } from "@/core/transfers";
import { createFixedIncomeHolding } from "./book";
import { attributeInterestPaidToBank, listPayoutSuggestions } from "./payouts";
import { priceBondsFromEvidence } from "./scan";
import { termsOf, type FixedIncomeTerms } from "./terms";

const monthly = (principal: number, rate: string, startDate = "2022-01-15", extra: Partial<FixedIncomeTerms> = {}): FixedIncomeTerms => ({
  kind: "fd",
  principal: D(principal),
  rate: D(rate),
  startDate,
  maturityDate: "2024-11-12",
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
  const row = (accountId: string, date: string, amount: string, narration: string, type: Type = "DEPOSIT") =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, sourceRowHash: `${accountId}-${date}-${narration}` });
  const credit = (accountId: string, date: string, amount: string, narration: string) => row(accountId, date, amount, narration);
  const deposit = (name: string, terms: FixedIncomeTerms, accountId = platform.id) => createFixedIncomeHolding(db, { accountId, name, terms, booking: "opening_balance" });
  /** Bank rows as "date type amount taxes → holding's name". */
  const rows = async () => {
    const names = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.name]));
    return (await repo.allTransactions(db))
      .filter((t) => t.accountId === bank.id || t.accountId === other.id)
      .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.amount.cmp(b.amount) || (a.narration ?? "").localeCompare(b.narration ?? ""))
      .map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)} ${t.taxes.toFixed(2)}${t.instrumentId ? ` → ${names.get(t.instrumentId)}` : ""}`);
  };
  /** The account's cash as the engine holds it (not the test's own arithmetic). */
  const cashOf = async (accountId: string) =>
    (buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.accountId === accountId && p.instrumentId === null)?.quantity ?? ZERO).toFixed(2);
  /** The user confirms every sender To settle suggests. */
  const acceptAll = async () => {
    for (const s of await listPayoutSuggestions(db)) await perform(db, "payout.accept", { instrumentId: s.instrumentId, sender: s.sender });
  };
  return { db, close, platform, bank, other, row, credit, deposit, rows, cashOf, acceptAll };
}

const OWN = "NEFT CR-SMPL0000123-A B SAMPLE HOLDER-A B SAMPLE HOLDER-SMPLN";
const NAMED = "NEFT/SMPLN0001/A B Sample Holder/ZENITH SMALL FINANCE /";

describe("payout interest review: the amount bands", () => {
  // No tax is read into a credit, the 5% band is kept for judging a sender, a
  // sender naming nobody is only suggested, and a confirmed sender is trusted on the deposit's schedule. February (414.25, 7.9%
  // under 450, outside the band) does not make the sender, but once the user confirms it, February is its interest as it arrived.
  it("an issuer that pays monthly interest by the days in the month: no tax is invented for February; once the sender is confirmed every month is typed as it arrived", async () => {
    const { db, close, bank, credit, deposit, rows, acceptAll } = await setup();
    // 60,000 at 9% on actual days ÷ 365: 31 days 458.63, 28 days 414.25, 30 days 443.84
    await deposit("Deposit A", monthly(60000, "9", "2022-01-01"));
    for (const [date, amount] of [["2022-01-31", "458.63"], ["2022-02-28", "414.25"], ["2022-03-31", "458.63"], ["2022-04-30", "443.84"]] as const) await credit(bank.id, date, amount, `${OWN}${date}`);
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toEqual([]);
    await acceptAll();
    // 458.63 is 1.9% over 450 and 443.84 0.6% under 446.67: in the band; 414.25 is not, but lands on the schedule (a month after
    // 31 Jan) from the confirmed sender: its interest at what arrived, no tax
    expect(await rows()).toEqual([
      "2022-01-31 INTEREST 458.63 0.00 → Deposit A",
      "2022-02-28 INTEREST 414.25 0.00 → Deposit A",
      "2022-03-31 INTEREST 458.63 0.00 → Deposit A",
      "2022-04-30 INTEREST 443.84 0.00 → Deposit A",
    ]);
    close();
  });

  // The sender names nobody, so both deposits' credits are suggestions; once confirmed, each takes its own.
  it("of two deposits whose interest differs by a tenth, neither takes the other's credits less tax; confirmed, each gets its own", async () => {
    const { db, close, bank, credit, deposit, rows, acceptAll } = await setup();
    // 60,000 at 9% pays 446.67 a month; 54,000 at 9% pays 402.00, which is also nine tenths of the first
    await deposit("Deposit A", monthly(60000, "9", "2022-01-15"));
    await deposit("Deposit B", monthly(54000, "9", "2022-01-16"));
    for (const date of ["2022-02-28", "2022-03-31", "2022-04-30"]) {
      await credit(bank.id, date, "402", `${OWN}${date}a`);
      await credit(bank.id, date, "447", `${OWN}${date}b`);
    }
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toEqual([]);
    expect((await listPayoutSuggestions(db)).map((s) => s.credits.length)).toEqual([3, 3]);
    await acceptAll();
    expect(await rows()).toEqual(
      ["2022-02-28", "2022-03-31", "2022-04-30"].flatMap((date) => [`${date} INTEREST 402.00 0.00 → Deposit B`, `${date} INTEREST 447.00 0.00 → Deposit A`]),
    );
    close();
  });
});

describe("payout interest review: whose credits they are", () => {
  it("FAILS: a tenant's monthly rent of a like sum outnumbers the issuer's own named credits and is typed the deposit's interest, with a tax", async () => {
    const { db, close, bank, credit, deposit, rows, cashOf } = await setup();
    // 10,00,000 at 9% pays 7,444.44 a month; the rent is 7,000 on the 5th. Statements read to mid-June: five rents, four interests
    await deposit("Deposit A", monthly(1000000, "9", "2022-01-15"));
    for (const date of ["2022-02-28", "2022-03-31", "2022-04-30", "2022-05-31"]) await credit(bank.id, date, "7444.44", NAMED);
    for (const date of ["2022-02-05", "2022-03-05", "2022-04-05", "2022-05-05", "2022-06-05"]) await credit(bank.id, date, "7000", "NEFT CR-OTHR0000777-RAVI TENANT-A B SAMPLE HOLDER-RENT");
    const before = await cashOf(bank.id);
    await attributeInterestPaidToBank(db);
    expect(await cashOf(bank.id)).toBe(before);
    const got = await rows();
    expect(got.filter((r) => r.includes(" 7000.00 ") || r.includes(" 7500.00 "))).toEqual(["2022-02-05", "2022-03-05", "2022-04-05", "2022-05-05", "2022-06-05"].map((d) => `${d} DEPOSIT 7000.00 0.00`));
    expect(got.filter((r) => r.includes("7444.44"))).toEqual(["2022-02-28", "2022-03-31", "2022-04-30", "2022-05-31"].map((d) => `${d} INTEREST 7444.44 0.00 → Deposit A`));
    close();
  });

  it("FAILS: with the interest paid into a bank that is not tracked, three rents alone become the deposit's interest less a tax of 500 each", async () => {
    const { db, close, bank, credit, deposit, rows } = await setup();
    await deposit("Deposit A", monthly(1000000, "9", "2022-01-15"));
    for (const date of ["2022-02-05", "2022-03-05", "2022-04-05"]) await credit(bank.id, date, "7000", "NEFT CR-OTHR0000777-RAVI TENANT-A B SAMPLE HOLDER-RENT");
    await attributeInterestPaidToBank(db);
    expect(await rows()).toEqual(["2022-02-05 DEPOSIT 7000.00 0.00", "2022-03-05 DEPOSIT 7000.00 0.00", "2022-04-05 DEPOSIT 7000.00 0.00"]);
    close();
  });

  it("FAILS: an issuer whose narration says the month it pays for is a new sender every month, so one credit of the series is taken", async () => {
    const { db, close, bank, credit, deposit, rows } = await setup();
    await deposit("Deposit A", monthly(60000, "9"));
    for (const [date, month] of [["2022-02-28", "FEB"], ["2022-03-31", "MAR"], ["2022-04-30", "APR"], ["2022-05-31", "MAY"]] as const) await credit(bank.id, date, "447", `NEFT/SMPLN0001/ZENITH SMALL FINANCE /PAYOUT FOR ${month}`);
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toHaveLength(4);
    close();
  });

  it("FAILS: a credit the bank's own type rule read as interest (narration \"FD INT\") and that names the issuer is never the deposit's", async () => {
    const { db, close, bank, row, deposit, rows } = await setup();
    await deposit("Deposit A", monthly(60000, "9"));
    // presets/builtin.ts types "FD INT…", "INT PD", "INTEREST PAID" credits INTEREST at import; the rule reads DEPOSIT rows only
    for (const date of ["2022-02-28", "2022-03-31", "2022-04-30"]) await row(bank.id, date, "447", "NEFT/SMPLN0001/ZENITH SMALL FINANCE /FD INT", "INTEREST");
    await attributeInterestPaidToBank(db);
    expect(await rows()).toEqual(["2022-02-28", "2022-03-31", "2022-04-30"].map((d) => `${d} INTEREST 447.00 0.00 → Deposit A`));
    close();
  });
});

describe("payout interest review: order and undo", () => {
  // the holder's standing transfer of 447 a month from Other Bank into Sample Bank, each side on its own statement
  const IN = "NEFT CR-OTHER BANK-A B SAMPLE HOLDER-SELF ";
  const OUT = "NEFT DR-SAMPLE BANK-A B SAMPLE HOLDER-SELF ";
  const DATES = ["2022-02-28", "2022-03-31", "2022-04-30"];
  /** What afterStatements does after a file, in its order: the interest rule, then Confirm all. */
  const afterFile = async (db: Parameters<typeof attributeInterestPaidToBank>[0]) => {
    await attributeInterestPaidToBank(db);
    await autoConfirm(db, {});
  };
  async function build(depositFirst: boolean) {
    const s = await setup();
    if (depositFirst) await s.deposit("Deposit A", monthly(60000, "9"));
    for (const d of DATES) await s.credit(s.bank.id, d, "447", `${IN}${d.replace(/-/g, "")}`);
    await afterFile(s.db);
    for (const d of DATES) await s.row(s.other.id, d, "447", `${OUT}${d.replace(/-/g, "")}`, "WITHDRAWAL");
    await afterFile(s.db);
    if (!depositFirst) {
      await s.deposit("Deposit A", monthly(60000, "9"));
      await attributeInterestPaidToBank(s.db);
    }
    const out = { rows: await s.rows(), links: (await listTransferLinks(s.db)).length };
    s.close();
    return out;
  }

  it("SOUND: with both banks read before the deposit is added, the three credits are transfers and stay so", async () => {
    const banksFirst = await build(false);
    expect(banksFirst.links).toBe(3);
    expect(banksFirst.rows.filter((r) => r.includes("INTEREST"))).toEqual([]);
  });

  it("FAILS: the same files with the deposit added first end differently: the credits are typed interest before their other side arrives, and are never linked", async () => {
    const [depositFirst, banksFirst] = [await build(true), await build(false)];
    expect(depositFirst).toEqual(banksFirst);
  });

  // No credit is read as interest less tax; the 554 credits from the issuer's own sender,
  // on the schedule, are its interest as they arrived, so the user's retype to a plain deposit moves no cash.
  it("the 554 credits are the deposit's interest at 554, no tax; typed back to a plain deposit, the bank's cash never moves", async () => {
    const { db, close, bank, credit, deposit, cashOf } = await setup();
    await deposit("Deposit N", monthly(84000, "8.8", "2022-01-03", { issuer: "Sample Finance Ltd" }));
    const made = [];
    for (const [date, amount] of [["2022-02-12", "616"], ["2022-03-13", "616"], ["2022-04-12", "554"], ["2022-05-14", "554"]] as const) made.push(await credit(bank.id, date, amount, `NEFT CR-OTHR0000045-SAMPLE FINANCE LTD-${date}`));
    const before = await cashOf(bank.id);
    await attributeInterestPaidToBank(db);
    expect(await cashOf(bank.id)).toBe(before);
    // the row form sends every field as it shows them; the user changes the type and clears the holding
    const t = (await repo.getTransaction(db, made[2]!.id))!;
    expect([t.type, t.amount.toFixed(2), t.taxes.toFixed(2)]).toEqual(["INTEREST", "554.00", "0.00"]);
    const { accountId, tradeDate, quantity, price, amount, fees, taxes, currency, narration, notes } = t;
    await perform(db, "txn.update", { id: t.id, patch: { accountId, instrumentId: null, type: "DEPOSIT", tradeDate, quantity, price, amount, fees, taxes, currency, narration, notes } });
    await attributeInterestPaidToBank(db);
    expect(await cashOf(bank.id)).toBe(before);
    close();
  });

  it("SOUND: the rows' ids decide nothing: the same credits made in the opposite order are given to the same deposits", async () => {
    const run = async (reverse: boolean) => {
      const { db, close, bank, credit, deposit, rows } = await setup();
      await deposit("Deposit 1", monthly(60000, "9", "2022-01-15"));
      await deposit("Deposit 2", monthly(60000, "9", "2022-01-16"));
      const made: [string, string][] = ["2022-02-28", "2022-03-31", "2022-04-30"].flatMap((d) => [[d, `${OWN}${d}a`], [d, `${OWN}${d}b`]] as [string, string][]);
      for (const [d, n] of reverse ? [...made].reverse() : made) await credit(bank.id, d, "447", n);
      await attributeInterestPaidToBank(db);
      const names = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.name]));
      const got = (await repo.allTransactions(db)).filter((t) => t.accountId === bank.id).map((t) => `${t.tradeDate} ${t.narration} → ${names.get(t.instrumentId ?? "")}`).sort();
      expect(await rows()).toHaveLength(6);
      close();
      return got;
    };
    expect(await run(true)).toEqual(await run(false));
  });

  // The 554 credit is the deposit's interest as it arrived (its trusted sender, on the schedule), not 616 less tax.
  it("SOUND: a payout typed in the bank is one flow out of the holding, as it arrived, for the portfolio and for the deposit; none for the bank's holdings", async () => {
    const { db, close, bank, credit, deposit } = await setup();
    const a = await deposit("Deposit N", monthly(84000, "8.8", "2022-01-03", { issuer: "Sample Finance Ltd" }));
    for (const [date, amount] of [["2022-02-12", "616"], ["2022-03-13", "616"], ["2022-04-12", "554"]] as const) await credit(bank.id, date, amount, `NEFT CR-OTHR0000045-SAMPLE FINANCE LTD-${date}`);
    await attributeInterestPaidToBank(db);
    const an = buildAnalytics(await loadEngineInput(db));
    const flows = (scope: Parameters<typeof extractFlows>[1]) => extractFlows(an, scope, "2022-01-31", "2022-06-30").flows.map((f) => `${f.date} ${f.type} ${f.amountInr.toFixed(2)}`);
    const income = ["2022-02-12 INTEREST 616.00", "2022-03-13 INTEREST 616.00", "2022-04-12 INTEREST 554.00"];
    expect(flows({ kind: "portfolio" })).toEqual(income);
    expect(flows({ kind: "instrument", instrumentId: a.instrument.id })).toEqual(income);
    // the bank as the Returns page shows it (its holdings alone): the deposit is held elsewhere, so nothing. The whole
    // account (cash too) does see the interest arrive from the account that holds the deposit (E2), which is right
    expect(flows({ kind: "account", accountId: bank.id, holdingsOnly: true })).toEqual([]);
    expect(flows({ kind: "account", accountId: bank.id })).toEqual(income.map((f) => f.replace(/ (\d)/, " -$1")));
    close();
  });
});

describe("bond coupon review", () => {
  const bondTerms = (maturityDate: string, extra: Partial<FixedIncomeTerms> = {}): FixedIncomeTerms => ({
    kind: "bond",
    principal: D(100000),
    rate: D("10.9"),
    startDate: "2022-09-06",
    maturityDate,
    compounding: "simple",
    payout: "monthly",
    faceValue: D(100000),
    couponRate: D("10.9"),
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

  it("FAILS: an earlier, smaller credit from the issuer takes the coupon date, and the coupon paid on the date itself stays a plain deposit", async () => {
    const { db, close, bank, credit, bond, rows } = await bondSetup();
    // coupon 908.33 on the 13th; three days before, the issuer pays 600 of something else (another holding's, a correction)
    await bond("Example NCD", bondTerms("2024-04-13"));
    await credit(bank.id, "2022-12-10", "600", `${PAYER}x`);
    await credit(bank.id, "2022-12-13", "908.33", `${PAYER}y`);
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toEqual(["2022-12-13 INTEREST 908.33 0.00 → Example NCD"]);
    close();
  });

  it("FAILS: a coupon date a reported line has already been paid for is still open to the rule: the bond is paid twice for one date", async () => {
    const { db, close, bank, bonds, credit, bond, rows } = await bondSetup();
    const b = await bond("Example NCD", bondTerms("2024-04-13", { couponRate: D("10.50"), rate: D("10.50") }));
    await credit(bank.id, "2022-12-13", "776.71", `${PAYER}1`);
    await credit(bank.id, "2022-12-15", "700", `${PAYER}2`);
    await repo.insertReportedIncome(db, [{ id: "line-1", accountId: bonds.id, instrumentId: b.instrument.id, importBatchId: null, kind: "INTEREST", date: "2022-12-12", quantity: D(1), perUnit: D("863.01"), amount: D("863.01"), currency: "INR", symbol: null, isin: "INE000A07AA1", source: "test", matchedTxnId: null, matchedPriorType: null, createdAt: "2023-01-01T00:00:00.000Z" }]);
    // afterStatements' order: the reported lines first, then the terms' rule
    expect(await attributeReportedIncome(db)).toHaveLength(1);
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r.includes("→ Example NCD"))).toEqual(["2022-12-13 INTEREST 863.01 86.30 → Example NCD"]);
    close();
  });

  it("FAILS: a bond whose terms are read from its evidence flips at every run: its coupons typed, its frequency re-read from them, the coupons released", async () => {
    const { db, close, bank, credit } = await setup();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Sample Broking", type: "broker", currency: "INR", country: "IN" });
    // 12% monthly, paid on the 21st; no terms on record, so they are read from the symbol: monthly assumed, maturity 31 Dec 2025 assumed
    const inst = await repo.createInstrument(db, { kind: "bond", name: "EXAMPLE FINANCE 12 NCD", symbol: "1200EXFN25", isin: "INE000A07AB9", currency: "INR", assetClass: "debt", geography: "india" });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: inst.id, type: "BUY", tradeDate: "2023-02-08", quantity: D(10), price: D(1000), amount: D(10000), fees: ZERO, taxes: ZERO, currency: "INR" });
    for (let m = 3; m <= 12; m++) await credit(bank.id, `2023-${String(m).padStart(2, "0")}-21`, "100", `${PAYER}${m}`);
    await priceBondsFromEvidence(db);
    expect(termsOf((await repo.getInstrument(db, inst.id))!)).toMatchObject({ couponFrequency: "monthly", maturityDate: "2025-12-31" });
    const state = async () => {
      // afterStatements' order: the interest rule, later the terms from the evidence
      await attributeInterestPaidToBank(db);
      await priceBondsFromEvidence(db);
      const typed = (await repo.allTransactions(db)).filter((t) => t.accountId === bank.id && t.type === "INTEREST").length;
      return `${typed} coupons typed, ${termsOf((await repo.getInstrument(db, inst.id))!)!.couponFrequency}`;
    };
    const [first, second, third] = [await state(), await state(), await state()];
    expect([second, third]).toEqual([first, first]);
    close();
  });
});
