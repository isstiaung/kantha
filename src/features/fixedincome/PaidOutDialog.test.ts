// "It was paid out" under its own save: nothing in it can be clicked, ✕ and Cancel included; once the save failed, it can again.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { Transaction } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import type { SavingDialog } from "@/ui/savingDialog";
import { PaidOutDialog, type MaturedHolding } from "./PaidOutDialog";

vi.mock("@/app/DbProvider", () => ({ useDb: () => ({ db: {} }) }));

const holding: MaturedHolding = { instrumentId: "fd", accountId: "platform" };
function controls(over: Partial<SavingDialog<MaturedHolding>>) {
  const client = new QueryClient();
  const credit = { id: "c", accountId: "bank", tradeDate: "2026-03-09", amount: D(41230), currency: "INR", narration: "NEFT SAMPLE" } as Transaction;
  client.setQueryData(["fixedincome", "paidOut", holding.instrumentId, holding.accountId], [{ credit, off: D(0) }]);
  const dialog: SavingDialog<MaturedHolding> = { target: holding, busy: false, error: null, open: () => {}, close: () => {}, save: () => {}, ...over };
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(PaidOutDialog, { dialog })));
  const all = html.match(/<(?:button|input)\b[^>]*>/g) ?? [];
  return { html, count: all.length, off: all.filter((x) => / disabled=""/.test(x)).length };
}

describe("PaidOutDialog", () => {
  it("cannot be closed, nor another credit chosen, while it saves", () => {
    // ✕, the credit, Cancel, Close the holding
    expect(controls({ busy: true })).toMatchObject({ count: 4, off: 4 });
  });
  it("open, only the save waits for a credit to be chosen; a failed save says why and can be left", () => {
    expect(controls({})).toMatchObject({ count: 4, off: 1 });
    const failed = controls({ error: new Error("said plainly") });
    expect(failed.off).toBe(1);
    expect(failed.html).toContain("said plainly");
  });
});
