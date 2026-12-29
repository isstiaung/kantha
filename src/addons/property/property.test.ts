// A property owned in whole or part: its own account, a holding whose units are the user's share, the whole property's
// value as dated estimates. Net worth counts share × the latest estimate; the history is optional; it replays. Synthetic data.
import { describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import { netWorthAt } from "@/core/engine/networth";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { sourceForAccount } from "@/core/settle/catalogue";
import { addProperty, changePropertyShare, propertyShareRow } from "./PropertyDialog";
import { dataHealth } from "@/core/reconcile";
import { longTermMonths } from "@/core/analytics/realised";
import { loadSetup, parseSetup, serialiseSetup } from "@/core/decisions/file";
import { perform } from "@/core/decisions/journal";
import { ACCOUNT_TYPES, ASSET_CLASSES, INSTRUMENT_KINDS } from "@/core/model/enums";
import { STACK_ORDER } from "@/features/dashboard/palette";
import { ACCOUNT_TYPE_LABELS, ASSET_CLASS_LABELS, KIND_LABELS } from "@/ui/labels";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const worth = async (db: Db, on: string) => {
  const { valued } = netWorthAt(await loadEngineInput(db), on);
  return valued.filter((v) => v.assetClass === "real_estate").reduce((s, v) => (v.valueInr ? s + Number(v.valueInr.toFixed(2)) : s), 0);
};

describe("a property owned in part", () => {
  it("counts the share of the latest estimate; a later estimate and a new share follow; it replays", async () => {
    const one = await testDb();
    await addProperty(one.db, { name: "Sample flat", sharePct: "25", value: "4800000", valueDate: "2023-04-10", how: "inherited", cameOn: "2019-03-15", originalDate: "1996-05-20", originalPrice: "1200000", valueThen: "" });
    expect(await worth(one.db, "2023-05-31")).toBe(1_200_000);
    const account = (await repo.listAccounts(one.db)).find((a) => a.institution === "Property")!;
    const row = (await propertyShareRow(one.db, account.id))!;
    // held from the original purchase for the holding period; the share of the previous owner's cost
    expect([row.quantity!.toFixed(), row.amount.toFixed(), (row.raw as Record<string, unknown>).acquiredDate]).toEqual(["0.25", "300000", "1996-05-20"]);
    // a new estimate a year later, and a larger share
    const instrumentId = row.instrumentId!;
    await perform(one.db, "price.manual.add", { instrumentId, date: "2024-04-15", price: "6000000", currency: "INR" });
    await perform(one.db, "txn.update", { id: row.id, patch: { quantity: (await import("@/core/model/decimal")).D("0.3"), amount: (await import("@/core/model/decimal")).D("360000") } });
    expect(await worth(one.db, "2024-04-30")).toBe(1_800_000);
    // the estimate stands for a year without going stale
    const { valued } = netWorthAt(await loadEngineInput(one.db), "2025-02-28");
    expect(valued.find((v) => v.assetClass === "real_estate")!.stale).toBe(false);
    // replays after Start over
    const two = await testDb();
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    expect(await worth(two.db, "2024-04-30")).toBe(1_800_000);
    one.close();
    two.close();
  });

  it("needs only a share: no estimate yet is counted at what it cost; the property is not a gold source", async () => {
    const { db, close } = await testDb();
    await addProperty(db, { name: "Plot", sharePct: "100", value: "", valueDate: "", how: "bought", cameOn: "", originalDate: "", originalPrice: "", valueThen: "" });
    expect(await worth(db, "2026-11-29")).toBe(0);
    const account = (await repo.listAccounts(db)).find((a) => a.institution === "Property")!;
    expect(account.type).toBe("property");
    expect(sourceForAccount(account)?.accountType ?? null).not.toBe("physical");
    await expect(addProperty(db, { name: "Bad", sharePct: "150", value: "", valueDate: "", how: "bought", cameOn: "", originalDate: "", originalPrice: "", valueThen: "" })).rejects.toThrow(/share/);
    close();
  });

  it("a share that changed on a date keeps the old share before it; a correction rewrites it; both replay", async () => {
    const one = await testDb();
    await addProperty(one.db, { name: "Sample shop", sharePct: "50", value: "6000000", valueDate: "2025-01-01", how: "bought", cameOn: "2004-02-10", originalDate: "", originalPrice: "", valueThen: "" });
    const account = (await repo.listAccounts(one.db)).find((a) => a.type === "property")!;
    await changePropertyShare(one.db, account.id, { sharePct: "75", how: "changed", date: "2025-08-12", amount: "" });
    expect(await worth(one.db, "2025-08-11")).toBe(3_000_000);
    expect(await worth(one.db, "2025-08-12")).toBe(4_500_000);
    // a change before the share came is refused
    await expect(changePropertyShare(one.db, account.id, { sharePct: "45", how: "changed", date: "2003-01-01", amount: "" })).rejects.toThrow(/came to you/);
    // the first share was wrong: three fifths, not a half; what was added to it later (a quarter) stays
    await changePropertyShare(one.db, account.id, { sharePct: "85", how: "correct", date: "", amount: "" });
    expect(await worth(one.db, "2025-08-11")).toBeCloseTo(3_600_000, 0);
    const two = await testDb();
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    expect(await worth(two.db, "2025-08-12")).toBeCloseTo(5_100_000, 0);
    one.close();
    two.close();
  });

  it("the health check asks for an estimate, not a feed or a statement; long-term after 24 months", async () => {
    const { db, close } = await testDb();
    await addProperty(db, { name: "Plot", sharePct: "100", value: "", valueDate: "", how: "bought", cameOn: "2020-01-01", originalDate: "", originalPrice: "500000", valueThen: "" });
    const issues = await dataHealth(db, "2026-11-29");
    expect(issues.map((i) => i.kind).filter((k) => k === "no_checkpoint" || k === "no_price_source")).toEqual([]);
    expect(issues.find((i) => i.kind === "no_price")?.title).toMatch(/no estimate/);
    expect(longTermMonths("real_estate")).toBe(24);
    close();
  });

  it("with its value when it came, past years count that value growing to today's estimate, not today's value all along", async () => {
    const { db, close } = await testDb();
    await addProperty(db, { name: "Sample plot", sharePct: "20", value: "8000000", valueDate: "2020-04-01", how: "bought", cameOn: "2010-04-01", originalDate: "", originalPrice: "", valueThen: "2000000" });
    expect(await worth(db, "2010-04-01")).toBe(400_000);
    // halfway in time, halfway in the steady rate: 2,000,000 × 4^0.5 = 4,000,000 for the whole, a fifth of it
    expect(await worth(db, "2015-04-01")).toBeCloseTo(800_000, -3);
    expect(await worth(db, "2020-04-01")).toBe(1_600_000);
    expect(await worth(db, "2021-04-01")).toBe(1_600_000);
    close();
  });
});

describe("property as an add-on that ships with the app", () => {
  it("its kinds stand in their places in the lists the pages show", () => {
    const among = <T>(list: readonly T[], some: readonly T[]) => list.filter((x) => some.includes(x));
    expect(among(ACCOUNT_TYPES, ["bank", "physical", "property"])).toEqual(["bank", "physical", "property"]);
    expect(among(INSTRUMENT_KINDS, ["gold_physical", "real_estate", "nps_scheme"])).toEqual(["gold_physical", "real_estate", "nps_scheme"]);
    for (const list of [ASSET_CLASSES, STACK_ORDER]) expect(among(list, ["gold", "real_estate", "cash"])).toEqual(["gold", "real_estate", "cash"]);
    expect([ACCOUNT_TYPE_LABELS.property, KIND_LABELS.real_estate, ASSET_CLASS_LABELS.real_estate]).toEqual(["Property", "Property", "Real estate"]);
  });

  it("data with a property, opened in a copy of the app without the add-on: the data is told apart, and its setup file is refused whole", async () => {
    const { db, exec, close } = await testDb();
    await addProperty(db, { name: "Sample flat", sharePct: "50", value: "6000000", valueDate: "2025-01-01", how: "bought", cameOn: "", originalDate: "", originalPrice: "", valueThen: "" });
    const setup = await serialiseSetup(db);
    // the app's modules loaded again, and no add-on put into them
    vi.resetModules();
    const known = await import("@/core/model/known");
    const { parseSetup: parseWithout } = await import("@/core/decisions/file");
    expect(await known.unknownKinds(exec)).toEqual(["property", "real_estate"]);
    expect(() => parseWithout(setup)).toThrow(known.AddOnMissing);
    expect(() => parseWithout(setup)).toThrow(/made with an add-on that this copy of the app does not have \(it holds: property, real_estate\)/);
    close();
  });
});
