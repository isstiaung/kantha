// Review 5b: the exchange settlement rule (T+2 before 27 Jan 2023, NSE holidays) is applied to a mutual fund's folio units when a
// side pocket is allotted. Fund units are allotted at the purchase day's NAV: units bought the day before a side pocket are held
// on its day. An earlier version left out only the split day's own purchase. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook, instrumentKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { saveFundEvent } from "./index";

describe("review 5b: side pocket and fund units bought the day before", () => {
  it("units of a fund folio bought on the trading day before the side pocket get side-pocket units", async () => {
    const { db, close } = await testDb();
    const folio = await repo.createAccount(db, { name: "Folios", institution: "Sample Registrar", type: "mf_folio_set", currency: "INR", country: "IN" });
    const fund = await repo.createInstrument(db, { kind: "mf", name: "Acme Short Term Fund", isin: "INF000A01AA1", currency: "INR", assetClass: "debt", geography: "india" });
    const side = await repo.createInstrument(db, { kind: "mf", name: "Acme Short Term Fund Segregated Portfolio 1", isin: "INF000A01SP2", currency: "INR", assetClass: "debt", geography: "india" });
    const buy = (date: string, units: string, amount: string) => repo.createTransaction(db, { accountId: folio.id, instrumentId: fund.id, type: "BUY", tradeDate: date, quantity: D(units), price: D(amount).div(units), amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR" });
    await repo.createTransaction(db, { accountId: folio.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2020-11-03", quantity: null, price: null, amount: D(1120), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Paid from the bank" });
    await buy("2020-11-03", "100", "1000");
    // a Thursday, the day before the side pocket of the Friday
    await buy("2021-09-16", "10", "120");
    await saveFundEvent(db, { kind: "side_pocket", instrumentId: fund.id, accountId: folio.id, date: "2021-09-17", note: null, params: { sideInstrumentId: side.id, units: null, navSide: "0", navTotal: "10.5" } });
    const s = buildPositionBook(await repo.allTransactions(db)).get(instrumentKey(folio.id, side.id));
    expect(s?.quantity.toFixed()).toBe("110");
    close();
  });
});
