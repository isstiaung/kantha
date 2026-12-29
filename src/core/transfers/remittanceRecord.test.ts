// The owner's own record of where money went pairs with the bank's row by the reference both carry: a remittance
// declined for the accounts once offered still pairs with the deposit the record lists, at the bank's printed rate, in either order;
// an amount and a date that happen to fit another row never stand beside it. And an account kept by the owner's record gets no
// other side the app makes up from a word of its name in a narration. Synthetic data only.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { planFolder, runFolderPlan, RunPasswords } from "@/core/importers/folder";
import { COLUMN_HEADERS } from "@/core/importers/template/template";
import { D, ZERO } from "@/core/model/decimal";
import { REFERENCE } from "@/core/model/reference";
import * as repo from "@/core/repo";
import { listDeclined, listTransferLinks, rowIdentity, suggestMirrors, suggestTransfers, unplacedTransfers } from "./index";

const HEADER = `date,account,type,asset,quantity,price,amount,currency,fee,fee_in,note,time,${COLUMN_HEADERS.reference}`;
const bytesOf = (s: string) => new TextEncoder().encode(s);

let n = 0;
async function bankRow(db: Db, bank: Account, date: string, narration: string, amount: string, type: "WITHDRAWAL" | "DEPOSIT" = "WITHDRAWAL") {
  return repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, raw: {}, sourceRowHash: `bank-${++n}` });
}

async function importRecord(db: Db, name: string, lines: string[]) {
  const files = new Map([[`/s/records/${name}`, bytesOf([HEADER, ...lines, ""].join("\n"))]]);
  const read = async (p: string) => files.get(p)!;
  const plan = await planFolder(db, [...files.keys()].map((p) => ({ path: p, relPath: p.replace("/s/", "") })), { read, passwords: new RunPasswords(async () => null), fileDay: async () => "2026-12-01" });
  const r = await runFolderPlan(db, plan.lines, { read });
  expect(r.failed).toEqual([]);
}

