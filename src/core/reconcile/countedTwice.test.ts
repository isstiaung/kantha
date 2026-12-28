// A fund bought through a broker's platform is in the broker's account; a fund-folio statement that lists the same purchases
// counts it again. The health list says so, naming both accounts. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { dataHealth } from "./index";

async function world(folioUnits: string, folioDate: string) {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
  const folio = await repo.createAccount(db, { name: "Folios", institution: "Sample RTA", type: "mf_folio_set", currency: "INR", country: "IN" });
  const fund = await repo.createInstrument(db, { kind: "mf", name: "Sample Flexi Cap Fund", isin: "INF000X01022", currency: "INR", assetClass: "equity", geography: "india" });
  const row = { instrumentId: fund.id, type: "BUY" as const, price: D(50), fees: ZERO, taxes: ZERO, currency: "INR", narration: null, importBatchId: null };
  await repo.createTransaction(db, { ...row, accountId: broker.id, tradeDate: "2024-02-05", quantity: D("100.123"), amount: D("5006.15") });
  await repo.createTransaction(db, { ...row, accountId: folio.id, tradeDate: folioDate, quantity: D(folioUnits), amount: D("5006.15") });
  const issues = (await dataHealth(db, "2024-06-30")).filter((i) => i.kind === "counted_twice");
  close();
  return issues;
}

describe("a fund in both a broker account and a folio account", () => {
  it("is flagged when the same purchase is in both", async () => {
    const [issue, ...rest] = await world("100.123", "2024-02-06");
    expect(rest).toEqual([]);
    expect(issue).toMatchObject({ severity: "error" });
    expect(issue!.title).toBe("Sample Flexi Cap Fund is counted twice: 1 purchase (100.123 units) is in both Sample RTA · Folios and Sample Broker · Demat");
  });
  it("is not flagged for different units or days far apart", async () => {
    expect(await world("80", "2024-02-06")).toEqual([]);
    expect(await world("100.123", "2024-03-20")).toEqual([]);
  });
});
