// How interest and coupons are read from bank credits: no "interest less tax" reading; automatic only when the narration names
// the issuer or the platform, a suggestion on To settle otherwise, confirmed or rejected by a recorded decision; the sender
// naming the issuer wins; a report's line replaces the app's own typed row, also one an earlier version booked with a tax.
// Synthetic rows only; figures worked by hand in the comments.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { perform } from "@/core/decisions/journal";
import { loadSetup, parseSetup, serialiseSetup } from "@/core/decisions/file";
import { buildPositions } from "@/core/engine/positions";
import { attributeReportedIncome } from "@/core/income";
import { adjustToStatementCheckpoints } from "@/core/importers/opening";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { openItems } from "@/core/settle";
import { createFixedIncomeHolding } from "./book";
import { attributeInterestPaidToBank, listPayoutSuggestions } from "./payouts";
import { payoutSuggestionOf } from "./payoutSuggestions";
import type { FixedIncomeTerms } from "./terms";

const monthly = (principal: number, rate: string, startDate = "2023-01-15", extra: Partial<FixedIncomeTerms> = {}): FixedIncomeTerms => ({
  kind: "fd",
  principal: D(principal),
  rate: D(rate),
  startDate,
  maturityDate: "2025-11-19",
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
  const row = (date: string, amount: string, narration: string, type: "DEPOSIT" | "INTEREST" = "DEPOSIT", instrumentId: string | null = null) =>
    repo.createTransaction(db, { accountId: bank.id, instrumentId, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, sourceRowHash: `${date}-${narration}-${amount}` });
  const deposit = (name: string, terms: FixedIncomeTerms) => createFixedIncomeHolding(db, { accountId: platform.id, name, terms, booking: "opening_balance" });
  const rows = async () => {
    const names = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.name]));
    return (await repo.allTransactions(db))
      .filter((t) => t.accountId === bank.id)
      .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.amount.cmp(b.amount) || (a.narration ?? "").localeCompare(b.narration ?? ""))
      .map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)} ${t.taxes.toFixed(2)}${t.instrumentId ? ` → ${names.get(t.instrumentId)}` : ""}`);
  };
  /** The bank's cash through `on`, as the engine holds it. */
  const cashOn = async (on = "2099-12-31") =>
    (buildPositions((await repo.allTransactions(db)).filter((t) => t.tradeDate <= on)).find((p) => p.accountId === bank.id && p.instrumentId === null)?.quantity ?? ZERO).toFixed(2);
  const answer = async (yes: boolean, name?: string) => {
    const ids = new Map((await repo.listInstruments(db)).map((i) => [i.name, i.id]));
    for (const s of await listPayoutSuggestions(db)) if (name === undefined || ids.get(name) === s.instrumentId) await perform(db, yes ? "payout.accept" : "payout.reject", { instrumentId: s.instrumentId, sender: s.sender });
  };
  return { db, close, platform, bank, row, deposit, rows, cashOn, answer };
}

/** Narrations: the holder's own name only (names nobody), the issuer named, a company named that is neither. */
const OWN = "NEFT CR-SMPL0000123-A B SAMPLE HOLDER-A B SAMPLE HOLDER-SMPLN";
const NAMED = "NEFT/SMPLN0001/A B Sample Holder/ZENITH SMALL FINANCE /";
const FINANCE = "NEFT CR-OTHR0000045-SAMPLE FINANCE LTD-";

/** A row as an earlier version left it: the credit read as the interest less 10% tax (`printed` what arrived). */
async function legacyTaxed(db: Db, id: string, instrumentId: string, gross: string, printed: string) {
  await repo.updateTransaction(db, id, { type: "INTEREST", instrumentId, amount: D(gross), taxes: D(gross).minus(D(printed)), raw: { payoutOf: instrumentId, payoutPrinted: printed } });
}

describe("a credit is booked as it arrived; rows an earlier version read less tax are given back and judged again", () => {
  it("a named issuer's 945 credits read as 1050 less 105 tax are booked again at 945, no tax (its sender is trusted on the schedule); the bank's cash stays the printed balance throughout", async () => {
    const { db, close, bank, row, deposit, rows, cashOn } = await setup();
    // 1,50,000 at 8.4% monthly: 1050.00 a month (or 1,042.73 discounted); 945 is 10% under both, outside the 5% band
    const n = await deposit("Deposit N", monthly(150000, "8.4", "2023-01-03", { issuer: "Sample Finance Ltd" }));
    const made = [];
    for (const [date, amount] of [["2023-02-19", "1050"], ["2023-03-20", "1050"], ["2023-04-19", "945"], ["2023-05-21", "945"]] as const) made.push(await row(date, amount, `${FINANCE}${date}`));
    // the bank prints 4,990 on 30 June: 1,050 + 1,050 + 945 + 945 = 3,990 and a statement gap of 1,000
    await repo.addCheckpoint(db, { accountId: bank.id, date: "2023-06-30", kind: "balance", value: D(4990), currency: "INR", source: "test" });
    expect((await adjustToStatementCheckpoints(db, bank.id)).map((a) => a.amount.toFixed())).toEqual(["1000"]);
    await attributeInterestPaidToBank(db);
    for (const t of made.slice(2)) await legacyTaxed(db, t.id, n.instrument.id, "1050", "945");
    expect(await cashOn("2023-06-30")).toBe("4990.00");
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => !r.includes("1000.00"))).toEqual([
      "2023-02-19 INTEREST 1050.00 0.00 → Deposit N",
      "2023-03-20 INTEREST 1050.00 0.00 → Deposit N",
      "2023-04-19 INTEREST 945.00 0.00 → Deposit N",
      "2023-05-21 INTEREST 945.00 0.00 → Deposit N",
    ]);
    expect(await cashOn("2023-06-30")).toBe("4990.00");
    expect(await attributeInterestPaidToBank(db)).toEqual([]);
    expect(await cashOn("2023-06-30")).toBe("4990.00");
    close();
  });

  it("a credit another deposit's terms fit exactly is judged again for that one: the 402s an older deposit read less tax go to the 54,000 deposit (once its sender is confirmed)", async () => {
    const { db, close, row, deposit, rows, cashOn, answer } = await setup();
    // A: 60,000 at 9% pays 450.00 / 446.67; B: 54,000 at 9% pays 405.00 / 402.00. An earlier version gave B's 402s to A as 446.67 less 44.67
    const a = await deposit("Deposit A", monthly(60000, "9", "2023-01-15"));
    await deposit("Deposit B", monthly(54000, "9", "2023-01-16"));
    const made = [];
    for (const date of ["2023-02-28", "2023-03-31", "2023-04-30"]) made.push(await row(date, "402", `${OWN}${date}`));
    const before = await cashOn();
    for (const t of made) await legacyTaxed(db, t.id, a.instrument.id, "446.67", "402");
    expect(await cashOn()).toBe(before);
    await attributeInterestPaidToBank(db);
    // given back as printed; the sender names nobody, so B's is a suggestion
    expect(await rows()).toEqual(["2023-02-28 DEPOSIT 402.00 0.00", "2023-03-31 DEPOSIT 402.00 0.00", "2023-04-30 DEPOSIT 402.00 0.00"]);
    expect((await listPayoutSuggestions(db)).length).toBe(1);
    await answer(true);
    expect(await rows()).toEqual(["2023-02-28", "2023-03-31", "2023-04-30"].map((d) => `${d} INTEREST 402.00 0.00 → Deposit B`));
    expect(await cashOn()).toBe(before);
    close();
  });
});

describe("automatic only when the narration names the issuer or the platform; otherwise the user's word on To settle", () => {
  it("three credits that name nobody are listed on To settle and typed only once confirmed, with what the sender pays later", async () => {
    const { db, close, row, deposit, rows, cashOn, answer } = await setup();
    await deposit("Deposit A", monthly(60000, "9"));
    for (const date of ["2023-02-28", "2023-03-31", "2023-04-30"]) await row(date, "447", `${OWN}${date}`);
    const before = await cashOn();
    expect(await attributeInterestPaidToBank(db)).toEqual(["Deposit A: 3 credits in Sample Bank · Savings look like its interest (₹1,341); say whether they are on To settle"]);
    expect((await rows()).every((r) => r.includes("DEPOSIT"))).toBe(true);
    const items = (await openItems(db, "2023-06-30")).filter((i) => payoutSuggestionOf(i) !== null);
    expect(items.map((i) => i.title)).toEqual(["These 3 credits look like the interest of Deposit A"]);
    await answer(true);
    expect(await rows()).toEqual(["2023-02-28", "2023-03-31", "2023-04-30"].map((d) => `${d} INTEREST 447.00 0.00 → Deposit A`));
    expect((await openItems(db, "2023-06-30")).filter((i) => payoutSuggestionOf(i) !== null)).toEqual([]);
    // the next statement's credit from the same sender is the deposit's at once
    await row("2023-05-31", "447", `${OWN}2023-05-31`);
    await attributeInterestPaidToBank(db);
    expect((await rows()).at(-1)).toBe("2023-05-31 INTEREST 447.00 0.00 → Deposit A");
    expect(await cashOn()).toBe(D(before).plus(447).toFixed(2));
    close();
  });

  it("rejected, they stay plain and the sender is not suggested for that deposit again, even as it pays more", async () => {
    const { db, close, row, deposit, rows, answer } = await setup();
    await deposit("Deposit A", monthly(60000, "9"));
    for (const date of ["2023-02-28", "2023-03-31", "2023-04-30"]) await row(date, "447", `${OWN}${date}`);
    await attributeInterestPaidToBank(db);
    await answer(false);
    await row("2023-05-31", "447", `${OWN}2023-05-31`);
    expect(await attributeInterestPaidToBank(db)).toEqual([]);
    expect(await listPayoutSuggestions(db)).toEqual([]);
    expect((await rows()).every((r) => r.includes("DEPOSIT"))).toBe(true);
    close();
  });

  it("the answer replays on a rebuild whose rows came in the other order, by what the deposit and the sender are, not their ids", async () => {
    const build = async (reverse: boolean) => {
      const s = await setup();
      await s.deposit("Deposit A", monthly(60000, "9"));
      const dates = ["2023-02-28", "2023-03-31", "2023-04-30", "2023-05-31"];
      for (const date of reverse ? [...dates].reverse() : dates) await s.row(date, "447", `${OWN}${date}`);
      await attributeInterestPaidToBank(s.db);
      return s;
    };
    const one = await build(false);
    await one.answer(true);
    const decisions = parseSetup(await serialiseSetup(one.db)).decisions.filter((d) => d.kind === "payout.accept");
    expect(decisions).toHaveLength(1);
    const two = await build(true);
    await loadSetup(two.db, { ...parseSetup(await serialiseSetup(one.db)), decisions });
    expect(await two.rows()).toEqual(await one.rows());
    expect((await two.rows()).filter((r) => r.includes("→ Deposit A"))).toHaveLength(4);
    one.close();
    two.close();
  });

  it("credits the user typed as the deposit's interest by hand say its sender: the next ones from it are typed on their own", async () => {
    const { db, close, row, deposit, rows, answer } = await setup();
    const a = await deposit("Deposit A", monthly(60000, "9", "2023-01-15"));
    await deposit("Deposit B", monthly(60000, "9", "2023-01-16"));
    for (const date of ["2023-02-28", "2023-03-31", "2023-04-30"]) {
      // A's March typed by hand; each month the same sender pays both deposits
      if (date === "2023-03-31") await row(date, "447", `${OWN}${date}a`, "INTEREST", a.instrument.id);
      else await row(date, "447", `${OWN}${date}a`);
      await row(date, "447", `${OWN}${date}b`);
    }
    await attributeInterestPaidToBank(db);
    // A takes one credit a month from the sender it has (its March by hand); B's three wait for the user's word
    expect((await rows()).filter((r) => r.endsWith("→ Deposit A"))).toHaveLength(3);
    expect((await listPayoutSuggestions(db)).map((s) => s.credits.length)).toEqual([3]);
    await answer(true, "Deposit B");
    expect((await rows()).filter((r) => r.startsWith("2023-03-31"))).toEqual(["2023-03-31 INTEREST 447.00 0.00 → Deposit A", "2023-03-31 INTEREST 447.00 0.00 → Deposit B"]);
    expect((await rows()).filter((r) => r.includes("DEPOSIT"))).toEqual([]);
    close();
  });

  it("a bond's coupons from a sender that names neither issuer nor platform are a suggestion; one naming the platform is the coupon on its own", async () => {
    const { db, close, row, rows, answer } = await setup();
    const bonds = await repo.createAccount(db, { name: "Bonds", institution: "Orchid Bonds", type: "bond_platform", currency: "INR", country: "IN" });
    const terms: FixedIncomeTerms = { kind: "bond", principal: D(100000), rate: D("10.25"), startDate: "2023-06-21", maturityDate: "2025-02-03", compounding: "simple", payout: "monthly", faceValue: D(100000), couponRate: D("10.25"), couponFrequency: "monthly", issuer: "Example Finance Ltd", platform: "Orchid Bonds" };
    await createFixedIncomeHolding(db, { accountId: bonds.id, name: "Example NCD", terms, units: D(1), booking: "opening_balance", tradeDate: terms.startDate });
    // the coupon is 1,00,000 × 10.25% ÷ 12 = 854.17, due on the 3rd; a trustee pays it under its own name
    for (const date of ["2023-08-03", "2023-09-04", "2023-10-03"]) await row(date, "854.17", `NEFT CR-OTHR0000777-TRUSTEE PAYMENTS-A B SAMPLE HOLDER-${date}`);
    await row("2023-11-03", "854.17", "NEFT CR-ORCHID BONDS-A B SAMPLE HOLDER-COUPON");
    expect(await attributeInterestPaidToBank(db)).toEqual([
      "Example NCD: 1 interest payment found in the bank (₹854.17)",
      "Example NCD: 3 credits in Sample Bank · Savings look like its coupons (₹2,562.51); say whether they are on To settle",
    ]);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toEqual(["2023-11-03 INTEREST 854.17 0.00 → Example NCD"]);
    await answer(true);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toHaveLength(4);
    close();
  });
});

describe("a confirmed sender is trusted on the deposit's schedule", () => {
  it("credits that step down from 1050 to 945 when tax starts being deducted stay its interest, as they arrived; the sender's refund off the schedule stays plain", async () => {
    const { db, close, row, deposit, rows, cashOn } = await setup();
    // 1,50,000 at 8.4% monthly: 1050.00; from June the issuer deducts 10% at source and pays 945 (1050 × 0.9 = 945)
    await deposit("Deposit N", monthly(150000, "8.4", "2023-01-03", { issuer: "Sample Finance Ltd" }));
    const dates = ["2023-02-19", "2023-03-20", "2023-04-19", "2023-05-21", "2023-06-19", "2023-07-19", "2023-08-20"];
    for (const [i, date] of dates.entries()) await row(date, i < 4 ? "1050" : "945", `${FINANCE}${date}`);
    // the issuer's refund of a charge, mid-month: 15 days from any payout day, off the schedule
    await row("2023-07-04", "500", `${FINANCE}REFUND`);
    const before = await cashOn();
    await attributeInterestPaidToBank(db);
    expect(await rows()).toEqual([
      ...dates.slice(0, 4).map((d) => `${d} INTEREST 1050.00 0.00 → Deposit N`),
      ...dates.slice(4, 5).map((d) => `${d} INTEREST 945.00 0.00 → Deposit N`),
      "2023-07-04 DEPOSIT 500.00 0.00",
      ...dates.slice(5).map((d) => `${d} INTEREST 945.00 0.00 → Deposit N`),
    ]);
    expect(await cashOn()).toBe(before);
    expect(await attributeInterestPaidToBank(db)).toEqual([]);
    close();
  });

  it("one sender paying two deposits: each takes its own credit a period, the step-down months too, never the other's", async () => {
    const { db, close, row, deposit, rows } = await setup();
    // N: 1,50,000 → 1050 (then 945); M: 3,00,000 → 2,100 (then 1,890, i.e. 2,100 × 0.9); same issuer, same days
    await deposit("Deposit N", monthly(150000, "8.4", "2023-01-03", { issuer: "Sample Finance Ltd" }));
    await deposit("Deposit M", monthly(300000, "8.4", "2023-01-04", { issuer: "Sample Finance Ltd" }));
    const dates = ["2023-02-19", "2023-03-20", "2023-04-19", "2023-05-21"];
    for (const [i, date] of dates.entries()) {
      await row(date, i < 2 ? "1050" : "945", `${FINANCE}${date}`);
      await row(date, i < 2 ? "2100" : "1890", `${FINANCE}${date}`);
    }
    await attributeInterestPaidToBank(db);
    expect(await rows()).toEqual(
      dates.flatMap((d, i) => [`${d} INTEREST ${i < 2 ? "1050.00" : "945.00"} 0.00 → Deposit N`, `${d} INTEREST ${i < 2 ? "2100.00" : "1890.00"} 0.00 → Deposit M`]),
    );
    close();
  });
});

describe("the sender naming the issuer or the platform wins", () => {
  it("over one with more credits that fit: those are neither typed nor suggested", async () => {
    const { db, close, row, deposit, rows } = await setup();
    await deposit("Deposit A", monthly(60000, "9"));
    for (const date of ["2023-02-05", "2023-03-05", "2023-04-05", "2023-05-05", "2023-06-05"]) await row(date, "446", `NEFT CR-OTHR0000777-RAVI TENANT-A B SAMPLE HOLDER-RENT ${date}`);
    for (const date of ["2023-02-28", "2023-03-31", "2023-04-30"]) await row(date, "447", NAMED);
    await attributeInterestPaidToBank(db);
    expect((await rows()).filter((r) => r.includes("INTEREST"))).toEqual(["2023-02-28", "2023-03-31", "2023-04-30"].map((d) => `${d} INTEREST 447.00 0.00 → Deposit A`));
    expect(await listPayoutSuggestions(db)).toEqual([]);
    close();
  });
});

describe("a platform report's line replaces the app's own typed row", () => {
  it("also one an earlier version booked with a tax: the report's gross and tax stand, the bank's cash is what it printed, and the rule leaves it", async () => {
    const { db, close, platform, row, deposit, rows, cashOn } = await setup();
    const n = await deposit("Deposit N", monthly(150000, "8.4", "2023-01-03", { issuer: "Sample Finance Ltd" }));
    const made = [];
    for (const [date, amount] of [["2023-02-19", "1050"], ["2023-03-20", "1050"], ["2023-04-19", "945"]] as const) made.push(await row(date, amount, `${FINANCE}${date}`));
    const before = await cashOn();
    await attributeInterestPaidToBank(db);
    await legacyTaxed(db, made[2]!.id, n.instrument.id, "1050", "945");
    // the platform's report: April's interest 1050.00 gross, tax deducted at source 105 (1050 × 0.9 = 945.00)
    await repo.insertReportedIncome(db, [{ id: "line-apr", accountId: platform.id, instrumentId: n.instrument.id, importBatchId: null, kind: "INTEREST", date: "2023-04-18", quantity: null, perUnit: null, amount: D("1050"), currency: "INR", symbol: null, isin: null, source: "test", matchedTxnId: null, matchedPriorType: null, createdAt: "2024-01-01T00:00:00.000Z" }]);
    // afterStatements' order: the reported lines first, then the terms' rule
    expect(await attributeReportedIncome(db)).toHaveLength(1);
    await attributeInterestPaidToBank(db);
    expect(await rows()).toEqual(["2023-02-19 INTEREST 1050.00 0.00 → Deposit N", "2023-03-20 INTEREST 1050.00 0.00 → Deposit N", "2023-04-19 INTEREST 1050.00 105.00 → Deposit N"]);
    const taken = (await repo.getTransaction(db, made[2]!.id))!;
    expect((taken.raw as Record<string, unknown> | null)?.payoutOf).toBeUndefined();
    expect((await repo.allReportedIncome(db))[0]!.matchedTxnId).toBe(taken.id);
    expect(await cashOn()).toBe(before);
    close();
  });

  it("a row the rule typed as it arrived is taken over by a report line naming a smaller gross the same way (the report's figures)", async () => {
    const { db, close, platform, row, deposit, rows, cashOn } = await setup();
    const a = await deposit("Deposit A", monthly(60000, "9"));
    for (const date of ["2023-02-28", "2023-03-31", "2023-04-30"]) await row(date, "447", `${NAMED}${date}`);
    const before = await cashOn();
    await attributeInterestPaidToBank(db);
    // the report says March paid 447.00 exactly
    await repo.insertReportedIncome(db, [{ id: "line-mar", accountId: platform.id, instrumentId: a.instrument.id, importBatchId: null, kind: "INTEREST", date: "2023-03-31", quantity: null, perUnit: null, amount: D("447"), currency: "INR", symbol: null, isin: null, source: "test", matchedTxnId: null, matchedPriorType: null, createdAt: "2024-01-01T00:00:00.000Z" }]);
    expect(await attributeReportedIncome(db)).toHaveLength(1);
    await attributeInterestPaidToBank(db);
    expect(await rows()).toEqual(["2023-02-28", "2023-03-31", "2023-04-30"].map((d) => `${d} INTEREST 447.00 0.00 → Deposit A`));
    const march = (await repo.allTransactions(db)).find((t) => t.tradeDate === "2023-03-31")!;
    expect((march.raw as Record<string, unknown> | null)?.payoutOf).toBeUndefined();
    expect(await cashOn()).toBe(before);
    close();
  });
});