describe("a remittance and the owner's record of where it went", () => {
  const RECORD = [
    // the reference as the owner copied it from the bank's advice, without the bank's day in front
    "2024-08-13,ExampleX · US shares,deposit,USD,,,300,USD,,,sent from the bank,,ABC01111",
    // none in its own column: the reference only in the note
    "2025-02-18,ExampleX · US shares,deposit,USD,,,700,USD,,,sent from the bank (RFX ABC02222),,",
    // two equal remittances on one day, each to its own row
    "2026-01-22,ExampleX · US shares,deposit,USD,,,150,USD,,,,,ABC03334",
    "2026-01-22,ExampleX · US shares,deposit,USD,,,150,USD,,,,,ABC03333",
  ];

  async function run(order: "decline-first" | "record-first") {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { institution: "HDFC", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const a = await repo.createAccount(db, { institution: "INDmoney", name: "US Stocks", type: "broker", currency: "USD", country: "US" });
    await repo.upsertFxRates(db, ["2025-02-17", "2025-02-18"].map((date) => ({ base: "USD", quote: "INR", date, rate: D("85"), source: "test" })));
    const legs = [
      await bankRow(db, bank, "2024-08-13", "RFX 130824ABC01111 USD300.0@84", "25200"),
      await bankRow(db, bank, "2025-02-18", "RFX 180225ABC02222 USD700.0@86", "60200"),
      await bankRow(db, bank, "2026-01-22", "RFX 220126ABC03334 USD150.0@90", "13500"),
      await bankRow(db, bank, "2026-01-22", "RFX 220126ABC03333 USD150.0@90", "13500"),
    ];
    // a payment to someone the day before that fits 700 dollars at the market's rate, and nothing else
    const decoy = await bankRow(db, bank, "2025-02-17", "NEFT DR-UTIB0001234-SOMEONE ELSE-NETBANK", "59500");
    const decline = async () => {
      for (const leg of legs) await perform(db, "transfer.decline", { legId: leg.id, accountIds: [a.id] });
    };
    if (order === "decline-first") {
      expect((await unplacedTransfers(db)).filter((u) => u.remittance)).toHaveLength(4);
      await decline();
      expect((await unplacedTransfers(db)).filter((u) => u.remittance)).toEqual([]);
    }
    await repo.createAccount(db, { institution: "ExampleX", name: "US shares", type: "broker", currency: "INR", country: "IN" });
    await importRecord(db, "record.csv", RECORD);
    if (order === "record-first") await decline();

    const links = (await listTransferLinks(db)).map((l) => [l.out.narration, l.in.tradeDate, l.in.amount.toFixed(), l.in.currency, l.out.flowClass, l.in.flowClass, l.in.fxRateToInr?.toFixed() ?? null]).sort();
    const declined = (await listDeclined(db)).mirrors.map(([leg, acc]) => [legs.find((l) => rowIdentity(l) === leg)?.narration, acc === a.id ? "A" : acc]).sort();
    const suggested = (await suggestTransfers(db)).map((s) => [s.from.narration, s.to.narration]);
    const decoyNow = (await repo.getTransaction(db, decoy.id))!;
    close();
    return { links, declined, suggested, decoy: [decoyNow.type, decoyNow.flowClass] };
  }

  it("each pairs with its own row at the printed rate, linked by itself; the account declined stays declined; the same in either order", async () => {
    const first = await run("decline-first");
    expect(first.links).toEqual([
      ["RFX 130824ABC01111 USD300.0@84", "2024-08-13", "300", "USD", "internal", "internal", "84"],
      ["RFX 180225ABC02222 USD700.0@86", "2025-02-18", "700", "USD", "internal", "internal", "86"],
      ["RFX 220126ABC03333 USD150.0@90", "2026-01-22", "150", "USD", "internal", "internal", "90"],
      ["RFX 220126ABC03334 USD150.0@90", "2026-01-22", "150", "USD", "internal", "internal", "90"],
    ]);
    expect(first.declined).toEqual([
      ["RFX 130824ABC01111 USD300.0@84", "A"],
      ["RFX 180225ABC02222 USD700.0@86", "A"],
      ["RFX 220126ABC03333 USD150.0@90", "A"],
      ["RFX 220126ABC03334 USD150.0@90", "A"],
    ]);
    // the payment that only fits by the market's rate is nobody's other side
    expect(first.suggested).toEqual([]);
    expect(first.decoy).toEqual(["WITHDRAWAL", null]);
    expect(await run("record-first")).toEqual(first);
  }, 120_000);

  it("before anything is linked, the row the reference names is the only pair offered for either leg", async () => {
    const { db, close } = await testDb();
    await repo.saveAppSettings(db, { autoAfterImport: false });
    const bank = await repo.createAccount(db, { institution: "HDFC", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    await repo.upsertFxRates(db, ["2025-02-17", "2025-02-18"].map((date) => ({ base: "USD", quote: "INR", date, rate: D("85"), source: "test" })));
    await bankRow(db, bank, "2025-02-18", "RFX 180225ABC02222 USD700.0@86", "60200");
    await bankRow(db, bank, "2025-02-17", "NEFT DR-UTIB0001234-SOMEONE ELSE-NETBANK", "59500");
    await repo.createAccount(db, { institution: "ExampleX", name: "US shares", type: "broker", currency: "INR", country: "IN" });
    await importRecord(db, "record.csv", ["2025-02-18,ExampleX · US shares,deposit,USD,,,700,USD,,,,,ABC02222"]);
    const s = await suggestTransfers(db);
    expect(s.map((x) => [x.from.narration, x.to.amount.toFixed(), x.confidence])).toEqual([["RFX 180225ABC02222 USD700.0@86", "700", "high"]]);
    expect(s[0]!.fxDeviationPct).toBe(0);
    close();
  }, 60_000);

  it("the GST a bank charges on a remittance, split central and state, is a fee like its commission", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { institution: "HDFC", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    await bankRow(db, bank, "2024-08-13", "RFX 130824ABC01111 USD300.0@84", "25200");
    const charges = [
      await bankRow(db, bank, "2024-08-13", "RFX 130824ABC01111 COMMISSION", "350"),
      await bankRow(db, bank, "2024-08-13", "130824ABC01111 DPO# CGST COM", "31.5"),
      await bankRow(db, bank, "2024-08-13", "130824ABC01111 DPO# SGST", "31.5"),
    ];
    const other = await bankRow(db, bank, "2024-08-13", "130824ZZZ09999 DPO# CGST", "31.5");
    const { settleRemittances } = await import("./remittances");
    await settleRemittances(db);
    for (const c of charges) expect((await repo.getTransaction(db, c.id))!.type).toBe("FEE");
    expect((await repo.getTransaction(db, other.id))!.type).toBe("WITHDRAWAL");
    close();
  }, 60_000);
});

describe("the printed rate a row linked by the bank's reference takes", () => {
  it("given while linked to a row with no rate, never over a rate of its own; taken back on unlink; an owner's change is kept", async () => {
    const { db, close } = await testDb();
    await repo.saveAppSettings(db, { autoAfterImport: false });
    const bank = await repo.createAccount(db, { institution: "HDFC", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const x = await repo.createAccount(db, { institution: "ExampleX", name: "US shares", type: "broker", currency: "INR", country: "IN" });
    const r1 = await bankRow(db, bank, "2024-08-13", "RFX 130824ABC01111 USD300.0@84", "25200");
    const r2 = await bankRow(db, bank, "2025-02-18", "RFX 180225ABC02222 USD700.0@86", "60200");
    const dep = (date: string, reference: string, amount: number, rate: string | null) =>
      repo.createTransaction(db, { accountId: x.id, instrumentId: null, type: "DEPOSIT", tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "USD", ...(rate ? { fxRateToInr: D(rate) } : {}), narration: `USD deposit ${amount}`, raw: { [REFERENCE.key]: reference }, sourceRowHash: `rec-${reference}` });
    const d1 = await dep("2024-08-13", "ABC01111", 300, null);
    const d2 = await dep("2025-02-18", "ABC02222", 700, "85.5");
    const rate = async (id: string) => (await repo.getTransaction(db, id))!.fxRateToInr?.toFixed() ?? null;
    await perform(db, "transfers.autoConfirm", { minScore: 0.9 });
    expect((await listTransferLinks(db)).length).toBe(2);
    expect(await rate(d1.id)).toBe("84");
    expect(await rate(d2.id)).toBe("85.5");
    // unlinked: the rate it took goes with the link
    const link = (await listTransferLinks(db)).find((l) => l.out.id === r1.id)!;
    await perform(db, "transfer.unlink", { linkId: link.link.id });
    expect(await rate(d1.id)).toBeNull();
    expect(await rate(d2.id)).toBe("85.5");
    // linked again by hand, then the owner sets a rate of their own: kept, and not followed any more
    await perform(db, "transfer.confirm", { fromTxnId: r1.id, toTxnId: d1.id });
    expect(await rate(d1.id)).toBe("84");
    await repo.updateTransaction(db, d1.id, { fxRateToInr: D("83") });
    const { settleRemittances } = await import("./remittances");
    await settleRemittances(db);
    expect(await rate(d1.id)).toBe("83");
    const again = (await listTransferLinks(db)).find((l) => l.out.id === r1.id)!;
    await perform(db, "transfer.unlink", { linkId: again.link.id });
    expect(await rate(d1.id)).toBe("83");
    void r2;
    close();
  }, 60_000);
});

describe("an account kept by the owner's own record", () => {
  it("gets no other side made up from a word of its name; its own row carrying the bank's reference is linked", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { institution: "HDFC", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const meadow = await repo.createAccount(db, { institution: "Meadow", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    const leg = await bankRow(db, bank, "2023-12-19", "UPI-GREEN MEADOW STORE-greenmeadow@okicici-ICIC0001234-512345678901-PAYMENT", "5000");
    // an account with no import at all is one whose statement is not imported: the other side is offered there, as always
    expect((await suggestMirrors(db)).map((m) => m.toAccount.id)).toEqual([meadow.id]);
    // once the owner's record is what the account is kept by, the narration's word creates nothing there
    await importRecord(db, "meadow-a.csv", ["2023-07-03,Meadow · Demat,deposit,INR,,,1000,INR,,,,,"]);
    expect(await suggestMirrors(db)).toEqual([]);
    await perform(db, "transfers.mirrorAll", {});
    expect((await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.mirrorOf)).toEqual([]);
    // the record's own row with the bank's reference is the other side, linked
    await importRecord(db, "meadow-b.csv", ["2023-12-19,Meadow · Demat,deposit,INR,,,5000,INR,,,from the bank,,512345678901"]);
    const links = await listTransferLinks(db);
    expect(links.map((l) => [l.out.id, l.in.accountId, l.in.amount.toFixed()])).toEqual([[leg.id, meadow.id, "5000"]]);
    close();
  }, 60_000);
});
