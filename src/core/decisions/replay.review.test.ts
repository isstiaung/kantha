// Review (replay/data plumbing): adversarial cases on the journal and its replay. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { commitImport, importConflicts } from "@/core/importers/commit";
import { acquireLedgerLock } from "@/core/ledgerLock";
import { instrumentsNeedingPrices } from "@/core/market/autofetch";
import { runMaintenance } from "@/core/maintenance";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { parseSetup, serialiseSetup, loadSetup } from "./file";
import { afterImportCommitted, perform } from "./journal";

const BANK: repo.AccountInput = { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" };
const BROKER: repo.AccountInput = { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" };
const shaOf = (c: string) => c.repeat(64);

describe("ledger lock", () => {
  it("closing an account (a write-off row) waits for whoever holds the ledger", async () => {
    const { db, close } = await testDb();
    const a = await perform(db, "account.create", BANK);
    await perform(db, "txn.create", { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-05", quantity: null, price: null, amount: D(500), fees: D(0), taxes: D(0), currency: "INR", narration: "cash", notes: null });
    const unlock = await acquireLedgerLock(db); // an import is committing
    const closing = perform(db, "account.update", { id: a.id, patch: { closedAt: "2024-02-01", status: "closed" } });
    await new Promise((r) => setTimeout(r, 50));
    const rowsWhileLocked = (await repo.allTransactions(db)).filter((t) => t.type === "OPENING_BALANCE").length;
    unlock();
    await closing;
    expect(rowsWhileLocked).toBe(0);
    close();
  });
});

describe("replay of an instrument's feed edit", () => {
  it("a replayed symbol change does not leave the old symbol's price history in place", async () => {
    // the original: the instrument came with a wrong symbol, the user corrected it (the UI then cleared and re-fetched)
    const one = await testDb();
    const inst = await perform(one.db, "instrument.create", { kind: "equity", name: "Sample Co", symbol: "WRONG", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    await perform(one.db, "instrument.update", { id: inst.id, patch: { symbol: "RIGHT" } });
    const setup = parseSetup(await serialiseSetup(one.db));
    const update = setup.decisions.find((d) => d.kind === "instrument.update")!;
    // the rebuild: the import made the instrument with the wrong symbol and its background fetch stored that symbol's closes
    const two = await testDb();
    const again = await repo.createInstrument(two.db, { kind: "equity", name: "Sample Co", symbol: "WRONG", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const broker = await repo.createAccount(two.db, BROKER);
    await repo.createTransaction(two.db, { accountId: broker.id, instrumentId: again.id, type: "BUY", tradeDate: "2024-01-03", quantity: D(1), price: D(10), amount: D(10), fees: D(0), taxes: D(0), currency: "INR" });
    await repo.upsertPrices(two.db, [{ instrumentId: again.id, date: "2023-12-20", price: D(999), currency: "INR", source: "yahoo" }]);
    // the saved edit replays (only it: the create was done by the import here)
    await loadSetup(two.db, { ...setup, decisions: [update] });
    expect((await repo.getInstrument(two.db, again.id))!.symbol).toBe("RIGHT");
    // what the app fetches next: either the old closes are gone, or the instrument is due a full re-fetch
    const due = (await instrumentsNeedingPrices(two.db, [again.id])).length;
    const oldCloses = (await repo.pricesFor(two.db, again.id)).filter((p) => p.price.eq(999)).length;
    expect({ due: due > 0 || oldCloses === 0 }).toEqual({ due: true });
    one.close();
    two.close();
  });
});

describe("replay as files return", () => {
  it("a decision that requires a part-year report is not blocked for ever when the full-year report is imported first", async () => {
    const one = await testDb();
    const a = await perform(one.db, "account.create", BROKER);
    // a part-year report, then a hand row, then the full year superseding it
    await commitImport(one.db, { source: "sample_pnl", accountId: a.id, currency: "INR", filename: "pnl-h1.csv", sha256: shaOf("a"), storedPath: null, params: { period: { from: "2024-04-01", to: "2024-09-30" } }, fresh: [], checkpoint: { date: "2024-09-30", balance: D(0) } });
    await perform(one.db, "txn.create", { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-05-01", quantity: null, price: null, amount: D(100), fees: D(0), taxes: D(0), currency: "INR", narration: "by hand", notes: null });
    const setup = parseSetup(await serialiseSetup(one.db));
    // the rebuild: the folder's files in another order, the full year first
    const two = await testDb();
    await loadSetup(two.db, setup);
    const b = (await repo.listAccounts(two.db))[0]!;
    await commitImport(two.db, { source: "sample_pnl", accountId: b.id, currency: "INR", filename: "pnl-fy.csv", sha256: shaOf("b"), storedPath: null, params: { period: { from: "2024-04-01", to: "2025-03-31" } }, fresh: [], checkpoint: { date: "2025-03-31", balance: D(0) } });
    await afterImportCommitted(two.db);
    // the part-year file the decision waits for is refused by the import page as covered: being covered, it counts as back
    const c = await importConflicts(two.db, { source: "sample_pnl", accountId: b.id, period: { from: "2024-04-01", to: "2024-09-30" }, sha256: shaOf("a") });
    const r = await afterImportCommitted(two.db);
    expect({ refused: c.containing !== undefined, blocked: r.blocked !== null }).toEqual({ refused: true, blocked: false });
    expect((await repo.listDecisions(two.db)).map((d) => d.status)).toEqual(["applied", "applied"]);
    one.close();
    two.close();
  });
});

describe("maintenance after Start over", () => {
  it("a one-off rule does not run again over replayed decisions on the next open", async () => {
    const { db, close } = await testDb();
    expect((await runMaintenance(db)).length).toBeGreaterThan(0); // the database's first open
    await repo.resetAllData(db); // Start over
    const a = await perform(db, "account.create", BANK);
    const row = await repo.createTransaction(db, { accountId: a.id, type: "WITHDRAWAL", tradeDate: "2024-03-01", amount: D(-2000), fees: D(0), taxes: D(0), currency: "INR", narration: "TAX PAYMENT CHARGES" });
    // the user's own decision: this one is a charge of the account
    await perform(db, "txn.update", { id: row.id, patch: { type: "FEE" } });
    await runMaintenance(db); // the app is opened again
    expect((await repo.getTransaction(db, row.id))!.type).toBe("FEE");
    close();
  });
});
