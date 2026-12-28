import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { transferLinks } from "@/core/db/schema";
import { buildPositionBook, cashKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { declinePair, unlinkTransfer } from "@/core/transfers";
import { balanceCashlessAccounts } from "./cashless";
import { linkFolioMoneyWithBank } from "./settlement";

async function setup() {
  const { db, close } = await testDb();
  const folios = await repo.createAccount(db, { name: "Folios", institution: "CAMS KFintech", type: "mf_folio_set", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const fund = (name: string) => repo.createInstrument(db, { kind: "mf", name, currency: "INR", assetClass: "equity", geography: "india" });
  const t = (accountId: string, type: "BUY" | "SELL" | "DEPOSIT" | "WITHDRAWAL" | "DIVIDEND", date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
  const cash = async (accountId: string) => buildPositionBook(await repo.allTransactions(db)).get(cashKey(accountId, "INR"))?.quantity.toFixed(2) ?? "0.00";
  /** bank row id → the folio trade its link leads to (through the companion) */
  const paired = async () => {
    const all = await repo.allTransactions(db);
    const byId = new Map(all.map((x) => [x.id, x]));
    const out: Record<string, string> = {};
    for (const l of await db.select().from(transferLinks)) {
      const [a, b] = [byId.get(l.outTxnId)!, byId.get(l.inTxnId)!];
      const [bankRow, companion] = a.accountId === bank.id ? [a, b] : [b, a];
      out[bankRow.narration ?? ""] = byId.get(String((companion.raw as Record<string, unknown>).cashless))!.narration ?? "";
    }
    return out;
  };
  return { db, close, folios, bank, fund, t, cash, paired };
}

describe("a fund folio's money is the bank's", () => {
  it("a folio keeps no cash: a purchase's cost arrives from outside, charges included, and a redemption's proceeds leave net of its tax", async () => {
    const { db, close, folios, fund, t, cash } = await setup();
    const f = await fund("Sample Mid Cap Fund - Regular Growth");
    await t(folios.id, "BUY", "2017-05-09", "9900", { instrumentId: f.id, quantity: D("396"), price: D("25"), fees: D(100) });
    await t(folios.id, "SELL", "2022-06-14", "12870", { instrumentId: f.id, quantity: D("396"), price: D("32.5"), taxes: D("0.13") });
    await balanceCashlessAccounts(db);
    const companions = (await repo.allTransactions(db)).filter((x) => (x.raw as Record<string, unknown> | null)?.cashless).map((x) => [x.type, x.tradeDate, x.amount.toFixed(2)]);
    expect(companions.sort()).toEqual([
      ["DEPOSIT", "2017-05-09", "10000.00"],
      ["WITHDRAWAL", "2022-06-14", "12869.87"],
    ]);
    expect(await cash(folios.id)).toBe("0.00");
    close();
  });

  it("a payout reinvested buys its units with the payout itself: nothing arrives from outside for it", async () => {
    const { db, close, folios, fund, t, cash } = await setup();
    const f = await fund("DEMO INDIA MONEY MARKET FUND - DAILY IDCW PLAN");
    await t(folios.id, "BUY", "2020-06-09", "20000", { instrumentId: f.id, quantity: D("10"), price: D("2000") });
    await t(folios.id, "DIVIDEND", "2020-06-09", "4", { instrumentId: f.id });
    await t(folios.id, "BUY", "2020-06-09", "4", { instrumentId: f.id, quantity: D("0.002"), price: D("2000") });
    await t(folios.id, "SELL", "2020-06-09", "20004", { instrumentId: f.id, quantity: D("10.002"), price: D("2000") });
    await balanceCashlessAccounts(db);
    const companions = (await repo.allTransactions(db)).filter((x) => (x.raw as Record<string, unknown> | null)?.cashless).map((x) => [x.type, x.amount.toFixed(2)]);
    expect(companions.sort()).toEqual([
      ["DEPOSIT", "20000.00"],
      ["WITHDRAWAL", "20004.00"],
    ]);
    expect(await cash(folios.id)).toBe("0.00");
    close();
  });

  it("pairs each purchase with the bank's debit that names its fund house, and the one left with the fund payment left (a fund house renamed since)", async () => {
    const { db, close, folios, bank, fund, t, paired } = await setup();
    const [mirae, invesco, dsp, tata] = [await fund("Mirae Asset Sample Fund - Growth"), await fund("Invesco India Sample Fund - Growth"), await fund("DSP Sample Fund - Growth"), await fund("Tata Sample Fund - Growth")];
    await t(folios.id, "BUY", "2018-02-14", "4950", { instrumentId: mirae.id, quantity: D(99), price: D(50), fees: D(50), narration: "mirae buy" });
    await t(folios.id, "BUY", "2018-02-14", "4950", { instrumentId: invesco.id, quantity: D(110), price: D(45), fees: D(50), narration: "invesco buy" });
    await t(folios.id, "BUY", "2018-02-20", "4950", { instrumentId: dsp.id, quantity: D(198), price: D(25), fees: D(50), narration: "dsp buy" });
    await t(folios.id, "BUY", "2018-02-20", "4950", { instrumentId: tata.id, quantity: D(220), price: D("22.5"), fees: D(50), narration: "tata buy" });
    await t(bank.id, "WITHDRAWAL", "2018-02-13", "5000", { narration: "O/MF-RELIGARE MF -RLSAMP -0001" });
    await t(bank.id, "WITHDRAWAL", "2018-02-13", "5000", { narration: "O/MF-MIRAE MF -MRSAMP -0002" });
    await t(bank.id, "WITHDRAWAL", "2018-02-20", "5000", { narration: "O/MF-QUANT MF -QTSAMP -0003" });
    await t(bank.id, "WITHDRAWAL", "2018-02-20", "5000", { narration: "O/MF-TATA MF -TTSAMP -0004" });
    await t(bank.id, "WITHDRAWAL", "2018-02-20", "5000", { narration: "O/MF-DSP MF -DSSAMP -0005" });
    await t(bank.id, "WITHDRAWAL", "2018-02-21", "5000", { narration: "O/MF-BARODA MF -BRSAMP -0006" });
    await t(bank.id, "WITHDRAWAL", "2018-02-14", "5000", { narration: "0007 -TPT-RENT FEBRUARY" });
    await balanceCashlessAccounts(db);
    const lines = await linkFolioMoneyWithBank(db);
    expect(lines).toHaveLength(4);
    expect(await paired()).toEqual({
      "O/MF-DSP MF -DSSAMP -0005": "dsp buy",
      "O/MF-MIRAE MF -MRSAMP -0002": "mirae buy",
      "O/MF-RELIGARE MF -RLSAMP -0001": "invesco buy",
      "O/MF-TATA MF -TTSAMP -0004": "tata buy",
    });
    // again: nothing more (the other fund payments are other folios', the rent is no fund's)
    expect(await linkFolioMoneyWithBank(db)).toEqual([]);
    // a pair unlinked by hand, as the Transfers page unlinks it, is not made again
    const link = (await db.select().from(transferLinks))[0]!;
    await declinePair(db, link.outTxnId, link.inTxnId);
    await unlinkTransfer(db, link.id);
    expect(await linkFolioMoneyWithBank(db)).toEqual([]);
    expect(await db.select().from(transferLinks)).toHaveLength(3);
    close();
  });

  it("pairs a redemption with the bank's credit of exactly its proceeds within a week; never a credit that says no fund, an inexact one, or a late one", async () => {
    const { db, close, folios, bank, fund, t, paired } = await setup();
    const [mirae, tata, other] = [await fund("Mirae Asset Sample Fund - Growth"), await fund("Tata Sample Fund - Growth"), await fund("Sample Small Cap Fund")];
    await t(folios.id, "BUY", "2019-01-15", "30000", { instrumentId: mirae.id, quantity: D(150), price: D(25) });
    await t(folios.id, "BUY", "2019-01-15", "30000", { instrumentId: tata.id, quantity: D(200), price: D(25) });
    await t(folios.id, "BUY", "2019-01-15", "30000", { instrumentId: other.id, quantity: D(100), price: D(25) });
    await t(folios.id, "SELL", "2021-03-09", "12000", { instrumentId: mirae.id, quantity: D(150), price: D(80), taxes: D("0.12"), narration: "mirae sale" });
    await t(folios.id, "SELL", "2021-03-16", "9100", { instrumentId: tata.id, quantity: D(200), price: D("45.5"), taxes: D("0.09"), narration: "tata sale" });
    await t(folios.id, "SELL", "2021-03-16", "5000", { instrumentId: other.id, quantity: D(100), price: D(50), narration: "other sale" });
    await t(bank.id, "DEPOSIT", "2021-03-12", "11999.88", { narration: "0001 MIRAE MF 0002 / LC-GP" });
    await t(bank.id, "DEPOSIT", "2021-03-18", "9099.91", { narration: "TATA MUTUAL FUND REDN 0003" });
    await t(bank.id, "DEPOSIT", "2021-03-18", "5000", { narration: "NEFT CR-SOME PERSON-THANKS" });
    await t(bank.id, "DEPOSIT", "2021-03-18", "5000.5", { narration: "SAMPLE MUTUAL FUND REDN" });
    await t(bank.id, "DEPOSIT", "2021-03-29", "5000", { narration: "SAMPLE MUTUAL FUND REDN" });
    await balanceCashlessAccounts(db);
    await linkFolioMoneyWithBank(db);
    expect(await paired()).toEqual({ "0001 MIRAE MF 0002 / LC-GP": "mirae sale", "TATA MUTUAL FUND REDN 0003": "tata sale" });
    close();
  });

  it("two purchases that could take the one fund payment left are not chosen between", async () => {
    const { db, close, folios, bank, fund, t, paired } = await setup();
    const [a, b] = [await fund("Alpha Growth Fund"), await fund("Beta Growth Fund")];
    await t(folios.id, "BUY", "2022-09-13", "8000", { instrumentId: a.id, quantity: D(400), price: D(20) });
    await t(folios.id, "BUY", "2022-09-13", "8000", { instrumentId: b.id, quantity: D(400), price: D(20) });
    await t(bank.id, "WITHDRAWAL", "2022-09-12", "8000", { narration: "FHDF0001/OLDNAME MUTUAL FUND" });
    await balanceCashlessAccounts(db);
    expect(await linkFolioMoneyWithBank(db)).toEqual([]);
    expect(await paired()).toEqual({});
    close();
  });
});
