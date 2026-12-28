// The folder import runs the app's own steps after an import (Confirm all, Create all, Add all) once, after every file is in:
// a deposit found in an early statement is added only once the later statements, which carry its instalments and its
// maturity, are in, and never because another account's statements finished first.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";

const calls: string[] = [];
vi.mock("./afterImport", async (orig) => {
  const real = await orig<typeof import("./afterImport")>();
  return { ...real, afterImport: async (...args: Parameters<typeof real.afterImport>) => (calls.push(args[1].accountId), real.afterImport(...args)) };
});

const FIXTURES = join(process.cwd(), "fixtures");
const read = async (p: string) => new Uint8Array(readFileSync(p));

describe("the app's own steps in a folder import", () => {
  it("run once, after every file of the run is in", async () => {
    const { db } = await testDb();
    const files = ["hdfc/hdfc_savings_like.pdf", "presets/hdfc_savings.csv", "presets/canara_savings.csv"];
    const plan = await planFolder(db, files.map((f) => ({ path: join(FIXTURES, f), relPath: f })), { read, passwords: new RunPasswords(async () => null) });
    expect(plan.lines.filter((l) => l.status === "new")).toHaveLength(3);
    const done: string[] = [];
    const r = await runFolderPlan(db, plan.lines, { read, onLine: (id, s) => s === "done" && done.push(id) });
    expect(r.failed).toEqual([]);
    expect(done).toHaveLength(3);
    expect(calls).toHaveLength(1);
    expect(r.after).toEqual(expect.any(Array));
  }, 60_000);
});
