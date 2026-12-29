// Kinds of account, holding and asset class a set of data may hold that this copy of the app does not know: the data was made
// with an add-on that is not here. So was a row that names a step this copy does not have (importers/accountSteps.ts). Such data is left exactly as it is, and says so (DbProvider, parseSetup, the restore of a backup).

import type { Executor } from "@/core/db/executor";
import { ACCOUNT_STEPS } from "@/core/importers/accountSteps";
import { t } from "@/strings";
import { ACCOUNT_TYPES, ASSET_CLASSES, INSTRUMENT_KINDS } from "./enums";

/** The kinds a database holds that this copy does not know, by the names they are stored under. Reads only. */
export async function unknownKinds(exec: Executor): Promise<string[]> {
  const tables = new Set((await exec.query("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => String(r[0])));
  const stored = async (table: string, column: string) => (tables.has(table) ? (await exec.query(`SELECT DISTINCT ${column} FROM ${table} WHERE ${column} IS NOT NULL`)).map((r) => String(r[0])) : []);
  const targets = tables.has("targets") ? (await exec.query("SELECT key FROM targets WHERE dimension = 'asset_class'")).map((r) => String(r[0])) : [];
  const steps = tables.has("transactions") ? (await exec.query("SELECT DISTINCT json_extract(raw, '$.addOnStep') FROM transactions WHERE raw LIKE '%\"addOnStep\"%' AND json_valid(raw)")).flatMap((r) => (typeof r[0] === "string" ? [r[0]] : [])) : [];
  const lacking = steps.filter((id) => !ACCOUNT_STEPS.some((step) => step.id === id));
  return [...new Set([...notKnown(await stored("accounts", "type"), await stored("instruments", "kind"), [...(await stored("instruments", "asset_class")), ...targets]), ...lacking])].sort();
}

/** The kinds a decision's payload names that this copy does not know: of the accounts, holdings and asset classes in it. */
export function unknownKindsNamed(payload: unknown): string[] {
  const types: string[] = [];
  const kinds: string[] = [];
  const classes: string[] = [];
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (typeof x !== "object" || x === null) return;
    const o = x as Record<string, unknown>;
    // an account names its institution, a holding its ISIN (or that it has none) or its asset class
    if (typeof o.institution === "string" && typeof o.type === "string") types.push(o.type);
    if (("isin" in o || typeof o.assetClass === "string") && typeof o.kind === "string") kinds.push(o.kind);
    if (typeof o.assetClass === "string") classes.push(o.assetClass);
    // an edit holds only what changed, beside the account or holding it is of
    const patch = typeof o.patch === "object" && o.patch !== null ? (o.patch as Record<string, unknown>) : {};
    if ("account" in o && typeof patch.type === "string") types.push(patch.type);
    if ("instrument" in o && typeof patch.kind === "string") kinds.push(patch.kind);
    // targets by asset class
    if (o.dimension === "asset_class" && Array.isArray(o.rows)) for (const r of o.rows as { key?: unknown }[]) if (typeof r?.key === "string") classes.push(r.key);
    Object.values(o).forEach(walk);
  };
  walk(payload);
  return notKnown(types, kinds, classes);
}

function notKnown(types: readonly string[], kinds: readonly string[], classes: readonly string[]): string[] {
  const missing = (stored: readonly string[], known: readonly string[]) => stored.filter((k) => !known.includes(k));
  return [...new Set([...missing(types, ACCOUNT_TYPES), ...missing(kinds, INSTRUMENT_KINDS), ...missing(classes, ASSET_CLASSES)])].sort();
}

/** The data needs an add-on this copy does not have. Nothing was changed. */
export class AddOnMissing extends Error {
  constructor(readonly kinds: readonly string[]) {
    super(t("app.addOn.missing", { kinds: kinds.join(", ") }));
    this.name = "AddOnMissing";
  }
}
