// Spending's "Your own" view, rendered to static markup from an invented ledger.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Transaction } from "@/core/db/schema";
import { cashFlow, cashFlowTotals } from "@/core/cashflow";
import { mkAccount } from "@/core/engine/testutil";
import { D } from "@/core/model/decimal";
import { spending, type ClaimMarks, type Spending } from "@/core/spending";
import { SpendingPage } from "./SpendingPage";

let seq = 0;
function txn(accountId: string, type: Transaction["type"], tradeDate: string, amount: string, narration: string): Transaction {
  return {
    id: `v${String(++seq).padStart(4, "0")}`, accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR",
    fxRateToInr: null, narration, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: null, createdAt: "2025-01-01T00:00:00Z",
  };
}
const accounts = [mkAccount({ id: "bank", type: "bank", institution: "Bank One" }), mkAccount({ id: "card", type: "credit_card", institution: "Card Co" })];
const flight = txn("card", "CARD_SPEND", "2025-05-02", "9000", "AN AIRLINE DELHI");
const cafe = txn("card", "CARD_SPEND", "2025-05-03", "600", "BLUE CAFE MUMBAI");
const paid = txn("bank", "WITHDRAWAL", "2025-05-06", "700", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000001-UPI");
const got = txn("bank", "DEPOSIT", "2025-05-09", "250", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000002-UPI");
const transactions = [flight, cafe, paid, got];
const flow = cashFlow({ accounts, transactions, links: [], marks: {}, rate: () => null });
const readWith = (claims: ClaimMarks): Spending => spending({ accounts, transactions, links: [], entries: flow.entries, marks: {}, claims });

const shown: { spent: Spending } = { spent: readWith({}) };
vi.mock("@/app/DbProvider", () => ({ useDb: () => ({ db: {} }) }));
vi.mock("@/features/spending/useSpent", () => ({ useSpent: () => ({ spent: shown.spent, analytics: { earliest: "2025-04-01" }, payers: {}, queries: [] }) }));
vi.mock("@/features/spending/SpendingChart", () => ({ SpendingChart: () => null }));

const render = (el: ReactElement) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, el)));
const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2025, 11, 31, 12));
});
afterAll(() => {
  vi.useRealTimers();
});

describe("Spending's own view", () => {
  it("does not say its total adds up to Cash flow's Spending when it shows the owner's own, which leaves marked spending out", () => {
    const plain = readWith({});
    shown.spent = readWith({ [plain.items.find((i) => i.txnId === flight.id)!.rowKey!]: "yes" });
    const text = words(render(createElement(SpendingPage)));
    // the page opens on "Your own": 600 + 700 − 250, while Cash flow's Spending for the same days is 10,050
    expect(text).toContain("Your own spending, FY 2025-26");
    expect(cashFlowTotals(flow.entries, "2025-04-01", "2025-12-31").spending.toFixed()).toBe("10050");
    expect(text).toContain("₹1,050");
    expect(text).not.toContain("₹10,050");
    expect(text).not.toContain("Adds up to Spending on the Cash flow page for the same days");
  });
});

describe("what Spending opens on", () => {
  // Nothing is marked; a payer of income has reimbursed 9,000 of the 9,600 spent. Cash flow's Spending is 600, and so is the page:
  // "Your own" with nothing marked would be every purchase without the reimbursement, a figure no mark stands behind.
  it("with nothing marked yet, opens on everything as Cash flow counts it, not on a figure no mark of the owner's stands behind", () => {
    const who = "NEFT CR-ABCD0000001-NORTHPEAK PRIVATE LIMITED-A PERSON-N000000000001";
    const rows = [...["2025-04-30", "2025-05-31", "2025-06-30"].map((d) => txn("bank", "DEPOSIT", d, "100000", who)), flight, cafe, txn("bank", "DEPOSIT", "2025-06-12", "9000", who)];
    const cf = cashFlow({ accounts, transactions: rows, links: [], marks: { NORTHPEAK: "incomeBack" }, rate: () => null });
    shown.spent = spending({ accounts, transactions: rows, links: [], entries: cf.entries, marks: {}, claims: {} });
    expect(cashFlowTotals(cf.entries, "2025-04-01", "2025-12-31").spending.toFixed()).toBe("600");
    const text = words(render(createElement(SpendingPage)));
    expect(text).not.toContain("Your own spending, FY 2025-26 so far ₹9,600");
    expect(text).toContain("Spent, FY 2025-26 so far ₹600");
  });
});

describe("a payee whose every payment is to be reimbursed", () => {
  it("says it is every payment, says how many the owner took back as their own, and leads to its payments to choose among", () => {
    const plain = readWith({});
    const item = plain.items.find((i) => i.txnId === flight.id)!;
    const airline = plain.parties.get(item.party)!;
    shown.spent = readWith({ ...Object.fromEntries(airline.keys.map((k) => [k, "all" as const])), [item.rowKey!]: "no" });
    const html = render(createElement(SpendingPage));
    const text = words(html);
    // the button of a payee not yet marked says what it does
    expect(text).toContain("All to be reimbursed");
    expect(text).toContain("every payment but 1 you said is your own");
    expect(text).toContain("Choose payments");
    expect(html).toContain("Choose which payments to");
  });
});
