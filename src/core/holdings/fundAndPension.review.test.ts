// Review: a folio's money is the bank's, redemption lines, pension contributions: states the rules get wrong.
// Synthetic rows only. Each test states what should hold.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { transferLinks } from "@/core/db/schema";
import { buildPositionBook, cashKey } from "@/core/engine/positions";
import { commitImport, deleteImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import { attributeReportedIncome } from "@/core/income";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { declinePair, unlinkTransfer } from "@/core/transfers";
import { balanceCashlessAccounts } from "./cashless";
import { bookBondRedemptions } from "./redemptions";
import { linkFolioMoneyWithBank, linkPensionContributionsWithBank } from "./settlement";

type Kind = "BUY" | "SELL" | "DEPOSIT" | "WITHDRAWAL" | "DIVIDEND" | "INTEREST" | "TAX";

async function setup() {
  const { db, close } = await testDb();
  const folios = await repo.createAccount(db, { name: "Folios", institution: "CAMS KFintech", type: "mf_folio_set", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const fund = (name: string) => repo.createInstrument(db, { kind: "mf", name, currency: "INR", assetClass: "equity", geography: "india" });
  const t = (accountId: string, type: Kind, date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
  const cash = async (accountId: string) => buildPositionBook(await repo.allTransactions(db)).get(cashKey(accountId, "INR"))?.quantity.toFixed(2) ?? "0.00";
  /** bank narration → the narration of the row (or, for a folio's money row, of its trade) the bank row is linked with */
  const paired = async () => {
    const byId = new Map((await repo.allTransactions(db)).map((x) => [x.id, x]));
    const out: Record<string, string> = {};
    for (const l of await db.select().from(transferLinks)) {
      const [a, b] = [byId.get(l.outTxnId)!, byId.get(l.inTxnId)!];
      const [bankRow, other] = a.accountId === bank.id ? [a, b] : [b, a];
      const of = (other.raw as Record<string, unknown> | null)?.cashless;
      out[bankRow.narration ?? ""] = (typeof of === "string" ? byId.get(of)!.narration : other.narration) ?? "";
    }
    return out;
  };
  return { db, close, folios, bank, fund, t, cash, paired };
}

describe("review: a folio holds no money", () => {
  it("tax deducted from a payout paid to the bank leaves the folio's cash at zero", async () => {
    const { db, close, folios, fund, t, cash } = await setup();
    const f = await fund("Demo India Equity Fund - IDCW Plan");
    await t(folios.id, "BUY", "2017-01-17", "120000", { instrumentId: f.id, quantity: D("6919.30"), price: D("17.3428") });
    // as the reader leaves it: the payout itself went to the reported lines, "*** TDS on Above ***" stays a TAX row
    await t(folios.id, "TAX", "2023-07-06", "1003", { instrumentId: f.id, narration: "*** TDS on Above ***" });
    await balanceCashlessAccounts(db);
    expect(await cash(folios.id)).toBe("0.00");
    close();
  });

  it("a reinvested payout with stamp duty on its purchase: nothing arrives from outside, nothing stays as cash", async () => {
    const { db, close, folios, fund, t, cash } = await setup();
    const f = await fund("Demo India Equity Fund - IDCW Plan");
    await t(folios.id, "BUY", "2017-01-17", "120000", { instrumentId: f.id, quantity: D("6919.30"), price: D("17.3428") });
    // as the reader writes it since this review: the payout at what it paid for (the purchase and its stamp duty), the purchase
    // at the figure printed with the duty as its taxes (camsKfintech.review.test.ts holds the reader to it)
    await t(folios.id, "DIVIDEND", "2023-07-06", "10032.99", { instrumentId: f.id, groupId: "idcw:1" });
    await t(folios.id, "BUY", "2023-07-06", "10032.49", { instrumentId: f.id, quantity: D("200.65"), price: D(50), taxes: D("0.50"), groupId: "idcw:1" });
    await balanceCashlessAccounts(db);
    const fromOutside = (await repo.allTransactions(db)).filter((x) => (x.raw as Record<string, unknown> | null)?.cashless && x.tradeDate === "2023-07-06").map((x) => [x.type, x.amount.toFixed(2)]);
    expect(fromOutside).toEqual([]);
    expect(Number(await cash(folios.id))).toBeLessThan(1);
    close();
  });

  it("a switch between two schemes needs no bank money: the debit of the same amount is the purchase's, not the switch's", async () => {
    const { db, close, folios, bank, fund, t, paired } = await setup();
    const [liquid, equity, flexi] = [await fund("Sample Liquid Fund - Growth"), await fund("Sample Mid Cap Fund - Growth"), await fund("Sample Flexi Cap Fund - Growth")];
    await t(folios.id, "BUY", "2024-01-02", "100000", { instrumentId: liquid.id, quantity: D(1000), price: D(100) });
    // a systematic transfer of 4,000 from the liquid scheme on the 3rd, and a monthly purchase of 4,000 allotted on the 5th
    await t(folios.id, "SELL", "2024-06-03", "4000", { instrumentId: liquid.id, quantity: D(40), price: D(100), groupId: "switch:2024-06-03:1", narration: "switch out" });
    await t(folios.id, "BUY", "2024-06-03", "3999.80", { instrumentId: equity.id, quantity: D("39.998"), price: D(100), taxes: D("0.20"), groupId: "switch:2024-06-03:1", narration: "switch in" });
    await t(folios.id, "BUY", "2024-06-05", "3999.80", { instrumentId: flexi.id, quantity: D("39.998"), price: D(100), taxes: D("0.20"), narration: "monthly purchase" });
    await t(bank.id, "WITHDRAWAL", "2024-06-04", "4000", { narration: "ACH D- SAMPLE MF-0001" });
    await balanceCashlessAccounts(db);
    await linkFolioMoneyWithBank(db);
    expect(await paired()).toEqual({ "ACH D- SAMPLE MF-0001": "monthly purchase" });
    close();
  });

  it("a pair unlinked by hand is not made again after the registrar's statement is deleted and imported again", async () => {
    const { db, close, folios, bank, fund, t } = await setup();
    const f = await fund("Sample Mid Cap Fund - Growth");
    const row: HashedRow = { row: { tradeDate: "2016-10-13", type: "BUY", amount: D(9900), quantity: D(396), price: D("25"), fees: D(100), taxes: ZERO, currency: "INR", narration: "Purchase (folio 1/0, INF123A01859)", instrumentRef: { name: "Sample Mid Cap Fund - Growth" }, rowIndex: 0, raw: {} }, hash: "cas-row-0" };
    const importIt = async (sha: string) => {
      const r = await commitImport(db, { source: "cams_cas", accountId: folios.id, currency: "INR", filename: "cas.pdf", sha256: sha, storedPath: null, params: {}, checkpoint: null, fresh: [row], instrumentIdFor: () => f.id });
      await balanceCashlessAccounts(db);
      return r.batchId;
    };
    await t(bank.id, "WITHDRAWAL", "2016-10-12", "10000", { narration: "O/MF-SAMPLE MF -0001", sourceRowHash: "bank-row-0" } as Partial<repo.TransactionInput>);
    const first = await importIt("c1");
    expect(await linkFolioMoneyWithBank(db)).toHaveLength(1);
    const link = (await db.select().from(transferLinks))[0]!;
    await declinePair(db, link.outTxnId, link.inTxnId);
    await unlinkTransfer(db, link.id);
    expect(await linkFolioMoneyWithBank(db)).toEqual([]);
    await deleteImport(db, first);
    await balanceCashlessAccounts(db);
    await importIt("c1");
    // the user's "not a transfer" outlives a statement deleted and imported again
    expect(await linkFolioMoneyWithBank(db)).toEqual([]);
    close();
  });

  it("a fund payment that names another fund house the investor holds is not the one left for this purchase", async () => {
    const { db, close, folios, bank, fund, t, paired } = await setup();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
    const [alpha, beta] = [await fund("Alpha Mid Cap Fund - Growth"), await fund("Beta Small Cap Fund - Growth")];
    // Beta is held elsewhere (in demat, or a relative's folio paid from this bank): its payment is in the bank, its purchase not in the folios
    await t(broker.id, "BUY", "2016-10-13", "10000", { instrumentId: beta.id, quantity: D(100), price: D(100) });
    await t(folios.id, "BUY", "2016-10-13", "9900", { instrumentId: alpha.id, quantity: D(396), price: D("25"), fees: D(100), narration: "alpha buy" });
    await t(bank.id, "WITHDRAWAL", "2016-10-12", "10000", { narration: "O/MF-BETA MF -0001" });
    await balanceCashlessAccounts(db);
    await linkFolioMoneyWithBank(db);
    expect(await paired()).toEqual({});
    close();
  });
});

describe("review: a fund's payout and another fund house's credit", () => {
  it("a credit that says another fund house paid it is not this fund's payout", async () => {
    const { db, close, folios, bank, fund } = await setup();
    const alpha = await repo.createInstrument(db, { kind: "mf", name: "Alpha Equity Savings Fund - IDCW Plan", isin: "INF111A01011", currency: "INR", assetClass: "equity", geography: "india" });
    // a Betacorp fund is held too (in demat: the registrar's statement leaves it out, so nothing reports its payouts)
    await fund("Betacorp Balanced Advantage Fund - IDCW Plan");
    const credit: HashedRow = { row: { tradeDate: "2018-09-19", type: "DEPOSIT", amount: D(288), fees: ZERO, taxes: ZERO, currency: "INR", narration: "0001 DIV-BETACORP MF 0002", rowIndex: 0, raw: {} }, hash: "bank-0" };
    await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b1", storedPath: null, params: {}, checkpoint: null, fresh: [credit] });
    await commitImport(db, { source: "cams_cas", accountId: folios.id, currency: "INR", filename: "cas.pdf", sha256: "c1", storedPath: null, params: {}, checkpoint: null, fresh: [], reportedIncome: [{ kind: "DIVIDEND", date: "2018-09-14", instrumentId: alpha.id, isin: "INF111A01011", amount: D("287.60"), currency: "INR" }] });
    expect((await attributeReportedIncome(db)).map((m) => [m.txn.narration, m.gross.toFixed(2)])).toEqual([]);
    close();
  });
});

describe("review: a redemption's reported lines", () => {
  it("the coupon booked with a redemption keeps its bond when the report that listed it is deleted (or replaced by the year's full report)", async () => {
    const { db, close, bank } = await setup();
    const DEMAT = "1208160012345678";
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN", identifiers: { demat: DEMAT } });
    const platform = await repo.createAccount(db, { name: "Bonds", institution: "Sample Bonds", type: "bond_platform", currency: "INR", country: "IN", identifiers: { demat: DEMAT } });
    const ncd = await repo.createInstrument(db, { kind: "bond", name: "1200SFL24", symbol: "1200SFL24", isin: "INE000T07011", currency: "INR", assetClass: "debt", geography: "india" });
    const PAYER = (n: number) => `NEFT CR-ICIC0000${n}-SAMPLE FINSERV LIMITED-OWNER NAME-ICICN0000${n}`;
    const row = (accountId: string, type: Kind, date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
    await row(platform.id, "BUY", "2023-03-15", "69386.80", { instrumentId: ncd.id, quantity: D(7), price: D("9912.40") });
    await row(platform.id, "DEPOSIT", "2023-03-15", "69386.80");
    await row(bank.id, "INTEREST", "2023-05-01", "690.41", { instrumentId: ncd.id, narration: PAYER(1) });
    await row(bank.id, "INTEREST", "2024-06-28", "713.44", { instrumentId: ncd.id, narration: PAYER(2) });
    await row(bank.id, "DEPOSIT", "2024-07-31", "70642", { narration: PAYER(3) });
    const report = await commitImport(db, {
      source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp.xlsx", sha256: "tp1", storedPath: null, params: {}, checkpoint: null, fresh: [],
      reportedIncome: [{ kind: "INTEREST", date: "2024-07-16", instrumentId: ncd.id, symbol: "1200SFL24", isin: "INE000T07011", quantity: D(7), perUnit: D("101.92"), amount: D("713.44"), currency: "INR" }],
    });
    expect((await bookBondRedemptions(db)).booked).toBe(1);
    const coupon = async () => (await repo.allTransactions(db)).find((x) => x.accountId === platform.id && x.type === "INTEREST")!;
    expect((await coupon()).instrumentId).toBe(ncd.id);
    expect((await repo.allReportedIncome(db))[0]!.matchedTxnId).toBe((await coupon()).id);
    await deleteImport(db, report.batchId);
    // the row is the redemption's own (raw.redeems), not a bank credit the report re-typed: it stays the bond's interest
    expect((await coupon()).instrumentId).toBe(ncd.id);
    close();
  });
});

describe("review: a pension contribution and the bank's debit", () => {
  it("a contribution the statement says the employer paid is not paired with a mandate collection of about its amount", async () => {
    const { db, close, bank, t, paired } = await setup();
    const nps = await repo.createAccount(db, { name: "NPS", institution: "Protean", type: "nps", currency: "INR", country: "IN" });
    // as the reader writes it: the employee's and the employer's shares in raw; this one is all the employer's
    await t(nps.id, "DEPOSIT", "2022-06-10", "5000", { narration: "By Contribution · Sample Employer Limited", raw: { source: "nps_cra", particulars: "By Contribution", uploadedBy: "Sample Employer Limited", employee: "0", employer: "5000" } });
    await t(bank.id, "WITHDRAWAL", "2022-06-08", "5020", { narration: "ACH D- SAMPLE LIFE INSURANCE-0001" });
    await linkPensionContributionsWithBank(db);
    expect(await paired()).toEqual({});
    const premium = (await repo.allTransactions(db)).find((x) => x.accountId === bank.id)!;
    expect([premium.amount.toFixed(2), premium.fees.toFixed(2)]).toEqual(["5020.00", "0.00"]);
    close();
  });
});

describe("review: the pairing does not depend on the order the statements come in", () => {
  it("a purchase takes the debit that names its fund house, though another bank's fund payment was imported first", async () => {
    const { db, close, folios, bank, fund, t, paired } = await setup();
    const other = await repo.createAccount(db, { name: "Second", institution: "Other Bank", type: "bank", currency: "INR", country: "IN" });
    const alpha = await fund("Alpha Mid Cap Fund - Growth");
    await t(folios.id, "BUY", "2016-10-13", "9900", { instrumentId: alpha.id, quantity: D(396), price: D("25"), fees: D(100), narration: "alpha buy" });
    await balanceCashlessAccounts(db);
    // the first bank's statement: a fund payment of the same amount, to some other fund house
    await t(bank.id, "WITHDRAWAL", "2016-10-12", "10000", { narration: "O/MF-GAMMA MF -0001" });
    await linkFolioMoneyWithBank(db);
    // the second bank's statement: the payment that names the scheme's own fund house
    await t(other.id, "WITHDRAWAL", "2016-10-12", "10000", { narration: "O/MF-ALPHA MF -0002" });
    await linkFolioMoneyWithBank(db);
    const byId = new Map((await repo.allTransactions(db)).map((x) => [x.id, x]));
    const banksPaired = (await db.select().from(transferLinks)).map((l) => byId.get(l.outTxnId)!.narration);
    // with both statements in before the folios', the rule pairs the Alpha payment: the result must be the same here
    expect(banksPaired).toEqual(["O/MF-ALPHA MF -0002"]);
    expect(Object.keys(await paired())).toHaveLength(1);
    close();
  });

  it("a contribution takes the debit that says the pension system, though a mandate collection was imported first", async () => {
    const { db, close, bank, t } = await setup();
    const other = await repo.createAccount(db, { name: "Second", institution: "Other Bank", type: "bank", currency: "INR", country: "IN" });
    const nps = await repo.createAccount(db, { name: "NPS", institution: "Protean", type: "nps", currency: "INR", country: "IN" });
    await t(nps.id, "DEPOSIT", "2022-08-08", "10000", { narration: "By Voluntary Contributions · eNPS - Online" });
    await t(bank.id, "WITHDRAWAL", "2022-08-06", "10020", { narration: "ACH D- SAMPLE LIFE INSURANCE-0001" });
    await linkPensionContributionsWithBank(db);
    await t(other.id, "WITHDRAWAL", "2022-08-07", "10000", { narration: "UPI-NPS TRUST-NPSTRUST0005.RZP@OTHERBANK-0006" });
    await linkPensionContributionsWithBank(db);
    const byId = new Map((await repo.allTransactions(db)).map((x) => [x.id, x]));
    expect((await db.select().from(transferLinks)).map((l) => byId.get(l.outTxnId)!.narration)).toEqual(["UPI-NPS TRUST-NPSTRUST0005.RZP@OTHERBANK-0006"]);
    close();
  });
});
