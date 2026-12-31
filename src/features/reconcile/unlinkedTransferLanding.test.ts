// An unlinked transfer leads to Transfers, where no list may have it: the page then says so (`askedAndNotListed`). Invented data.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { dataHealth } from "@/core/reconcile";
import { suggestMirrors, suggestTransfers, unplacedTransfers } from "@/core/transfers";
import { askedAndNotListed, TRANSFER_SECTIONS } from "@/features/transfers/sections";
import { issueLanding } from "./landing";

let db: Db;
let close: () => void;
beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

describe("an unlinked transfer's link to Transfers", () => {
  it("is said to be in none of the page's lists when its other side is nowhere, and is led to as a transaction", async () => {
    const alpha = await repo.createAccount(db, { name: "Savings", institution: "Alpha Bank", type: "bank", currency: "INR", country: "IN" });
    const beta = await repo.createAccount(db, { name: "Savings", institution: "Beta Bank", type: "bank", currency: "INR", country: "IN" });
    const row = (accountId: string, type: "DEPOSIT" | "WITHDRAWAL", tradeDate: string, amount: number, narration: string) =>
      repo.createTransaction(db, { accountId, type, tradeDate, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration });
    // Beta's statement covers the days around the transfer and shows no such credit
    await row(beta.id, "DEPOSIT", "2025-01-02", 1200, "INTEREST");
    await row(beta.id, "WITHDRAWAL", "2025-01-20", 300, "UPI SAMPLE TEA STALL");
    await repo.addCheckpoint(db, { accountId: beta.id, date: "2025-01-31", kind: "balance", value: D(900), currency: "INR", source: "generic" });
    const leg = await row(alpha.id, "WITHDRAWAL", "2025-01-10", 250000, "NEFT TO BETA BANK SAVINGS OWN ACCOUNT");

    const issue = (await dataHealth(db, "2025-02-01")).find((i) => i.kind === "unmatched_transfer" && i.transactionId === leg.id);
    expect(issue, "the leg is listed as an unlinked transfer").toBeDefined();
    const landing = issueLanding(issue!);
    expect(landing).toEqual({ to: "/transfers", state: { focus: leg.id } });

    // every row the Transfers page gives a `focus.row` to
    const drawn = new Set<string>();
    for (const s of await suggestTransfers(db, { maxDays: 3, fxTolerancePct: 1.5 })) for (const id of [s.from.id, s.to.id]) drawn.add(id);
    for (const m of await suggestMirrors(db, { maxDays: 3, fxTolerancePct: 1.5 })) drawn.add(m.leg.id);
    for (const u of await unplacedTransfers(db, { maxDays: 3, fxTolerancePct: 1.5 })) drawn.add(u.leg.id);
    // the other account's statement shows no such credit: no list has the row, so the page says so and leads to the row itself
    expect(drawn.has(leg.id)).toBe(false);
    expect(askedAndNotListed(leg.id, drawn)).toBe(leg.id);
    expect(askedAndNotListed(leg.id, [...drawn, leg.id])).toBeNull();
    expect(askedAndNotListed(TRANSFER_SECTIONS.doubtful, drawn)).toBeNull();
    expect(askedAndNotListed(null, drawn)).toBeNull();
  });
});
