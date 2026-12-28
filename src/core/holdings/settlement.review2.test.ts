// Second review, of the pairings as rewritten: linkFolioMoneyWithBank and linkPensionContributionsWithBank.
// Synthetic rows only. The first two describes state what should hold; the last one
// holds what was checked and found sound (those pass).
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { transferLinks, type NewTransaction, type Transaction } from "@/core/db/schema";
import { commitImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { confirmTransfer, keepTransferLink, mirrorAll, unlinkTransfer } from "@/core/transfers";
import { balanceCashlessAccounts } from "./cashless";
import { linkFolioMoneyWithBank, linkPensionContributionsWithBank } from "./settlement";

type Kind = "BUY" | "SELL" | "DEPOSIT" | "WITHDRAWAL";

async function setup(pensionInstitution = "Protean") {
  const { db, close } = await testDb();
  const folios = await repo.createAccount(db, { name: "Folios", institution: "CAMS KFintech", type: "mf_folio_set", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const nps = await repo.createAccount(db, { name: "Tier I", institution: pensionInstitution, type: "nps", currency: "INR", country: "IN" });
  const fund = (name: string) => repo.createInstrument(db, { kind: "mf", name, currency: "INR", assetClass: "equity", geography: "india" });
  const t = (accountId: string, type: Kind, date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
  /** A row with an id of the test's choosing: the rules break ties on ids, which an import draws at random. */
  const withId = async (id: string, accountId: string, type: Kind, date: string, amount: string, narration: string, raw: Record<string, unknown> | null = null) => {
    const row: NewTransaction = { id, accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, raw, createdAt: "2026-01-01T00:00:00.000Z" };
    await repo.insertTransactions(db, [row]);
  };
  /** Every link as "what left => what arrived", a folio's money row named after its trade; sorted. */
  const links = async (): Promise<string[]> => {
    const byId = new Map((await repo.allTransactions(db)).map((x) => [x.id, x]));
    const label = (x: Transaction): string => {
      const of = (x.raw as Record<string, unknown> | null)?.cashless;
      return (typeof of === "string" ? byId.get(of)?.narration : x.narration) ?? "";
    };
    return (await db.select().from(transferLinks)).map((l) => `${label(byId.get(l.outTxnId)!)} => ${label(byId.get(l.inTxnId)!)}`).sort();
  };
  const snapshot = async () => ({
    rows: (await repo.allTransactions(db)).map((x) => [x.id, x.type, x.tradeDate, x.amount.toFixed(), x.fees.toFixed(), x.flowClass, JSON.stringify(x.raw), x.sourceRowHash]).sort(),
    links: (await db.select().from(transferLinks)).map((l) => [l.id, l.outTxnId, l.inTxnId, l.note]).sort(),
  });
  return { db, close, folios, bank, nps, fund, t, withId, links, snapshot };
}

const LOW = "00000000-0000-4000-8000-00000000000";
const HIGH = "ffffffff-0000-4000-8000-00000000000";

describe("review 2: a pension contribution and the bank's debit", () => {
  it("keeping one of two pairings made on a recurring mandate does not undo the other", async () => {
    const { db, close, bank, nps, t, links } = await setup();
    await t(nps.id, "DEPOSIT", "2024-05-07", "5000", { narration: "c-may" });
    await t(nps.id, "DEPOSIT", "2024-06-07", "5000", { narration: "c-june" });
    await t(bank.id, "WITHDRAWAL", "2024-05-05", "5020", { narration: "ACH D- SAMPLE COLLECTOR-0001" });
    await t(bank.id, "WITHDRAWAL", "2024-06-05", "5020", { narration: "ACH D- SAMPLE COLLECTOR-0002" });
    expect(await linkPensionContributionsWithBank(db)).toHaveLength(2);
    // the user looks at one of the two on Transfers and says it is right (transfer.keep)
    const first = (await db.select().from(transferLinks))[0]!;
    await keepTransferLink(db, first.id);
    await linkPensionContributionsWithBank(db);
    // a kept link's rows are left out of the count of what the collector paid, so the other pairing is "one fit" and is undone:
    // saying one is right takes the other away
    expect(await links()).toEqual(["ACH D- SAMPLE COLLECTOR-0001 => c-may", "ACH D- SAMPLE COLLECTOR-0002 => c-june"]);
    close();
  });

  it("a payment split into contribution and charge is whole again when the user links it to another row instead", async () => {
    const { db, close, bank, nps, t } = await setup();
    const broker = await repo.createAccount(db, { name: "Trading", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
    await t(nps.id, "DEPOSIT", "2022-08-22", "10000", { narration: "contribution" });
    const debit = await t(bank.id, "WITHDRAWAL", "2022-08-17", "10050", { narration: "UPI-NPS TRUST-0001" });
    const payin = await t(broker.id, "DEPOSIT", "2022-08-18", "10050", { narration: "pay-in" });
    await linkPensionContributionsWithBank(db);
    // as transfer.confirm does for a pair chosen by hand (clearAppLinks): the app's own link gives way, then the pair is linked
    const own = (await db.select().from(transferLinks))[0]!;
    await unlinkTransfer(db, own.id);
    await confirmTransfer(db, { fromTxnId: debit.id, toTxnId: payin.id, madeBy: "you", reviewed: true });
    await linkPensionContributionsWithBank(db);
    const after = (await repo.getTransaction(db, debit.id))!;
    // A payment whose pairing is gone gets its figure back. It stays 10,000 + 59 of fees, linked by hand to a row of
    // 10,059, and a kept link is never listed as doubtful: ₹59 booked as a charge nobody took
    expect([after.amount.toFixed(2), after.fees.toFixed(2), (after.raw as Record<string, unknown> | null)?.contributionCharge]).toEqual(["10050.00", "0.00", undefined]);
    close();
  });

  it("a monthly fund purchase collected through the clearing corporation is not a pension contribution of the same round amount", async () => {
    const { db, close, bank, nps, t, links } = await setup();
    // contributions taken from salary (the statement gives no employer's share for them): no debit in any bank pays them
    await t(nps.id, "DEPOSIT", "2024-05-07", "5000", { narration: "By Contribution · Sample Employer Limited", raw: { employee: "5000", employer: "0" } });
    await t(nps.id, "DEPOSIT", "2024-06-07", "5000", { narration: "By Contribution · Sample Employer Limited", raw: { employee: "5000", employer: "0" } });
    // a ₹5,000 monthly SIP bought through a broker: the bank says the clearing corporation, never "MF"
    await t(bank.id, "WITHDRAWAL", "2024-05-05", "5000", { narration: "ACH D- INDIAN CLEARING CORP-AB12345678" });
    await t(bank.id, "WITHDRAWAL", "2024-06-05", "5000", { narration: "ACH D- INDIAN CLEARING CORP-AB12345679" });
    await linkPensionContributionsWithBank(db);
    // "the same collector fits at least two contributions" is true of every monthly mandate of that amount (a SIP, a premium, an
    // instalment): recurrence does not tell them from the pension system. Linked here, the debits are no longer free for the
    // broker's other side (Create all runs after this rule)
    expect(await links()).toEqual([]);
    close();
  });

  it("two contributions of one amount days apart each take a payment: the older payment the older contribution", async () => {
    const { db, close, bank, nps, t, links } = await setup();
    await t(nps.id, "DEPOSIT", "2022-08-22", "50000", { narration: "c-22nd" });
    await t(nps.id, "DEPOSIT", "2022-08-24", "50000", { narration: "c-24th" });
    await t(bank.id, "WITHDRAWAL", "2022-08-16", "50000", { narration: "UPI-NPS TRUST-paid-16th" });
    await t(bank.id, "WITHDRAWAL", "2022-08-21", "50000", { narration: "UPI-NPS TRUST-paid-21st" });
    await linkPensionContributionsWithBank(db);
    // nearest-first gives the 10th the payment of the 9th; the payment of the 4th is then 8 days before the 12th and fits
    // nothing: ₹50,000 left the bank as spending and ₹50,000 reached the pension account from nowhere
    expect(await links()).toEqual(["UPI-NPS TRUST-paid-16th => c-22nd", "UPI-NPS TRUST-paid-21st => c-24th"]);
    close();
  });
});

describe("review 2: the pension rule and the other side Create all gives a payment", () => {
  it("a mandate collected by the clearing corporation ends the same whichever of the bank's and the pension statement comes first", async () => {
    // each import runs the pairing rules first and Create all after them (statementImport.ts, afterImport.ts)
    const run = async (first: "bank" | "pension") => {
      const { db, close, bank, nps, t } = await setup();
      await repo.createAccount(db, { name: "Trading", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
      const pension = async () => {
        await t(nps.id, "DEPOSIT", "2024-05-07", "5000", { narration: "c-may" });
        await t(nps.id, "DEPOSIT", "2024-06-07", "5000", { narration: "c-june" });
      };
      const bankRows = async () => {
        await t(bank.id, "WITHDRAWAL", "2024-05-05", "5000", { narration: "ACH D- INDIAN CLEARING CORP-AB12345678" });
        await t(bank.id, "WITHDRAWAL", "2024-06-05", "5000", { narration: "ACH D- INDIAN CLEARING CORP-AB12345679" });
      };
      for (const statement of first === "bank" ? [bankRows, pension] : [pension, bankRows]) {
        await statement();
        await linkPensionContributionsWithBank(db);
        await mirrorAll(db, {});
      }
      const byId = new Map((await repo.allTransactions(db)).map((x) => [x.id, x]));
      const out = (await db.select().from(transferLinks)).map((l) => `${byId.get(l.outTxnId)!.narration} => ${byId.get(l.inTxnId)!.narration}`).sort();
      close();
      return out;
    };
    // bank first: each debit gets its other side in the broker's account, and the pension rule leaves a linked row alone.
    // pension first: the rule takes both debits as contributions before Create all runs, and the broker never gets the money
    expect(await run("pension")).toEqual(await run("bank"));
  });
});

describe("review 2: a folio's money and the bank's rows", () => {
  it("two debits equally near a purchase: the result does not depend on the ids the rows were given at import", async () => {
    const run = async (idB1: string, idB2: string) => {
      const { db, close, bank, folios, fund, t, withId, links } = await setup();
      const [mid, small] = [await fund("Alpha Mid Cap Fund - Growth"), await fund("Alpha Small Cap Fund - Growth")];
      await t(folios.id, "BUY", "2024-06-10", "5000", { instrumentId: mid.id, quantity: D(50), price: D(100), narration: "P1" });
      await t(folios.id, "BUY", "2024-06-16", "5000", { instrumentId: small.id, quantity: D(50), price: D(100), narration: "P2" });
      await balanceCashlessAccounts(db);
      // B1 the day before P1; B2 the day after P1 and five days before P2 (both inside the folio rule's window)
      await withId(idB1, bank.id, "WITHDRAWAL", "2024-06-09", "5000", "ACH D- ALPHA MF-B1");
      await withId(idB2, bank.id, "WITHDRAWAL", "2024-06-11", "5000", "ACH D- ALPHA MF-B2");
      await linkFolioMoneyWithBank(db);
      const out = await links();
      close();
      return out;
    };
    const both = ["ACH D- ALPHA MF-B1 => P1", "ACH D- ALPHA MF-B2 => P2"];
    expect(await run(`${LOW}1`, `${HIGH}2`)).toEqual(both);
    // the tie between B1 and B2 (each a day from P1) is broken on the row id: with B2's id first, P1 takes B2, and P2 and B1
    // are left unpaired though B1 fits only P1
    expect(await run(`${HIGH}1`, `${LOW}2`)).toEqual(both);
  });

  it("two purchases of one day, amount and fund house with one debit between them: which is paired does not depend on row ids", async () => {
    const run = async (idMoney1: string, idMoney2: string) => {
      const { db, close, bank, folios, fund, t, withId, links } = await setup();
      const [mid, small] = [await fund("Alpha Mid Cap Fund - Growth"), await fund("Alpha Small Cap Fund - Growth")];
      const p1 = await t(folios.id, "BUY", "2024-06-10", "5000", { instrumentId: mid.id, quantity: D(50), price: D(100), narration: "P1" });
      const p2 = await t(folios.id, "BUY", "2024-06-10", "5000", { instrumentId: small.id, quantity: D(50), price: D(100), narration: "P2" });
      // the money rows as balanceCashlessAccounts writes them, with ids of the test's choosing
      await withId(idMoney1, folios.id, "DEPOSIT", "2024-06-10", "5000", "Paid from outside this account for the purchase on 2024-06-10", { cashless: p1.id });
      await withId(idMoney2, folios.id, "DEPOSIT", "2024-06-10", "5000", "Paid from outside this account for the purchase on 2024-06-10", { cashless: p2.id });
      await t(bank.id, "WITHDRAWAL", "2024-06-09", "5000", { narration: "ACH D- ALPHA MF-B1" });
      await linkFolioMoneyWithBank(db);
      const out = await links();
      close();
      return out;
    };
    // the first pass (rows naming the house) never asks whether another purchase could take the same debit, as the second
    // pass does: the debit goes to whichever money row has the lower id
    expect(await run(`${LOW}1`, `${HIGH}2`)).toEqual(await run(`${HIGH}1`, `${LOW}2`));
  });

  it("a credit that names another fund house is not this fund's because its sender's bank code starts with the house's name", async () => {
    const { db, close, bank, folios, fund, t, links } = await setup();
    const [h, n] = [await fund("HDFC Flexi Cap Fund - Growth"), await fund("Nippon India Small Cap Fund - Growth")];
    await t(folios.id, "BUY", "2020-01-02", "40000", { instrumentId: h.id, quantity: D(500), price: D(80), narration: "bought h" });
    await t(folios.id, "BUY", "2020-01-02", "40000", { instrumentId: n.id, quantity: D(500), price: D(80), narration: "bought n" });
    await t(folios.id, "SELL", "2024-06-10", "50000", { instrumentId: h.id, quantity: D(500), price: D(100), narration: "HDFC redemption" });
    await t(folios.id, "SELL", "2024-06-11", "50000", { instrumentId: n.id, quantity: D(500), price: D(100), narration: "Nippon redemption" });
    await balanceCashlessAccounts(db);
    // most fund houses pay from a collection account at one bank: the branch code printed is HDFC0…, whoever the house is
    await t(bank.id, "DEPOSIT", "2024-06-12", "50000", { narration: "NEFT CR-HDFC0000060-NIPPON INDIA MUTUAL FUND-OWNER NAME-0001" });
    await t(bank.id, "DEPOSIT", "2024-06-13", "50000", { narration: "NEFT CR-HDFC0000060-HDFC MUTUAL FUND REDEMPTION-OWNER NAME-0002" });
    await linkFolioMoneyWithBank(db);
    // as it stands: the HDFC redemption takes Nippon's credit (nearer, and "HDFC0000060" reads as the house's name), and the
    // Nippon redemption is left unpaired (its own credit is taken, the other "names another house")
    expect((await links()).filter((l) => l.includes("redemption"))).toEqual([
      "HDFC redemption => NEFT CR-HDFC0000060-HDFC MUTUAL FUND REDEMPTION-OWNER NAME-0002",
      "Nippon redemption => NEFT CR-HDFC0000060-NIPPON INDIA MUTUAL FUND-OWNER NAME-0001",
    ]);
    close();
  });

  it("a debit that names the house by an abbreviation the app itself lists (AXISMF) is taken for a fund payment", async () => {
    const { db, close, bank, folios, fund, t, links } = await setup();
    const axis = await fund("Axis Bluechip Fund - Growth");
    await t(folios.id, "BUY", "2024-06-10", "5000", { instrumentId: axis.id, quantity: D(50), price: D(100), narration: "axis purchase" });
    await balanceCashlessAccounts(db);
    await t(bank.id, "WITHDRAWAL", "2024-06-09", "5000", { narration: "ACH D- AXISMF-0001" });
    await linkFolioMoneyWithBank(db);
    // FUND_WORDS_RE wants "MF" at the start of a word, so AXISMF, HDFCMF, SBIMF, KOTAKMF (fundHouse.ts's own aliases) never
    // pass the gate that comes before the house's names are looked at
    expect(await links()).toEqual(["ACH D- AXISMF-0001 => axis purchase"]);
    close();
  });
});

describe("review 2: checked and found sound (these pass)", () => {
  it("a second run of the fund rule with nothing changed changes nothing", async () => {
    const { db, close, bank, folios, fund, t, snapshot } = await setup();
    const [alpha, gamma] = [await fund("Alpha Mid Cap Fund - Growth"), await fund("Gamma Liquid Fund - Growth")];
    await t(folios.id, "BUY", "2015-12-02", "9900", { instrumentId: alpha.id, quantity: D(495), price: D("20"), fees: D(100), narration: "alpha purchase" });
    await t(folios.id, "BUY", "2016-01-10", "20000", { instrumentId: gamma.id, quantity: D(200), price: D(100), narration: "gamma purchase" });
    await t(folios.id, "SELL", "2016-02-10", "20100", { instrumentId: gamma.id, quantity: D(200), price: D("100.5"), narration: "gamma redemption" });
    await balanceCashlessAccounts(db);
    await t(bank.id, "WITHDRAWAL", "2015-12-01", "10000", { narration: "O/MF-ALPHA MF -0001" });
    await t(bank.id, "WITHDRAWAL", "2016-01-08", "20000", { narration: "O/MF-RENAMED HOUSE MF -0002" });
    await t(bank.id, "DEPOSIT", "2016-02-12", "20100", { narration: "GAMMA MUTUAL FUND REDN -0003" });
    expect(await linkFolioMoneyWithBank(db)).toHaveLength(3);
    const before = await snapshot();
    expect(await linkFolioMoneyWithBank(db)).toEqual([]);
    expect(await balanceCashlessAccounts(db)).toBe(0);
    expect(await snapshot()).toEqual(before);
    close();
  });

  it("a second run of the pension rule with nothing changed changes nothing, the split payment included", async () => {
    const { db, close, bank, nps, t, snapshot } = await setup();
    await t(nps.id, "DEPOSIT", "2022-08-22", "10000", { narration: "contribution" });
    await t(bank.id, "WITHDRAWAL", "2022-08-17", "10050", { narration: "UPI-NPS TRUST-0001" });
    await t(nps.id, "DEPOSIT", "2022-09-15", "5000", { narration: "contribution, no charge" });
    await t(bank.id, "WITHDRAWAL", "2022-09-13", "5000", { narration: "UPI-NPS TRUST-0002" });
    expect(await linkPensionContributionsWithBank(db)).toHaveLength(2);
    const before = await snapshot();
    expect(await linkPensionContributionsWithBank(db)).toEqual([]);
    expect(await snapshot()).toEqual(before);
    close();
  });

  it("the bank's statement first, its other side created in the pension account, then the pension statement: the same pairing as the other order", async () => {
    // the catalogue's own name for the account, which "NPS TRUST" in a narration answers to
    const { db, close, bank, nps, links } = await setup("NPS (Protean CRA)");
    const debit: HashedRow = { row: { tradeDate: "2022-08-17", type: "WITHDRAWAL", amount: D(10050), fees: ZERO, taxes: ZERO, currency: "INR", narration: "UPI-NPS TRUST-NPSTRUST0005.RZP@OTHERBANK-0006", rowIndex: 0, raw: {} }, hash: "bank-0" };
    await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b1", storedPath: null, params: {}, checkpoint: null, fresh: [debit] });
    await linkPensionContributionsWithBank(db);
    expect(await mirrorAll(db, {})).toBe(1);
    const contribution: HashedRow = { row: { tradeDate: "2022-08-22", type: "DEPOSIT", amount: D(10000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "By Voluntary Contributions", rowIndex: 0, raw: {} }, hash: "nps-0" };
    await commitImport(db, { source: "nps_cra_statement", accountId: nps.id, currency: "INR", filename: "nps.pdf", sha256: "n1", storedPath: null, params: { covers: { from: "2022-04-01", to: "2023-03-31" } }, checkpoint: null, fresh: [contribution] });
    await linkPensionContributionsWithBank(db);
    expect(await links()).toEqual(["UPI-NPS TRUST-NPSTRUST0005.RZP@OTHERBANK-0006 => By Voluntary Contributions"]);
    const rows = (await repo.allTransactions(db)).map((x) => `${x.type} ${x.amount.toFixed(2)}+${x.fees.toFixed(2)}`).sort();
    expect(rows).toEqual(["DEPOSIT 10000.00+0.00", "WITHDRAWAL 10000.00+50.00"]);
    close();
  });
});
