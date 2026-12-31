// The Accounts page and its forms with property in the app: its own button beside "+ Account", its own button on its row, and
// no place for it on the form for any other account, which says where it is added.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { AccountForm } from "@/features/accounts/AccountForm";
import { AccountsPage } from "@/features/accounts/AccountsPage";
import { addProperty, PropertyUpdateForm } from "./PropertyDialog";

vi.mock("@/app/DbProvider", () => ({ useDb: () => ({ db: {} }) }));

async function pages(db: Db) {
  const client = new QueryClient();
  const input = await loadEngineInput(db);
  client.setQueryData(["accounts"], input.accounts);
  client.setQueryData(["instruments"], input.instruments);
  client.setQueryData(["engineInput"], input);
  client.setQueryData(["settings"], await repo.getAppSettings(db));
  return { input, html: (el: ReactElement) => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, el))) };
}
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
const form = { onSubmit: () => undefined, onCancel: () => undefined };
const HINT = "A property is added with + Property, which records its value and your share.";

describe("property on the Accounts page", () => {
  it("has a button of its own, and one on its row for its value and share", async () => {
    const { db, close } = await testDb();
    await repo.createAccount(db, { institution: "Sample Broker", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    await addProperty(db, { name: "Sample flat", sharePct: "25", value: "4800000", valueDate: "2025-01-01", how: "bought", cameOn: "2020-01-01", originalDate: "", originalPrice: "", valueThen: "" });
    const { html, input } = await pages(db);
    const page = html(createElement(AccountsPage));
    expect(buttons(page).filter((b) => b?.startsWith("+"))).toEqual(["+ Property", "+ Account"]);
    expect(buttons(page).filter((b) => b === "Value and share…")).toHaveLength(1);
    const property = input.accounts.find((a) => a.type === "property")!;
    expect(html(createElement(PropertyUpdateForm, { account: property, rows: input.transactions, dialog: { busy: false, error: null, close: () => undefined, save: () => undefined } }))).toContain('value="25"');
    close();
  });

  it("is not offered by the form for any other account, and stays what it is on its own", async () => {
    const { db, close } = await testDb();
    await addProperty(db, { name: "Sample flat", sharePct: "100", value: "", valueDate: "", how: "bought", cameOn: "", originalDate: "", originalPrice: "", valueThen: "" });
    const { html, input } = await pages(db);
    const other = html(createElement(AccountForm, form));
    expect(other).not.toContain('value="property"');
    expect(other).toContain(HINT);
    const own = html(createElement(AccountForm, { ...form, initial: input.accounts[0]! }));
    expect(own).toContain('<option value="property" selected="">Property</option>');
    expect(own).not.toContain(HINT);
    close();
  });
});
