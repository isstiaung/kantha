// Review of property owned in whole or part (adversarial pass 4). Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildAnalytics, returnsReport } from "@/core/analytics";
import { dataHealth, loadEngineInput } from "@/core/reconcile";
import { addProperty } from "@/features/accounts/PropertyDialog";

const house = { name: "Sample row house", sharePct: "50", value: "12000000", valueDate: "2024-08-15", how: "bought", cameOn: "2004-02-20", originalDate: "2004-02-20", originalPrice: "1600000", valueThen: "" } as const;

describe("property owned in whole or part, review", () => {
  it("entering a property's first estimate is not a year's portfolio return (held at its cost until then)", async () => {
    const { db, close } = await testDb();
    await addProperty(db, { ...house });
    const r = returnsReport(buildAnalytics(await loadEngineInput(db)), "2023-08-31", "2024-08-31");
    // one estimate only: nothing is known to have changed in the window, yet the report shows +52,00,000 and a 650% TWR
    expect(r.portfolio.gainInr.toFixed(0)).toBe("0");
    close();
  });

  it("a property with an estimate is not told to import a statement or to add a price feed", async () => {
    const { db, close } = await testDb();
    await addProperty(db, { ...house });
    const kinds = (await dataHealth(db, "2024-08-31")).map((i) => i.kind);
    expect(kinds).not.toContain("no_checkpoint");
    expect(kinds).not.toContain("no_price_source");
    close();
  });
});
