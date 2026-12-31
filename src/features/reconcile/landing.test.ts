// Where the items of Reconcile lead. Invented ids and names.
import { describe, expect, it } from "vitest";
import type { HealthIssue } from "@/core/reconcile";
import type { OpenItem } from "@/core/settle";
import { TRANSFER_SECTIONS } from "@/features/transfers/sections";
import { issueLanding, itemLanding } from "./landing";

const issue = (over: Partial<HealthIssue>): HealthIssue => ({ id: "x", kind: "no_price", severity: "warn", title: "Sample Mills has no price", route: "/market", ...over });
const item = (over: Partial<OpenItem>): OpenItem => ({ id: "x", kind: "gap", title: "Sample Bank · Savings: no statement imported", detail: "", atStake: null, settlers: [], route: "/import", ...over });

describe("where a Needs attention item leads", () => {
  it("a page of accounts or holdings is opened on the row the item is about", () => {
    expect(issueLanding(issue({ route: "/accounts", accountId: "a1" }))).toEqual({ to: "/accounts", state: { focus: "a1" } });
    expect(issueLanding(issue({ route: "/market", instrumentId: "i1" }))).toEqual({ to: "/market", state: { focus: "i1" } });
    expect(issueLanding(issue({ route: "/instruments", instrumentId: "i1" }))).toEqual({ to: "/instruments", state: { focus: "i1" } });
    expect(issueLanding(issue({ route: "/fixed-income", instrumentId: "i1", accountId: "a1" }))).toEqual({ to: "/fixed-income", state: { focus: "i1" } });
  });

  it("with nothing to land on, the page alone", () => {
    expect(issueLanding(issue({ kind: "missing_fx", route: "/market" }))).toEqual({ to: "/market" });
    expect(issueLanding(issue({ kind: "closed_no_date", route: "/accounts" }))).toEqual({ to: "/accounts" });
    expect(issueLanding(issue({ kind: "ledger_warning", route: "/transactions" }))).toEqual({ to: "/transactions" });
  });

  it("Transfers is opened on the transaction, or on the part of the page the item counts", () => {
    expect(issueLanding(issue({ kind: "unmatched_transfer", route: "/transfers", transactionId: "t1", accountId: "a1" }))).toEqual({ to: "/transfers", state: { focus: "t1" } });
    expect(issueLanding(issue({ kind: "missing_counterparts", route: "/transfers" }))).toEqual({ to: "/transfers", state: { focus: TRANSFER_SECTIONS.otherSides } });
    expect(issueLanding(issue({ kind: "doubtful_transfers", route: "/transfers" }))).toEqual({ to: "/transfers", state: { focus: TRANSFER_SECTIONS.doubtful } });
  });

  it("Transactions is opened on the rows the item names, else on its account, else on its holding", () => {
    expect(issueLanding(issue({ kind: "ledger_warning", title: "Sample Mills: sold more than the ledger holds", route: "/transactions", transactionIds: ["t1"], accountId: "a1", instrumentId: "i1" }))).toEqual({
      to: "/transactions",
      state: { ids: ["t1"], title: "Sample Mills: sold more than the ledger holds" },
    });
    expect(issueLanding(issue({ kind: "unmatched_income", route: "/transactions", accountId: "a1" }))).toEqual({ to: "/transactions", state: { accountId: "a1" } });
    expect(issueLanding(issue({ kind: "ledger_warning", route: "/transactions", instrumentId: "i1" }))).toEqual({ to: "/transactions", state: { instrumentId: "i1" } });
    expect(issueLanding(issue({ kind: "ledger_warning", route: "/transactions", transactionIds: [], accountId: "a1" }))).toEqual({ to: "/transactions", state: { accountId: "a1" } });
  });

  it("an item about an account's line on Reconcile itself stays on the page, at that line", () => {
    expect(issueLanding(issue({ kind: "stale_checkpoint", route: "/reconcile", accountId: "a1" }))).toEqual({ here: "a1" });
  });
});

describe("where a To settle item's button leads", () => {
  it("Import keeps the account the item is about", () => {
    expect(itemLanding(item({ accountId: "a 1" }))).toEqual({ to: "/import?account=a%201" });
    expect(itemLanding(item({}))).toEqual({ to: "/import" });
    // an item about a holding has no account to choose
    expect(itemLanding(item({ instrumentId: "i1" }))).toEqual({ to: "/import" });
  });

  it("any other page is opened on the account or the holding", () => {
    expect(itemLanding(item({ route: "/accounts", accountId: "a1" }))).toEqual({ to: "/accounts", state: { focus: "a1" } });
    expect(itemLanding(item({ route: "/market", instrumentId: "i1" }))).toEqual({ to: "/market", state: { focus: "i1" } });
    expect(itemLanding(item({ route: "/fixed-income", instrumentId: "i1" }))).toEqual({ to: "/fixed-income", state: { focus: "i1" } });
    expect(itemLanding(item({ route: "/transfers" }))).toEqual({ to: "/transfers" });
  });

  it("a route that says more of itself is taken as it is", () => {
    expect(itemLanding(item({ route: "/instruments", routeSearch: "?events=i1", instrumentId: "i1" }))).toEqual({ to: "/instruments?events=i1" });
  });
});
