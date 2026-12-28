// A statement downloaded again has other bytes (a regenerated workbook; a tradebook for the current year, longer by a few
// trades). A decision that required the first download applies once a file of the same source and account covers what that one
// covered: its printed period, else the dates of its rows. A setup saved from decisions loaded off an older setup file names
// what each file was from its import. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { commitImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildSetup, loadSetup, parseSetup, serialiseSetup } from "./file";
import { perform, setupStatus } from "./journal";

const BROKER: repo.AccountInput = { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" };
const shaOf = (c: string) => c.repeat(64);
type Db = Awaited<ReturnType<typeof testDb>>["db"];

/** A tradebook-like file: rows on these dates, no printed period (as a tradebook prints none). */
async function tradebook(db: Db, accountId: string, sha: string, dates: string[], params: Record<string, unknown> = {}) {
  const fresh: HashedRow[] = dates.map((d, i) => ({ row: { tradeDate: d, type: "DEPOSIT", amount: D(100 + i), fees: ZERO, taxes: ZERO, currency: "INR", narration: `row ${d}`, rowIndex: i, raw: {} }, hash: `${sha}-${d}` }));
  await commitImport(db, { source: "sample_tradebook", accountId, currency: "INR", filename: `tradebook-${sha.slice(0, 1)}.csv`, sha256: sha, storedPath: null, params, fresh, checkpoint: null });
}

describe("a statement downloaded again", () => {
  it("a decision made on the first download applies once a later download covers its dates", async () => {
    const one = await testDb();
    const a = await perform(one.db, "account.create", BROKER);
    await tradebook(one.db, a.id, shaOf("a"), ["2026-07-15", "2026-10-14"]);
    await perform(one.db, "txn.create", { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2026-10-25", quantity: null, price: null, amount: D(50), fees: ZERO, taxes: ZERO, currency: "INR", narration: "by hand" });
    const setup = parseSetup(await serialiseSetup(one.db));
    // the second download, ten days later, holds one more trade: other bytes
    const two = await testDb();
    await loadSetup(two.db, setup);
    const b = (await repo.listAccounts(two.db))[0]!;
    await tradebook(two.db, b.id, shaOf("b"), ["2026-07-15", "2026-10-14", "2026-10-28"], { span: { from: "2026-07-15", to: "2026-10-28" } });
    const { afterImportCommitted } = await import("./journal");
    await afterImportCommitted(two.db);
    const status = await setupStatus(two.db);
    expect({ waiting: status.waiting, failed: status.failed }).toEqual({ waiting: 0, failed: [] });
    expect((await repo.allTransactions(two.db)).some((t) => t.narration === "by hand")).toBe(true);
    one.close();
    two.close();
  });

  it("a download that misses some of the first one's dates does not count", async () => {
    const one = await testDb();
    const a = await perform(one.db, "account.create", BROKER);
    await tradebook(one.db, a.id, shaOf("a"), ["2026-04-15", "2026-10-14"]);
    await perform(one.db, "txn.create", { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2026-10-25", quantity: null, price: null, amount: D(50), fees: ZERO, taxes: ZERO, currency: "INR", narration: "by hand" });
    const two = await testDb();
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    const b = (await repo.listAccounts(two.db))[0]!;
    await tradebook(two.db, b.id, shaOf("b"), ["2026-07-15", "2026-10-28"], { span: { from: "2026-07-15", to: "2026-10-28" } });
    const { afterImportCommitted } = await import("./journal");
    await afterImportCommitted(two.db);
    expect((await setupStatus(two.db)).waiting).toBe(1);
    one.close();
    two.close();
  });

  it("a setup saved from decisions loaded off an older setup names each file's source, account and dates from its import", async () => {
    const one = await testDb();
    const a = await perform(one.db, "account.create", BROKER);
    await tradebook(one.db, a.id, shaOf("a"), ["2026-07-15", "2026-10-14"]);
    await perform(one.db, "txn.create", { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2026-10-25", quantity: null, price: null, amount: D(50), fees: ZERO, taxes: ZERO, currency: "INR", narration: "by hand" });
    // an older setup file: names only
    const old = parseSetup(await serialiseSetup(one.db));
    const bare = { ...old, files: old.files.map((f) => ({ sha256: f.sha256, filename: f.filename })) };
    // loaded, and the files imported again (the same bytes): the setup saved now
    const two = await testDb();
    await loadSetup(two.db, bare);
    const b = (await repo.listAccounts(two.db))[0]!;
    await tradebook(two.db, b.id, shaOf("a"), ["2026-07-15", "2026-10-14"]);
    const saved = await buildSetup(two.db);
    expect(saved.files.find((f) => f.sha256 === shaOf("a"))).toMatchObject({ source: "sample_tradebook", account: { institution: "Sample Broker", name: "Demat" }, period: { from: "2026-07-15", to: "2026-10-14" } });
    one.close();
    two.close();
  });
});
