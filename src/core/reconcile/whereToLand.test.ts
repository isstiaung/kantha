// What a "Needs attention" item carries for the page it sends its reader to: the transactions it is about, and the account that
// holds a holding fixed from the Accounts page. Synthetic data.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { dataHealth } from "./index";

let db: Db;
let close: () => void;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

const account = (name: string, institution: string, type: Account["type"]) => repo.createAccount(db, { name, institution, type, currency: "INR", country: "IN" });
const share = (name: string) => repo.createInstrument(db, { kind: "equity", name, currency: "INR", assetClass: "equity", geography: "india", priceSource: "yahoo" });

describe("what a Needs attention item carries for the page it leads to", () => {
  it("a ledger warning names the transaction it was noticed in, and its account", async () => {
    const demat = await account("Demat", "Sample Broker", "broker");
    const held = await share("Sample Mills");
    const sale = await repo.createTransaction(db, { accountId: demat.id, type: "SELL", tradeDate: "2024-01-02", amount: D(1500), fees: D(0), taxes: D(0), currency: "INR", instrumentId: held.id, quantity: D(1), price: D(1500) });
    const [warning, ...rest] = (await dataHealth(db, "2024-01-31")).filter((i) => i.kind === "ledger_warning");
    expect(rest).toEqual([]);
    expect(warning).toMatchObject({ route: "/transactions", transactionIds: [sale.id], accountId: demat.id, instrumentId: held.id });
    // "Not a transfer" is offered by `transactionId`: a ledger warning is not such a row
    expect(warning!.transactionId).toBeUndefined();
  });

  it("the warnings beyond those listed name their transactions, each once", async () => {
    const demat = await account("Demat", "Sample Broker", "broker");
    const sales: string[] = [];
    for (let n = 1; n <= 22; n++) {
      const held = await share(`Sample Holding ${n}`);
      const sale = await repo.createTransaction(db, { accountId: demat.id, type: "SELL", tradeDate: "2024-01-02", amount: D(100), fees: D(0), taxes: D(0), currency: "INR", instrumentId: held.id, quantity: D(1), price: D(100) });
      sales.push(sale.id);
    }
    const ledger = (await dataHealth(db, "2024-01-31")).filter((i) => i.kind === "ledger_warning");
    const more = ledger.find((i) => i.id === "ledger_warning:more")!;
    const listed = ledger.filter((i) => i !== more).flatMap((i) => i.transactionIds ?? []);
    expect(listed).toHaveLength(20);
    expect(more.transactionIds).toHaveLength(2);
    expect([...listed, ...more.transactionIds!].sort()).toEqual([...sales].sort());
  });

  it("rebuilt holdings name the rows the app rebuilt, of that account only", async () => {
    const demat = await account("Demat", "Sample Broker", "broker");
    const other = await account("Second demat", "Sample Broker", "broker");
    const held = await share("Sample Mills");
    const buy = (a: Account, raw: Record<string, unknown> | null) => repo.createTransaction(db, { accountId: a.id, type: "BUY", tradeDate: "2024-01-02", amount: D(1500), fees: D(0), taxes: D(0), currency: "INR", instrumentId: held.id, quantity: D(1), price: D(1500), raw });
    const rebuilt = await buy(demat, { reconstructed: true });
    await buy(demat, null);
    await buy(other, null);
    const issues = (await dataHealth(db, "2024-01-31")).filter((i) => i.kind === "reconstructed_holdings");
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ route: "/transactions", accountId: demat.id, transactionIds: [rebuilt.id] });
  });

  it("a fund counted twice names the folio account that counts it again", async () => {
    const broker = await account("Demat", "Sample Broker", "broker");
    const folio = await account("Folios", "Sample RTA", "mf_folio_set");
    const fund = await repo.createInstrument(db, { kind: "mf", name: "Sample Flexi Cap Fund", isin: "INF000X01022", currency: "INR", assetClass: "equity", geography: "india" });
    const row = { instrumentId: fund.id, type: "BUY" as const, price: D(50), fees: D(0), taxes: D(0), currency: "INR", narration: null, importBatchId: null, quantity: D("100.123"), amount: D("5006.15") };
    await repo.createTransaction(db, { ...row, accountId: broker.id, tradeDate: "2024-02-05" });
    await repo.createTransaction(db, { ...row, accountId: folio.id, tradeDate: "2024-02-06" });
    const [twice] = (await dataHealth(db, "2024-06-30")).filter((i) => i.kind === "counted_twice");
    expect(twice).toMatchObject({ route: "/accounts", accountId: folio.id, instrumentId: fund.id });
  });
});
