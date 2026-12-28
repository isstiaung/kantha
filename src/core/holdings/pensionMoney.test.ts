import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { transferLinks } from "@/core/db/schema";
import { buildPositionBook, cashKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { declinePair, doubtfulTransferLinks, unlinkTransfer } from "@/core/transfers";
import { contributionCharges, linkPensionContributionsWithBank } from "./settlement";

async function setup() {
  const { db, close } = await testDb();
  const nps = await repo.createAccount(db, { name: "NPS", institution: "Protean", type: "nps", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const t = (accountId: string, type: "DEPOSIT" | "WITHDRAWAL", date: string, amount: string, narration: string) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
  const cash = async (accountId: string) => buildPositionBook(await repo.allTransactions(db)).get(cashKey(accountId, "INR"))?.quantity.toFixed(2) ?? "0.00";
  /** contribution date → the bank row it is paired with, as "date amount+fees narration" */
  const paired = async () => {
    const byId = new Map((await repo.allTransactions(db)).map((x) => [x.id, x]));
    const out: Record<string, string> = {};
    for (const l of await db.select().from(transferLinks)) {
      const [b, c] = [byId.get(l.outTxnId)!, byId.get(l.inTxnId)!];
      out[c.tradeDate] = `${b.tradeDate} ${b.amount.toFixed(2)}+${b.fees.toFixed(2)} ${b.narration}`;
    }
    return out;
  };
  return { db, close, nps, bank, t, cash, paired };
}

describe("a pension contribution is the bank's debit that paid it", () => {
  it("pairs each contribution with the debit that says the pension system; what the gateway or the point of presence kept becomes the payment's fees", async () => {
    const { db, close, nps, bank, t, cash, paired } = await setup();
    await t(bank.id, "DEPOSIT", "2019-10-31", "100000", "SALARY");
    await t(nps.id, "DEPOSIT", "2019-11-21", "7460", "By Contribution · Example Pension Services");
    await t(bank.id, "WITHDRAWAL", "2019-11-20", "7500", "BILLPAY 0001-NPS CONTRIBUTION-0002");
    await t(bank.id, "WITHDRAWAL", "2019-11-18", "7500", "0003 -TPT-RENT");
    await t(nps.id, "DEPOSIT", "2022-02-09", "2000", "By Voluntary Contributions · eNPS - Online");
    await t(bank.id, "WITHDRAWAL", "2022-02-07", "2010", "UPI-NATIONAL PENSION SYS-ENPS.RZP@SAMPLEBANK-0004");
    await t(nps.id, "DEPOSIT", "2022-06-17", "12000", "Tier-2 Contribution · eNPS - Online");
    await t(bank.id, "WITHDRAWAL", "2022-06-15", "12000", "UPI-NPS TRUST-NPSTRUST0005.RZP@OTHERBANK-0006");
    await t(nps.id, "DEPOSIT", "2022-06-20", "4000", "By Voluntary Contributions · Example Pension Services");
    await t(bank.id, "WITHDRAWAL", "2022-06-15", "4025", "UPI-EXAMPLE GATEWAY-0007-PROTEAN SAMPLE");
    const before = await cash(bank.id);
    const lines = await linkPensionContributionsWithBank(db);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("NPS contribution of ₹7,460 on 21 Nov 2019: left the bank on 20 Nov 2019, with ₹40 of charges.");
    expect(await paired()).toEqual({
      "2019-11-21": "2019-11-20 7460.00+40.00 BILLPAY 0001-NPS CONTRIBUTION-0002",
      "2022-02-09": "2022-02-07 2000.00+10.00 UPI-NATIONAL PENSION SYS-ENPS.RZP@SAMPLEBANK-0004",
      "2022-06-17": "2022-06-15 12000.00+0.00 UPI-NPS TRUST-NPSTRUST0005.RZP@OTHERBANK-0006",
      "2022-06-20": "2022-06-15 4000.00+25.00 UPI-EXAMPLE GATEWAY-0007-PROTEAN SAMPLE",
    });
    // the same money left the bank; the two sides of each link carry the same amount
    expect(await cash(bank.id)).toBe(before);
    expect(await doubtfulTransferLinks(db)).toEqual([]);
    expect(await linkPensionContributionsWithBank(db)).toEqual([]);
    // a pair unlinked by hand, as the Transfers page unlinks it, is not made again: the payment is whole again and stays so
    const link = (await db.select().from(transferLinks)).find((l) => l.note !== null)!;
    await declinePair(db, link.outTxnId, link.inTxnId);
    await unlinkTransfer(db, link.id);
    expect(await linkPensionContributionsWithBank(db)).toEqual([]);
    expect(await db.select().from(transferLinks)).toHaveLength(3);
    expect(await cash(bank.id)).toBe(before);
    close();
  });

  it("its pairing is not second-guessed for the days between or for what the narrations say; it is listed once the two sides stop carrying the same money", async () => {
    const { db, close, nps, bank, t } = await setup();
    const c = await t(nps.id, "DEPOSIT", "2022-06-20", "5000", "By Voluntary Contributions · Example Pension Services");
    await t(bank.id, "WITHDRAWAL", "2022-06-15", "5050", "UPI-EXAMPLE GATEWAY-0007-PROTEAN SAMPLE");
    await linkPensionContributionsWithBank(db);
    // made as an import makes them: both rows are a statement's own
    const batch = await repo.createImportBatch(db, { source: "generic", accountId: bank.id, filename: "x.csv", sha256: "x", storedPath: null, rowCount: 2, params: {} });
    for (const x of await repo.allTransactions(db)) await repo.updateTransaction(db, x.id, { importBatchId: batch.id });
    expect(await doubtfulTransferLinks(db)).toEqual([]);
    await repo.updateTransaction(db, c.id, { amount: D(4000) });
    expect((await doubtfulTransferLinks(db)).map((d) => d.reasons[0])).toEqual(["₹5,000 left and ₹4,000 arrived: while they stay linked, the ₹1,000 between them counts as neither spending nor income"]);
    close();
  });

  it("a contribution nothing names is the one mandate collection that fits it, once that mandate has paid two; a plain payment of the same amount is not", async () => {
    const { db, close, nps, bank, t, paired } = await setup();
    await t(nps.id, "DEPOSIT", "2023-01-10", "3000", "Tier-2 Contribution · Sample Bank Limited");
    await t(bank.id, "WITHDRAWAL", "2023-01-06", "3005", "ACH D- SAMPLEPAY PAYMENTS SERVI-D182SAMPLE01");
    await t(bank.id, "WITHDRAWAL", "2023-01-04", "3000", "ePPF Transaction PPF0001");
    // one month of it could as well be a premium or an instalment of about the amount
    await linkPensionContributionsWithBank(db);
    expect(await paired()).toEqual({});
    await t(nps.id, "DEPOSIT", "2023-02-08", "3000", "Tier-2 Contribution · Sample Bank Limited");
    await t(bank.id, "WITHDRAWAL", "2023-02-06", "3005", "ACH D- SAMPLEPAY PAYMENTS SERVI-D183SAMPLE02");
    await t(nps.id, "DEPOSIT", "2023-03-10", "3000", "Tier-2 Contribution · Sample Bank Limited");
    await t(bank.id, "WITHDRAWAL", "2023-03-07", "3000", "UPI-SOME PERSON-0002");
    await linkPensionContributionsWithBank(db);
    expect(await paired()).toEqual({
      "2023-01-10": "2023-01-06 3000.00+5.00 ACH D- SAMPLEPAY PAYMENTS SERVI-D182SAMPLE01",
      "2023-02-08": "2023-02-06 3000.00+5.00 ACH D- SAMPLEPAY PAYMENTS SERVI-D183SAMPLE02",
    });
    close();
  });

  it("the share the statement says the employer paid never left the subscriber's bank: nothing is paired with it", async () => {
    const { db, close, nps, bank, t, paired } = await setup();
    const c = await t(nps.id, "DEPOSIT", "2020-11-10", "5000", "By Contribution · Sample Employer Limited");
    await repo.updateTransaction(db, c.id, { raw: { employee: "0", employer: "5000" } });
    await t(bank.id, "WITHDRAWAL", "2020-11-06", "5000", "UPI-NPS TRUST-0001");
    expect(await linkPensionContributionsWithBank(db)).toEqual([]);
    expect(await paired()).toEqual({});
    close();
  });

  it("never a debit after the contribution, more than a week before it, smaller than it, or larger by more than charges can be", async () => {
    const { db, close, nps, bank, t, paired } = await setup();
    await t(nps.id, "DEPOSIT", "2020-09-17", "10000", "By Contribution · Example Pension Services");
    await t(bank.id, "WITHDRAWAL", "2020-09-18", "10000", "A-NPS CONTRIBUTION");
    await t(bank.id, "WITHDRAWAL", "2020-09-08", "10000", "B-NPS CONTRIBUTION");
    await t(bank.id, "WITHDRAWAL", "2020-09-16", "9999", "C-NPS CONTRIBUTION");
    await t(bank.id, "WITHDRAWAL", "2020-09-16", "10150", "D-NPS CONTRIBUTION");
    expect(await linkPensionContributionsWithBank(db)).toEqual([]);
    expect(await paired()).toEqual({});
    expect([contributionCharges(D(10000)).toFixed(), contributionCharges(D(500)).toFixed()]).toEqual(["100", "40"]);
    close();
  });

  it("a payment whose pairing is gone gets its figure back", async () => {
    const { db, close, nps, bank, t } = await setup();
    await t(nps.id, "DEPOSIT", "2020-12-15", "10000", "By Voluntary Contributions · Example Pension Services");
    const b = await t(bank.id, "WITHDRAWAL", "2020-12-10", "10050", "UPI-EXAMPLE GATEWAY-PROTEAN SAMPLE");
    await linkPensionContributionsWithBank(db);
    expect((await repo.getTransaction(db, b.id))!.fees.toFixed()).toBe("50");
    // the contribution's import is deleted: its row and the link go
    const [link] = await db.select().from(transferLinks);
    await unlinkTransfer(db, link!.id);
    for (const x of await repo.allTransactions(db)) if (x.accountId === nps.id) await repo.deleteTransaction(db, x.id);
    await linkPensionContributionsWithBank(db);
    const back = (await repo.getTransaction(db, b.id))!;
    expect([back.amount.toFixed(), back.fees.toFixed(), (back.raw as Record<string, unknown> | null)?.contributionCharge]).toEqual(["10050", "0", undefined]);
    close();
  });
});
