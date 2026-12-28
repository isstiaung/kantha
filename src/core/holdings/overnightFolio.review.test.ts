// Review: a broker's overnight parking the registrar lists as a folio (linkOvernightFoliosWithBroker). Synthetic data only.
// Each test states the behaviour the rules promise; the ones that fail are the review's findings.

import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { transferLinks } from "@/core/db/schema";
import { perform } from "@/core/decisions";
import { buildPositionBook, cashKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { balanceCashlessAccounts } from "./cashless";
import { linkFolioMoneyWithBank, linkOvernightFoliosWithBroker, OVERNIGHT_FOLIO_NOTE, settleRedemptionsPaidToBank } from "./settlement";

async function setup() {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Trading", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
  const folios = await repo.createAccount(db, { name: "Folios", institution: "Registrar", type: "mf_folio_set", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const fund = await repo.createInstrument(db, { kind: "mf", name: "SAMPLE LIQUID FUND - DAILY IDCW", symbol: null, isin: "INF000S01011", currency: "INR", assetClass: "debt", geography: "india" });
  const money = (accountId: string, type: "DEPOSIT" | "WITHDRAWAL" | "INTEREST" | "FEE", date: string, amount: string, narration: string) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
  const trade = (type: "BUY" | "SELL", date: string, amount: string, units: string, folio = "1001/0", accountId = folios.id, instrumentId = fund.id) =>
    repo.createTransaction(db, { accountId, instrumentId, type, tradeDate: date, quantity: D(units), price: D(amount).div(units), amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", raw: { folio } });
  await money(broker.id, "DEPOSIT", "2020-08-26", "45000", "Funds added");
  const cash = async (accountId: string, asOf?: string) => buildPositionBook((await repo.allTransactions(db)).filter((t) => !asOf || t.tradeDate <= asOf)).get(cashKey(accountId, "INR"))?.quantity.toFixed(2) ?? "0.00";
  const rows = async (accountId: string) =>
    (await repo.allTransactions(db))
      .filter((t) => t.accountId === accountId && t.instrumentId === null)
      .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.type.localeCompare(b.type))
      .map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)}`);
  // what an import and every open run, in their order: companions, the overnight pairing, the bank pairing
  const pass = async () => {
    await balanceCashlessAccounts(db);
    await linkOvernightFoliosWithBroker(db);
    await linkFolioMoneyWithBank(db);
  };
  const ledgerLine = () => money(broker.id, "INTEREST", "2020-09-04", "5.27", "Overnight Liquid Fund Redemption- 4711: return on 37000.00");
  const parking = async () => [await trade("BUY", "2020-09-02", "37000", "36.976"), await trade("SELL", "2020-09-03", "37005.27", "36.976")] as const;
  return { db, close, broker, folios, bank, fund, money, trade, cash, rows, pass, ledgerLine, parking };
}

describe("review: a broker's overnight parking the registrar lists as a folio", () => {
  it("either statement first gives the same ledger when the bank shows a fund payment of the same amount (the folio rule pairs first only when the ledger comes last)", async () => {
    const run = async (order: "ledger first" | "ledger last") => {
      const s = await setup();
      const bankDebit = () => s.money(s.bank.id, "WITHDRAWAL", "2020-09-01", "37000", "ACH D- SAMPLE MUTUAL FUND 000123");
      if (order === "ledger first") {
        await s.ledgerLine();
        await s.pass();
        await s.parking();
        await s.pass();
        await bankDebit();
        await s.pass();
      } else {
        await bankDebit();
        await s.pass();
        await s.parking();
        await s.pass();
        await s.ledgerLine();
        await s.pass();
      }
      const out = { broker: await s.rows(s.broker.id), income: (await repo.allTransactions(s.db)).filter((t) => t.accountId === s.broker.id && t.type === "INTEREST").length };
      s.close();
      return out;
    };
    const first = await run("ledger first");
    const last = await run("ledger last");
    // ledger first: paired, the return counted once. Ledger last: the bank's row holds the folio's purchase, the return stays counted twice
    expect(first.income).toBe(0);
    expect(last).toEqual(first);
  });

  it("another fund's redemption paid straight to the bank is settled whether the bank's statement comes before or after the pairing", async () => {
    const run = async (bank: "first" | "last") => {
      const s = await setup();
      const coin = await repo.createInstrument(s.db, { kind: "mf", name: "OTHER EQUITY FUND - DIRECT GROWTH", symbol: null, isin: "INF000S02022", currency: "INR", assetClass: "equity", geography: "india" });
      // a fund sold through the broker's platform two days before the ledger's line, its proceeds within a rupee of the parked
      // amount, paid by the fund house straight to the bank as a bare NEFT credit
      await s.trade("BUY", "2020-02-27", "40000", "400", "", s.broker.id, coin.id);
      await s.trade("SELL", "2020-09-02", "37000.50", "400", "", s.broker.id, coin.id);
      const credit = () => s.money(s.bank.id, "DEPOSIT", "2020-09-04", "37000.50", "NEFT CR-000123456789");
      let linked = 0;
      if (bank === "first") {
        await credit();
        linked += (await settleRedemptionsPaidToBank(s.db)).linked;
      }
      await s.ledgerLine();
      await s.parking();
      await s.pass();
      if (bank === "last") await credit();
      // every open settles redemptions before it pairs the parking (maintenance: settle-redemptions, then cashless-accounts)
      linked += (await settleRedemptionsPaidToBank(s.db)).linked;
      const out = { linked, cash: await s.cash(s.broker.id) };
      s.close();
      return out;
    };
    // 45000 put in, 40000 spent, the 37000.50 of proceeds paid to the bank, 5.27 net from the parking
    expect(await run("first")).toEqual({ linked: 1, cash: "5005.27" });
    expect(await run("last")).toEqual({ linked: 1, cash: "5005.27" });
  });

  it("a pairing the user unlinked on Transfers is not made again on the next open", async () => {
    const s = await setup();
    const line = await s.ledgerLine();
    await s.parking();
    await s.pass();
    const link = (await s.db.select().from(transferLinks)).find((l) => l.inTxnId === line.id)!;
    expect(link.note).toBe(OVERNIGHT_FOLIO_NOTE);
    await perform(s.db, "transfer.unlink", { linkId: link.id });
    // the next open
    await s.pass();
    const after = await s.db.select().from(transferLinks);
    expect(after.filter((l) => l.inTxnId === line.id)).toEqual([]);
    s.close();
  });

  it("the ledger's line deleted on Transactions takes the row written for it along: the broker's cash is right before the next open", async () => {
    const s = await setup();
    const line = await s.ledgerLine();
    await s.parking();
    await s.pass();
    expect(await s.cash(s.broker.id)).toBe("45005.27");
    await perform(s.db, "txn.delete", { id: line.id });
    // the line is gone (the return with it); the 37000 never left the broker
    expect(await s.rows(s.broker.id)).toEqual(["2020-08-26 DEPOSIT 45000.00"]);
    expect(await s.cash(s.broker.id)).toBe("45000.00");
    s.close();
  });

  it("two nights' parkings of the same amount and return, each in a folio of its own, are both paired (either assignment moves the same money)", async () => {
    const s = await setup();
    await s.money(s.broker.id, "INTEREST", "2020-11-10", "3.94", "Overnight Liquid Fund Redemption - 4712: return on 23000.00");
    await s.money(s.broker.id, "INTEREST", "2020-11-11", "3.94", "Overnight Liquid Fund Redemption - 4713: return on 23000.00");
    await s.trade("BUY", "2020-11-08", "23000", "22.985", "1002/0");
    await s.trade("SELL", "2020-11-09", "23003.94", "22.985", "1002/0");
    await s.trade("BUY", "2020-11-09", "23000", "22.985", "1003/0");
    await s.trade("SELL", "2020-11-10", "23003.94", "22.985", "1003/0");
    await balanceCashlessAccounts(s.db);
    expect((await linkOvernightFoliosWithBroker(s.db)).lines).toHaveLength(2);
    s.close();
  });
});
