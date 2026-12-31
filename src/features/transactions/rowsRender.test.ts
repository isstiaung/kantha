// The Transactions page rendered to static markup as another page opens it: what it was opened on is said above the rows and can
// be taken off, and each row says what it leads to (its account, its holding, the other side of its transfer, its import).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { Account, ImportBatch, Instrument, Transaction } from "@/core/db/schema";
import type { OtherSide, TransactionFilter } from "@/core/repo";
import { D } from "@/core/model/decimal";
import { keys } from "@/app/queries";
import { TransactionsPage, type TransactionsRowsState } from "./TransactionsPage";

vi.mock("@/app/DbProvider", () => ({ useDb: () => ({ db: {} }) }));

const account = (id: string, institution: string, name: string) => ({ id, institution, name, type: "bank", currency: "INR", country: "IN", status: "active" }) as unknown as Account;
const ACCOUNTS = [account("bank", "Sample Bank", "Savings"), account("demat", "Sample Broker", "Demat")];
const INSTRUMENTS = [{ id: "fund", name: "Sample Flexi Cap Fund", kind: "mf", currency: "INR" } as unknown as Instrument];
const batch = (id: string, filename: string) => ({ id, source: "generic", accountId: "bank", filename, sha256: id, storedPath: null, rowCount: 1, params: {}, importedAt: "2026-12-05T08:00:00.000Z" }) as ImportBatch;
const BATCHES = [batch("b1", "savings-nov.csv"), batch("b2", "demat-nov.csv")];
const txn = (id: string, over: Partial<Transaction>) =>
  ({ id, accountId: "bank", instrumentId: null, type: "WITHDRAWAL", tradeDate: "2026-11-10", settleDate: null, quantity: null, price: null, amount: D(25000), fees: D(0), taxes: D(0), currency: "INR", narration: null, notes: null, importBatchId: null, sourceRowHash: null, raw: null, flowClass: null, createdAt: "2026-12-05T08:00:00.000Z", ...over }) as Transaction;
const ROWS = [
  txn("out", { narration: "TO SAMPLE BROKER", importBatchId: "b1" }),
  txn("in", { accountId: "demat", type: "DEPOSIT", tradeDate: "2026-11-11", narration: "FUNDS ADDED", importBatchId: "b2" }),
  txn("buy", { accountId: "demat", instrumentId: "fund", type: "BUY", tradeDate: "2026-11-12", quantity: D(100), price: D(250), narration: "PURCHASE" }),
];
const SIDES: OtherSide[] = [
  { txnId: "out", otherTxnId: "in", otherAccountId: "demat", way: "to" },
  { txnId: "in", otherTxnId: "out", otherAccountId: "bank", way: "from" },
];

/** The page as it is drawn when opened with `state`, its rows being those `filter` finds. */
function page(state: TransactionsRowsState | null, filter: TransactionFilter, rows = ROWS): string {
  const qc = new QueryClient();
  qc.setQueryData(keys.accounts, ACCOUNTS);
  qc.setQueryData(keys.instruments, INSTRUMENTS);
  qc.setQueryData(keys.importBatches, BATCHES);
  qc.setQueryData(["transactions", filter, { limit: 100, offset: 0, sort: { by: "tradeDate", dir: "desc" } }], { rows, total: rows.length });
  qc.setQueryData(["transactions", "otherSides", rows.map((r) => r.id)], SIDES.filter((s) => rows.some((r) => r.id === s.txnId)));
  const at = createElement(MemoryRouter, { initialEntries: [{ pathname: "/transactions", state }] }, createElement(TransactionsPage));
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, at));
}
const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => words(m[1]!).trim());
const chosenAccount = (html: string) => /<select[^>]*aria-label="Filter by account"[^>]*>.*?<option[^>]*selected=""[^>]*>([^<]*)</.exec(html)?.[1];

