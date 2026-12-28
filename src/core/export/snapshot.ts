// The holdings snapshot both report exports are built from: every valued position on a date,
// classified and weighted. Pure TS: no Tauri/DOM.

import type { Db } from "@/core/db/drizzle";
import type { Account, Instrument } from "@/core/db/schema";
import { netWorthAt, type NetWorthPoint } from "@/core/engine/networth";
import type { ValuedPosition } from "@/core/engine/valuation";
import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { AccountStatus, Geography } from "@/core/model/enums";
import { ACCOUNT_TYPE_KEYS, ASSET_CLASS_KEYS, INSTRUMENT_KIND_KEYS } from "@/core/model/labelKeys";
import { describeLedgerWarning } from "@/core/reconcile";
import { loadEngineInput } from "@/core/reconcile/load";
import { t, type StringKey } from "@/strings";

// What an export shows for a stored value: the same texts the pages show (app.labels), never the stored code. A value with no
// label (one a later version stores) is shown as it is.
const GEOGRAPHY_KEYS: Record<Geography, StringKey> = {
  india: "app.labels.geography.india",
  us: "app.labels.geography.us",
  singapore: "app.labels.geography.singapore",
  global: "app.labels.geography.global",
};
const ACCOUNT_STATUS_KEYS: Record<AccountStatus, StringKey> = {
  active: "app.labels.accountStatus.active",
  dormant: "app.labels.accountStatus.dormant",
  closed: "app.labels.accountStatus.closed",
};
const labelFrom = (keys: Readonly<Partial<Record<string, StringKey>>>) => (value: string): string => (Object.hasOwn(keys, value) ? t(keys[value]!) : value);
export const assetClassLabel = labelFrom(ASSET_CLASS_KEYS);
export const geographyLabel = labelFrom(GEOGRAPHY_KEYS);
export const kindLabel = labelFrom(INSTRUMENT_KIND_KEYS);
export const accountTypeLabel = labelFrom(ACCOUNT_TYPE_KEYS);
export const accountStatusLabel = labelFrom(ACCOUNT_STATUS_KEYS);

export interface HoldingRow {
  account: Account | undefined;
  accountId: string;
  instrument: Instrument | undefined;
  instrumentId: string;
  quantity: Dec;
  currency: string;
  priceNative: Dec | null;
  /** costInr / quantity; null when any open lot lacks an FX rate. */
  avgCostInr: Dec | null;
  costInr: Dec | null;
  valueInr: Dec | null;
  unrealisedInr: Dec | null;
  /** Share of total positive holdings value, in percent (0..100); null when unpriced. */
  weightPct: Dec | null;
  valued: ValuedPosition;
}

export interface AccountRow {
  account: Account;
  /** Cash balance per currency, plus account-level valuation rows. */
  balances: { currency: string; native: Dec; valueInr: Dec | null; kind: "cash" | "valuation" }[];
  totalInr: Dec | null;
}

export interface Snapshot {
  asOf: IsoDate;
  point: NetWorthPoint;
  holdings: HoldingRow[];
  accounts: AccountRow[];
  /** Sum of positive holding values; the denominator for weights. */
  holdingsTotalInr: Dec;
  /** What the ledger could not count as written, in names (never a row's or an account's id), each with what to do about it. */
  warnings: string[];
}

export async function buildSnapshot(db: Db, asOf: IsoDate): Promise<Snapshot> {
  const input = await loadEngineInput(db);
  const { point, valued, warnings } = netWorthAt(input, asOf);
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  const instrumentById = new Map(input.instruments.map((i) => [i.id, i]));

  const holdingsRaw = valued.filter((v) => v.position.instrumentId !== null && !v.accountLevel);
  let holdingsTotalInr = ZERO;
  for (const v of holdingsRaw) if (v.valueInr !== null && v.valueInr.gt(0)) holdingsTotalInr = holdingsTotalInr.plus(v.valueInr);

  const holdings: HoldingRow[] = holdingsRaw.map((v) => {
    const pos = v.position;
    const costInr = pos.costInr;
    const valueInr = v.valueInr;
    return {
      account: accountById.get(pos.accountId),
      accountId: pos.accountId,
      instrument: instrumentById.get(pos.instrumentId!),
      instrumentId: pos.instrumentId!,
      quantity: pos.quantity,
      currency: v.currency,
      priceNative: v.priceNative,
      avgCostInr: costInr !== null && !pos.quantity.isZero() ? costInr.div(pos.quantity) : null,
      costInr,
      valueInr,
      unrealisedInr: valueInr !== null && costInr !== null ? valueInr.minus(costInr) : null,
      weightPct: valueInr !== null && !holdingsTotalInr.isZero() ? valueInr.div(holdingsTotalInr).times(100) : null,
      valued: v,
    };
  });
  holdings.sort((a, b) => {
    const av = a.valueInr ?? ZERO;
    const bv = b.valueInr ?? ZERO;
    return bv.comparedTo(av) || (a.instrument?.name ?? "").localeCompare(b.instrument?.name ?? "");
  });

  const accountRows = new Map<string, AccountRow>();
  for (const a of input.accounts) accountRows.set(a.id, { account: a, balances: [], totalInr: ZERO });
  for (const v of valued) {
    if (v.position.instrumentId !== null && !v.accountLevel) continue;
    const row = accountRows.get(v.position.accountId);
    if (!row) continue;
    row.balances.push({ currency: v.currency, native: v.valueNative ?? v.position.quantity, valueInr: v.valueInr, kind: v.accountLevel ? "valuation" : "cash" });
    row.totalInr = row.totalInr === null || v.valueInr === null ? null : row.totalInr.plus(v.valueInr);
  }
  // Holdings count towards the account total too, so the Accounts sheet reconciles with net worth by account.
  for (const h of holdings) {
    const row = accountRows.get(h.accountId);
    if (!row) continue;
    row.totalInr = row.totalInr === null || h.valueInr === null ? null : row.totalInr.plus(h.valueInr);
  }

  return { asOf, point, holdings, accounts: [...accountRows.values()], holdingsTotalInr, warnings: warnings.map((w) => describeLedgerWarning(w, instrumentById, accountById).detail) };
}
