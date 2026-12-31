// The Accounts page as another page leads to it and as it leads on: every account's row can be landed on, and its name leads to
// its transactions. Invented accounts.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { AccountsPage } from "./AccountsPage";

vi.mock("@/app/DbProvider", () => ({ useDb: () => ({ db: {} }) }));

describe("the Accounts page", () => {
  it("gives every account a row to land on and a name that leads to its transactions", async () => {
    const { db, close } = await testDb();
    const demat = await repo.createAccount(db, { institution: "Sample Broker", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    const card = await repo.createAccount(db, { institution: "Sample Card Co", name: "Rewards card", type: "credit_card", currency: "INR", country: "IN" });
    const client = new QueryClient();
    const input = await loadEngineInput(db);
    client.setQueryData(["accounts"], input.accounts);
    client.setQueryData(["instruments"], input.instruments);
    client.setQueryData(["engineInput"], input);
    client.setQueryData(["settings"], await repo.getAppSettings(db));
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, { initialEntries: ["/accounts"] }, createElement(AccountsPage))));
    for (const a of [demat, card]) expect(html).toContain(`data-focus-row="${a.id}"`);
    const links = [...html.matchAll(/<a[^>]*href="\/transactions"[^>]*>([^<]*)<\/a>/g)];
    expect(links.map((m) => m[1]).sort()).toEqual(["Demat", "Rewards card"]);
    expect(links.map((m) => /title="([^"]*)"/.exec(m[0])?.[1]).sort()).toEqual(["Sample Broker · Demat: show its transactions", "Sample Card Co · Rewards card: show its transactions"]);
    close();
  });
});