describe("the Transactions page as another page opens it", () => {
  it("opened by itself shows every row, and each row leads to its account, its holding, its transfer and its import", () => {
    const html = page(null, {});
    expect(words(html)).not.toContain("Only the transactions of");
    const all = buttons(html);
    // the account and the holding, by name: each shows only its rows
    expect(all.filter((b) => b === "Sample Bank · Savings")).toHaveLength(1);
    expect(all.filter((b) => b === "Sample Broker · Demat")).toHaveLength(2);
    expect(all).toContain("Sample Flexi Cap Fund");
    expect(html).toContain('aria-label="Show only Sample Bank · Savings"');
    expect(html).toContain('aria-label="Show only Sample Flexi Cap Fund"');
    // each side of the transfer names the account the other side is in
    expect(all).toContain("Transfer to Sample Broker · Demat");
    expect(all).toContain("Transfer from Sample Bank · Savings");
    // a row that came with an import names the file and the day; one that did not says nothing of it
    expect(all).toContain("From savings-nov.csv, imported 5 Dec 2026");
    expect(all).toContain("From demat-nov.csv, imported 5 Dec 2026");
    expect(all.filter((b) => b.startsWith("From "))).toHaveLength(2);
    expect(html).toContain('placeholder="Search narration or amount…"');
  });

  it("opened on an account alone has that account chosen in the list of accounts, where it can be changed", () => {
    const html = page({ accountId: "demat" }, { accountId: "demat" }, ROWS.slice(1));
    expect(chosenAccount(html)).toBe("Sample Broker · Demat");
    expect(words(html)).not.toContain("Only the transactions of");
    // the rows are all of that account: its name is no longer something to click
    expect(buttons(html)).not.toContain("Sample Broker · Demat");
  });

  it("opened on a holding alone says which above the rows, with a way to see every instrument again", () => {
    const html = page({ instrumentId: "fund" }, { instrumentId: "fund" }, ROWS.slice(2));
    expect(words(html)).toContain("Only the transactions of Sample Flexi Cap Fund");
    expect(buttons(html)).toContain("All instruments");
    expect(buttons(html)).not.toContain("Sample Flexi Cap Fund");
    expect(buttons(html)).not.toContain("Show all transactions");
  });

  it("opened on rows, on imports, or on both with an account and days, says what they are and keeps every part of it", () => {
    const ids = page({ ids: ["out", "in"], label: "Transfer · ₹25,000 · 10 Nov 2026" }, { ids: ["out", "in"] }, ROWS.slice(0, 2));
    expect(words(ids)).toContain("Only the transactions of Transfer · ₹25,000 · 10 Nov 2026");
    expect(buttons(ids)).toContain("Show all transactions");
    expect(words(page({ ids: ["out"] }, { ids: ["out"] }, ROWS.slice(0, 1)))).toContain("Only some transactions are shown");

    const imports = page({ importBatchIds: ["b1", "b2"], label: "2 statements imported on 5 Dec 2026" }, { importBatchIds: ["b1", "b2"] }, ROWS.slice(0, 2));
    expect(words(imports)).toContain("Only the transactions of 2 statements imported on 5 Dec 2026");
    expect(buttons(imports).filter((b) => b.startsWith("From "))).toHaveLength(2);
    // one import only: the line above says which, and no row repeats it
    const one = page({ importBatchIds: ["b1"], label: "savings-nov.csv, imported 5 Dec 2026" }, { importBatchIds: ["b1"] }, ROWS.slice(0, 1));
    expect(words(one)).toContain("Only the transactions of savings-nov.csv, imported 5 Dec 2026");
    expect(buttons(one).filter((b) => b.startsWith("From "))).toHaveLength(0);

    const all = page({ ids: ["in"], label: "Money in · Demat", accountId: "demat", instrumentId: "fund", from: "2026-11-01", to: "2026-11-30" }, { ids: ["in"], accountId: "demat", instrumentId: "fund", from: "2026-11-01", to: "2026-11-30" }, ROWS.slice(1, 2));
    expect(chosenAccount(all)).toBe("Sample Broker · Demat");
    expect(words(all)).toContain("Only the transactions of Money in · Demat");
    expect(words(all)).toContain("Only the transactions of Sample Flexi Cap Fund");
    expect(all).toContain('value="2026-11-01"');
    expect(all).toContain('value="2026-11-30"');
  });

  it("takes nothing from a state that was meant for another page", () => {
    const html = page({ ids: "all", accountId: 7, payer: "sample works" } as unknown as TransactionsRowsState, {});
    expect(words(html)).not.toContain("Only the transactions of");
    expect(words(html)).not.toContain("Only some transactions");
    expect(chosenAccount(html)).toBe("All accounts");
  });
});
