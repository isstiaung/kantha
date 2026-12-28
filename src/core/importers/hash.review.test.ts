// Review: what the dedupe identity is made of. Synthetic data only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hashRows, partitionByHash } from "./hash";
import { parseFile } from "./generic/parseFile";
import { applyMapping, suggestMapping } from "./generic/mapping";
import { axisRelationship } from "./axis/relationship";
import { matchBuiltinPreset, toColumnMapping } from "./presets/builtin";

describe("dedupe identity is the statement's facts, not the app's classification of them", () => {
  it("re-importing the same statement after a type rule changed (app update, edited preset) maps onto the same rows", async () => {
    const csv = "Date,Narration,Withdrawal,Deposit,Balance\n01/04/2024,NEFT SAMPLE EMPLOYER SALARY,,50000.00,60000.00\n02/04/2024,UPI SAMPLE SHOP,250.00,,59750.00\n";
    const g = parseFile(new TextEncoder().encode(csv), "s.csv");
    const base = suggestMapping(g, { accountType: "bank", currency: "INR" });
    const before = applyMapping(g, base, { accountType: "bank" }).rows;
    // the same file, now with a rule that names the salary credit (or any rule an update adds)
    const after = applyMapping(g, { ...base, typeRules: [{ pattern: "SALARY", type: "INTEREST", direction: "credit" }] }, { accountType: "bank" }).rows;
    const existing = new Set(await hashRows("generic", "acct-1", before));
    const { fresh } = partitionByHash(after, await hashRows("generic", "acct-1", after), existing);
    // today the salary row comes back "new" and is inserted a second time
    expect(fresh).toHaveLength(0);
  });

  it("the Axis XLS read by its bespoke parser and by the column mapper with the same preset dedupes against itself", async () => {
    const bytes = new Uint8Array(readFileSync(join(process.cwd(), "fixtures", "presets", "axis_savings.csv")));
    const g = parseFile(bytes, "axis_savings.csv");
    const viaParser = (await axisRelationship.parse({ filename: "axis_savings.csv", bytes, grid: g }, { accountCurrency: "INR" })).rows;
    const preset = matchBuiltinPreset(g, { accountType: "bank" })!;
    const viaMapper = applyMapping(g, toColumnMapping(preset, g, "INR"), { accountType: "bank" }).rows;
    expect(viaMapper.length).toBe(viaParser.length);
    // ImportPage hashes with parser.id for the first and "generic" for the second (a saved preset skips detection)
    const existing = new Set(await hashRows("axis_relationship", "acct-1", viaParser));
    const { fresh } = partitionByHash(viaMapper, await hashRows("generic", "acct-1", viaMapper), existing);
    expect(fresh).toHaveLength(0);
  });
});
