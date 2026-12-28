import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { transferLinks } from "@/core/db/schema";
import { buildPositionBook, cashKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { deleteImport } from "@/core/importers/commit";
import { confirmTransfer, declinePair, doubtfulTransferLinks, unlinkTransfer } from "@/core/transfers";
import { balanceCashlessAccounts } from "./cashless";
import { linkOvernightFoliosWithBroker } from "./settlement";

// A broker parks idle money in a liquid fund overnight. Its ledger shows the money going in and coming back (the reader keeps
// the return); the registrar's statement shows a folio in the investor's name under the broker's code, bought and redeemed.
async function setup() {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Trading", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
  const folios = await repo.createAccount(db, { name: "Folios", institution: "Registrar", type: "mf_folio_set", currency: "INR", country: "IN" });
  const fund = await repo.createInstrument(db, { kind: "mf", name: "SAMPLE LIQUID FUND - DAILY IDCW", symbol: null, isin: "INF000S01011", currency: "INR", assetClass: "debt", geography: "india" });
  const money = (accountId: string, type: "DEPOSIT" | "INTEREST" | "FEE", date: string, amount: string, narration: string) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
  const trade = (type: "BUY" | "SELL", date: string, amount: string, units: string, folio = "1001/0", accountId = folios.id) =>
    repo.createTransaction(db, { accountId, instrumentId: fund.id, type, tradeDate: date, quantity: D(units), price: D(amount).div(units), amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", raw: { folio } });
  await money(broker.id, "DEPOSIT", "2018-08-01", "45000", "Funds added");
  const cash = async (accountId: string, asOf?: string) => buildPositionBook((await repo.allTransactions(db)).filter((t) => !asOf || t.tradeDate <= asOf)).get(cashKey(accountId, "INR"))?.quantity.toFixed(2) ?? "0.00";
  const rows = async (accountId: string) =>
    (await repo.allTransactions(db))
      .filter((t) => t.accountId === accountId && t.instrumentId === null)
      .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.type.localeCompare(b.type))
      .map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)}`);
  return { db, close, broker, folios, fund, money, trade, cash, rows };
}

describe("a broker's overnight parking that the registrar lists as a folio", () => {
  it("is one thing: the broker's side becomes the money going to the folio and coming back, each linked with the folio's own row; the return is the folio's alone", async () => {
    const { db, close, broker, folios, money, trade, cash, rows } = await setup();
    await money(broker.id, "INTEREST", "2018-08-10", "5.27", "Overnight Liquid Fund Redemption- 4711: return on 37000.00");
    await trade("BUY", "2018-08-09", "37000", "36.976");
    await trade("SELL", "2018-08-09", "37005.27", "36.976");
    await balanceCashlessAccounts(db);
    const before = [await cash(broker.id, "2018-08-09"), await cash(broker.id), await cash(folios.id)];
    const r = await linkOvernightFoliosWithBroker(db);
    expect(r.lines).toEqual(["Overnight fund: the ₹37,000 the broker parked is the folio's purchase of 9 Aug 2018, and the ₹37,005.27 back on 10 Aug 2018 its redemption; the return is counted once, in the folio."]);
    expect(r.accounts).toEqual([broker.id]);
    expect(await rows(broker.id)).toEqual(["2018-08-01 DEPOSIT 45000.00", "2018-08-10 DEPOSIT 37005.27", "2018-08-10 WITHDRAWAL 37000.00"]);
    // the broker's cash is what it was on every day, and the folio still keeps none
    expect([await cash(broker.id, "2018-08-09"), await cash(broker.id), await cash(folios.id)]).toEqual(before);
    expect(before).toEqual(["45000.00", "45005.27", "0.00"]);
    const all = new Map((await repo.allTransactions(db)).map((t) => [t.id, t]));
    const linked = (await db.select().from(transferLinks)).map((l) => `${all.get(l.outTxnId)!.accountId === broker.id ? "broker" : "folio"} ${all.get(l.outTxnId)!.amount.toFixed(2)} -> ${all.get(l.inTxnId)!.amount.toFixed(2)}`).sort();
    expect(linked).toEqual(["broker 37000.00 -> 37000.00", "folio 37005.27 -> 37005.27"]);
    expect(await doubtfulTransferLinks(db)).toEqual([]);
    // again changes nothing
    expect(await linkOvernightFoliosWithBroker(db)).toEqual({ lines: [], accounts: [] });
    expect((await repo.allTransactions(db)).length).toBe(all.size);
    close();
  });

  it("less came back than went in: the broker's fee line reads the same way", async () => {
    const { db, close, broker, money, trade, cash, rows } = await setup();
    await money(broker.id, "FEE", "2018-10-16", "2", "Overnight Liquid Fund Redemption - 4712: return on 10000.00");
    await trade("BUY", "2018-10-15", "10000", "10");
    await trade("SELL", "2018-10-15", "9998", "10");
    await balanceCashlessAccounts(db);
    expect((await linkOvernightFoliosWithBroker(db)).lines).toHaveLength(1);
    expect(await rows(broker.id)).toEqual(["2018-08-01 DEPOSIT 45000.00", "2018-10-16 DEPOSIT 9998.00", "2018-10-16 WITHDRAWAL 10000.00"]);
    expect(await cash(broker.id)).toBe("44998.00");
    close();
  });

  it("only where the amounts are the ledger's to the paisa and the redemption is at most three days before the ledger shows it; of two folios that fit, the money is the same and the first takes it", async () => {
    const { db, close, broker, money, trade, rows } = await setup();
    await money(broker.id, "INTEREST", "2018-08-10", "5.27", "Overnight Liquid Fund Redemption- 4711: return on 37000.00");
    await money(broker.id, "INTEREST", "2018-10-16", "3.94", "Overnight Liquid Fund Redemption - 4712: return on 23000.00");
    await money(broker.id, "INTEREST", "2018-11-20", "2.31", "Overnight Liquid Fund Redemption - 4713: return on 17000.00");
    await money(broker.id, "INTEREST", "2018-11-26", "9", "Interest on delayed payout");
    // a paisa off
    await trade("BUY", "2018-08-09", "37000", "36.976");
    await trade("SELL", "2018-08-09", "37005.28", "36.976");
    // too long before the ledger's line
    await trade("BUY", "2018-10-10", "23000", "22.985");
    await trade("SELL", "2018-10-11", "23003.94", "22.985");
    // two folios that fit
    await trade("BUY", "2018-11-19", "17000", "11.204", "1002/0");
    await trade("SELL", "2018-11-19", "17002.31", "11.204", "1002/0");
    await trade("BUY", "2018-11-19", "17000", "11.204", "1003/0");
    await trade("SELL", "2018-11-19", "17002.31", "11.204", "1003/0");
    await balanceCashlessAccounts(db);
    expect((await linkOvernightFoliosWithBroker(db)).lines).toEqual(["Overnight fund: the ₹17,000 the broker parked is the folio's purchase of 19 Nov 2018, and the ₹17,002.31 back on 20 Nov 2018 its redemption; the return is counted once, in the folio."]);
    expect(await rows(broker.id)).toEqual(["2018-08-01 DEPOSIT 45000.00", "2018-08-10 INTEREST 5.27", "2018-10-16 INTEREST 3.94", "2018-11-20 DEPOSIT 17002.31", "2018-11-20 WITHDRAWAL 17000.00", "2018-11-26 INTEREST 9.00"]);
    // the other folio's money stays from outside: one ledger line, one folio
    const all = await repo.allTransactions(db);
    const free = all.filter((t) => typeof (t.raw as Record<string, unknown> | null)?.cashless === "string" && t.flowClass !== "internal" && t.tradeDate === "2018-11-19");
    expect(free.map((t) => (all.find((x) => x.id === (t.raw as Record<string, unknown>).cashless)!.raw as Record<string, unknown>).folio)).toEqual(["1003/0", "1003/0"]);
    expect(await linkOvernightFoliosWithBroker(db)).toEqual({ lines: [], accounts: [] });
    close();
  });

  it("is undone when the folio's side is gone: the ledger's line is the return again; and the row written for it goes with the line it stands on", async () => {
    const { db, close, broker, folios, money, trade, rows } = await setup();
    const line = await money(broker.id, "INTEREST", "2018-08-10", "5.27", "Overnight Liquid Fund Redemption- 4711: return on 37000.00");
    await trade("BUY", "2018-08-09", "37000", "36.976");
    await trade("SELL", "2018-08-09", "37005.27", "36.976");
    await balanceCashlessAccounts(db);
    await linkOvernightFoliosWithBroker(db);
    // the registrar's statement is deleted
    const gone = (await repo.allTransactions(db)).filter((t) => t.accountId === folios.id).map((t) => t.id);
    await repo.deleteTransferLinksForTransactions(db, gone);
    for (const id of gone) await repo.deleteTransaction(db, id);
    expect((await linkOvernightFoliosWithBroker(db)).accounts).toEqual([broker.id]);
    expect(await rows(broker.id)).toEqual(["2018-08-01 DEPOSIT 45000.00", "2018-08-10 INTEREST 5.27"]);
    expect(((await repo.getTransaction(db, line.id))!.raw as Record<string, unknown> | null)?.overnightFolio).toBeUndefined();
    // back in, it is paired again; then the broker's statement is deleted
    await trade("BUY", "2018-08-09", "37000", "36.976");
    await trade("SELL", "2018-08-09", "37005.27", "36.976");
    await balanceCashlessAccounts(db);
    expect((await linkOvernightFoliosWithBroker(db)).lines).toHaveLength(1);
    await repo.deleteTransferLinksForTransactions(db, [line.id]);
    await repo.deleteTransaction(db, line.id);
    await linkOvernightFoliosWithBroker(db);
    expect(await rows(broker.id)).toEqual(["2018-08-01 DEPOSIT 45000.00"]);
    expect(await db.select().from(transferLinks)).toEqual([]);
    close();
  });

  it("deleting either statement as the app deletes it leaves no link, no written row and no half of a pairing; importing it again pairs it again", async () => {
    const { db, close, broker, folios, money, trade, cash, rows } = await setup();
    const inBatch = async (accountId: string, source: string, ids: string[]) => {
      const batch = await repo.createImportBatch(db, { source, accountId, filename: `${source}.x`, sha256: `${source}-${ids[0]}`, storedPath: null, rowCount: ids.length, params: {} });
      for (const id of ids) await repo.updateTransaction(db, id, { importBatchId: batch.id });
      return batch;
    };
    const ledgerLine = () => money(broker.id, "INTEREST", "2018-08-10", "5.27", "Overnight Liquid Fund Redemption- 4711: return on 37000.00");
    const folioTrades = async () => [(await trade("BUY", "2018-08-09", "37000", "36.976")).id, (await trade("SELL", "2018-08-09", "37005.27", "36.976")).id];
    const ledger = await inBatch(broker.id, "zerodha_ledger", [(await ledgerLine()).id]);
    const statement = await inBatch(folios.id, "cams_kfintech_cas", await folioTrades());
    await balanceCashlessAccounts(db);
    expect((await linkOvernightFoliosWithBroker(db)).lines).toHaveLength(1);

    // the registrar's statement goes
    await deleteImport(db, statement.id);
    await linkOvernightFoliosWithBroker(db);
    expect(await rows(broker.id)).toEqual(["2018-08-01 DEPOSIT 45000.00", "2018-08-10 INTEREST 5.27"]);
    expect(await rows(folios.id)).toEqual([]);
    expect(await db.select().from(transferLinks)).toEqual([]);
    expect((await repo.allTransactions(db)).filter((t) => t.flowClass === "internal")).toEqual([]);

    // back in, then the broker's ledger goes: the row written for its line goes with it, and the folio's money is from outside again
    await inBatch(folios.id, "cams_kfintech_cas", await folioTrades());
    await balanceCashlessAccounts(db);
    expect((await linkOvernightFoliosWithBroker(db)).lines).toHaveLength(1);
    await deleteImport(db, ledger.id);
    await linkOvernightFoliosWithBroker(db);
    expect(await rows(broker.id)).toEqual(["2018-08-01 DEPOSIT 45000.00"]);
    expect(await rows(folios.id)).toEqual(["2018-08-09 DEPOSIT 37000.00", "2018-08-09 WITHDRAWAL 37005.27"]);
    expect(await db.select().from(transferLinks)).toEqual([]);
    expect((await repo.allTransactions(db)).filter((t) => t.flowClass === "internal")).toEqual([]);

    // and the ledger back in
    await inBatch(broker.id, "zerodha_ledger", [(await ledgerLine()).id]);
    expect((await linkOvernightFoliosWithBroker(db)).lines).toHaveLength(1);
    expect([await cash(broker.id, "2018-08-09"), await cash(broker.id), await cash(folios.id)]).toEqual(["45000.00", "45005.27", "0.00"]);
    close();
  });

  it("a folio's money a bank row already took is left alone: nothing is paired, nothing breaks", async () => {
    const { db, close, broker, money, trade, rows } = await setup();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    await money(broker.id, "INTEREST", "2018-08-10", "5.27", "Overnight Liquid Fund Redemption- 4711: return on 37000.00");
    const buy = await trade("BUY", "2018-08-09", "37000", "36.976");
    await trade("SELL", "2018-08-09", "37005.27", "36.976");
    await balanceCashlessAccounts(db);
    const debit = await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2018-08-08", quantity: null, price: null, amount: D(37000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "SAMPLE MUTUAL FUND" });
    const moneyIn = (await repo.allTransactions(db)).find((t) => (t.raw as Record<string, unknown> | null)?.cashless === buy.id)!;
    await confirmTransfer(db, { fromTxnId: debit.id, toTxnId: moneyIn.id, madeBy: "app", note: "by hand" });
    expect(await linkOvernightFoliosWithBroker(db)).toEqual({ lines: [], accounts: [] });
    expect(await rows(broker.id)).toEqual(["2018-08-01 DEPOSIT 45000.00", "2018-08-10 INTEREST 5.27"]);
    close();
  });

  it("a folio that held the units overnight: the money leaves the broker on the purchase's day, so that night it is counted once", async () => {
    const { db, close, broker, folios, money, trade, cash } = await setup();
    await money(broker.id, "INTEREST", "2018-08-10", "5.27", "Overnight Liquid Fund Redemption- 4711: return on 37000.00");
    await trade("BUY", "2018-08-08", "37000", "36.976");
    await trade("SELL", "2018-08-09", "37005.27", "36.976");
    await balanceCashlessAccounts(db);
    await linkOvernightFoliosWithBroker(db);
    const held = async (asOf: string) => buildPositionBook((await repo.allTransactions(db)).filter((t) => t.tradeDate <= asOf)).positions().filter((p) => p.accountId === folios.id && p.instrumentId !== null).reduce((sum, p) => sum.plus(p.quantity), ZERO).toFixed(3);
    expect([await cash(broker.id, "2018-08-07"), await cash(broker.id, "2018-08-08"), await held("2018-08-08"), await cash(broker.id, "2018-08-10"), await held("2018-08-10")]).toEqual(["45000.00", "8000.00", "36.976", "45005.27", "0.000"]);
    close();
  });

  it("unlinked by hand, either leg, it is undone and not made again", async () => {
    for (const leg of ["in", "out"] as const) {
      const { db, close, broker, money, trade, rows } = await setup();
      await money(broker.id, "INTEREST", "2018-08-10", "5.27", "Overnight Liquid Fund Redemption- 4711: return on 37000.00");
      await trade("BUY", "2018-08-09", "37000", "36.976");
      await trade("SELL", "2018-08-09", "37005.27", "36.976");
      await balanceCashlessAccounts(db);
      await linkOvernightFoliosWithBroker(db);
      const all = new Map((await repo.allTransactions(db)).map((t) => [t.id, t]));
      // as the Transfers page unlinks: the pair is declined, then the link goes
      const link = (await db.select().from(transferLinks)).find((l) => (all.get(l.outTxnId)!.accountId === broker.id) === (leg === "in"))!;
      await declinePair(db, link.outTxnId, link.inTxnId);
      await unlinkTransfer(db, link.id);
      await linkOvernightFoliosWithBroker(db);
      expect(await rows(broker.id)).toEqual(["2018-08-01 DEPOSIT 45000.00", "2018-08-10 INTEREST 5.27"]);
      expect(await db.select().from(transferLinks)).toEqual([]);
      expect(await linkOvernightFoliosWithBroker(db)).toEqual({ lines: [], accounts: [] });
      close();
    }
  });
});
