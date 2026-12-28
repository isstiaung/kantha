// A manual price can be taken back (UI audit U14), as a decision that replays after Start over. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import * as repo from "@/core/repo";
import { createFixedIncomeHolding } from "@/core/fixedincome/book";
import type { FixedIncomeTerms } from "@/core/fixedincome";
import { getMarketSettings } from "@/core/market/refresh";
import { D } from "@/core/model/decimal";
import { fmtDateTime } from "@/ui/format";

describe("removing a manual price", () => {
  it("removes that day's manual price only, never a feed's, and the removal replays", async () => {
    const one = await testDb();
    const gold = await perform(one.db, "instrument.create", { kind: "gold_physical", name: "Gold coins", currency: "INR", assetClass: "gold", geography: "india" });
    await perform(one.db, "price.manual.add", { instrumentId: gold.id, date: "2025-01-10", price: "7000", currency: "INR" });
    await perform(one.db, "price.manual.add", { instrumentId: gold.id, date: "2025-02-10", price: "7100", currency: "INR" });
    // a feed's price on another day is not the user's to take back here
    await repo.upsertPrices(one.db, [{ instrumentId: gold.id, date: "2025-03-10", price: (await import("@/core/model/decimal")).D("7200"), currency: "INR", source: "gold" }]);
    await perform(one.db, "price.manual.remove", { instrumentId: gold.id, date: "2025-01-10" });
    await perform(one.db, "price.manual.remove", { instrumentId: gold.id, date: "2025-03-10" });
    const left = (await repo.pricesFor(one.db, gold.id)).map((p) => [p.date, p.price.toFixed(), p.source]);
    expect(left).toEqual([
      ["2025-03-10", "7200", "gold"],
      ["2025-02-10", "7100", "manual"],
    ]);

    const two = await testDb();
    const r = await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    expect(r.failed).toBe(0);
    const [g] = await repo.listInstruments(two.db);
    expect((await repo.pricesFor(two.db, g!.id)).map((p) => [p.date, p.source])).toEqual([["2025-02-10", "manual"]]);
    one.close();
    two.close();
  });
});

describe("import times", () => {
  it("a stored UTC time reads in this computer's own time zone", () => {
    const at = "2026-12-20T20:15:00.000Z";
    const local = new Date(at);
    const p = (n: number) => String(n).padStart(2, "0");
    const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][local.getMonth()];
    expect(fmtDateTime(at)).toBe(`${local.getDate()} ${month} ${local.getFullYear()}, ${p(local.getHours())}:${p(local.getMinutes())}`);
    // in India (UTC+5:30) this is 01:45 the next morning, never the UTC clock's 20:15
    if (local.getTimezoneOffset() === -330) expect(fmtDateTime(at)).toBe("21 Dec 2026, 01:45");
    expect(fmtDateTime("2026-12-20")).toBe("20 Dec 2026");
    expect(fmtDateTime("")).toBe("—");
  });
});

describe("a removed manual price's day is given back (review 4, P2)", () => {
  const sharesIn = async (db: Awaited<ReturnType<typeof testDb>>["db"]) => perform(db, "instrument.create", { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });

  it("a feed is asked again from the earliest removed day, whatever order the removals came in", async () => {
    for (const order of [["2024-01-03", "2024-02-05"], ["2024-02-05", "2024-01-03"]]) {
      const { db, close } = await testDb();
      const eq = await sharesIn(db);
      for (const d of order) await perform(db, "price.manual.add", { instrumentId: eq.id, date: d, price: "100", currency: "INR" });
      for (const d of order) await perform(db, "price.manual.remove", { instrumentId: eq.id, date: d });
      expect((await getMarketSettings(db)).incompleteHistory).toEqual({ [eq.id]: "2024-01-03" });
      close();
    }
  });

  it("a removal of a day with no manual price, or of an instrument without a feed, asks nothing of the refresh", async () => {
    const { db, close } = await testDb();
    const eq = await sharesIn(db);
    await perform(db, "price.manual.remove", { instrumentId: eq.id, date: "2024-01-03" });
    const house = await perform(db, "instrument.create", { kind: "real_estate", name: "Sample house", currency: "INR", assetClass: "real_estate", geography: "india", priceSource: "manual" });
    await perform(db, "price.manual.add", { instrumentId: house.id, date: "2024-01-03", price: "6000000", currency: "INR" });
    await perform(db, "price.manual.remove", { instrumentId: house.id, date: "2024-01-03" });
    expect((await getMarketSettings(db)).incompleteHistory ?? {}).toEqual({});
    close();
  });

  it("a deposit's accrual price is written again on that day", async () => {
    const { db, close } = await testDb();
    const acc = await repo.createAccount(db, { name: "FDs", institution: "Sample FD Platform", type: "fd_platform", currency: "INR", country: "IN", status: "active" });
    const terms: FixedIncomeTerms = { kind: "fd", principal: D(100000), rate: D(8), startDate: "2024-01-15", maturityDate: "2024-07-15", compounding: "quarterly", payout: "cumulative", issuer: "Sample Small Finance Bank" };
    const { instrument } = await createFixedIncomeHolding(db, { accountId: acc.id, name: "SSFB FD 6M", terms, booking: "opening_balance" });
    const on = async () => (await repo.pricesFor(db, instrument.id)).filter((p) => p.date === "2024-03-01").map((p) => [p.price.toFixed(), p.source]);
    const accrued = await on();
    expect(accrued[0]?.[1]).toBe("accrual");
    await perform(db, "price.manual.add", { instrumentId: instrument.id, date: "2024-03-01", price: "1", currency: "INR" });
    expect(await on()).toEqual([["1", "manual"]]);
    // another manual price on the deposit stays: the rebuild does not write over it
    await perform(db, "price.manual.add", { instrumentId: instrument.id, date: "2024-04-01", price: "2", currency: "INR" });
    await perform(db, "price.manual.remove", { instrumentId: instrument.id, date: "2024-03-01" });
    expect(await on()).toEqual(accrued);
    expect((await repo.pricesFor(db, instrument.id)).filter((p) => p.date === "2024-04-01").map((p) => [p.price.toFixed(), p.source])).toEqual([["2", "manual"]]);
    close();
  });
});
