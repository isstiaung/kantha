// Holdings snapshot workbook. SheetJS; numbers are written as spreadsheet numbers,
// which is a display conversion like fmtMoney: nothing is read back into the ledger from here.
// Pure TS: no Tauri/DOM.

import * as XLSX from "xlsx";
import type { Db } from "@/core/db/drizzle";
import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { buildSnapshot, type Snapshot } from "./snapshot";

export const HOLDINGS_SHEETS = ["Holdings", "By asset class", "Accounts"] as const;

type Cell = string | number | null;

function num(v: Dec | null | undefined, dp = 2): number | null {
  return v === null || v === undefined ? null : Number(v.toDecimalPlaces(dp).toFixed());
}

export function holdingsSheetRows(s: Snapshot): Cell[][] {
  const rows: Cell[][] = [["Account", "Instrument", "Kind", "Asset class", "Sub class", "Geography", "Currency", "Quantity", "Price", "Avg cost INR", "Cost INR", "Value INR", "Unrealised INR", "Weight %", "Price date", "Stale"]];
  for (const h of s.holdings) {
    rows.push([
      h.account ? `${h.account.institution} · ${h.account.name}` : h.accountId,
      h.instrument?.name ?? h.instrumentId,
      h.instrument?.kind ?? "",
      h.valued.assetClass,
      h.valued.subClass ?? "",
      h.valued.geography,
      h.currency,
      num(h.quantity, 8),
      num(h.priceNative, 4),
      num(h.avgCostInr),
      num(h.costInr),
      num(h.valueInr),
      num(h.unrealisedInr),
      num(h.weightPct),
      h.valued.priceDate ?? "",
      h.valued.atCost ? "at cost" : h.valued.stale ? "yes" : "",
    ]);
  }
  rows.push([]);
  rows.push(["Total holdings INR", null, null, null, null, null, null, null, null, null, null, num(s.holdingsTotalInr)]);
  return rows;
}

export function assetClassSheetRows(s: Snapshot): Cell[][] {
  const rows: Cell[][] = [["Asset class", "Value INR", "Share of net worth %"]];
  const total = s.point.totalInr;
  const entries = Object.entries(s.point.byAssetClass).sort((a, b) => b[1].comparedTo(a[1]));
  for (const [cls, value] of entries) {
    rows.push([cls, num(value), total.isZero() ? null : num(value.div(total).times(100))]);
  }
  rows.push([]);
  rows.push(["Net worth INR", num(total), 100]);
  rows.push(["Portfolio INR", num(s.point.portfolioInr), null]);
  rows.push(["Liabilities INR", num(s.point.liabilitiesInr), null]);
  if (s.point.unpricedCount > 0) rows.push([`${s.point.unpricedCount} position(s) unpriced: carried at cost where a cost is known, else excluded`]);
  return rows;
}

export function accountsSheetRows(s: Snapshot): Cell[][] {
  const rows: Cell[][] = [["Account", "Institution", "Type", "Status", "Currency", "Cash / valuation (native)", "Cash / valuation INR", "Account total INR (incl. holdings)"]];
  for (const a of s.accounts) {
    if (a.balances.length === 0) {
      rows.push([a.account.name, a.account.institution, a.account.type, a.account.status, a.account.currency, 0, 0, num(a.totalInr)]);
      continue;
    }
    a.balances.forEach((b, i) => {
      rows.push([a.account.name, a.account.institution, a.account.type, a.account.status, b.currency, num(b.native), num(b.valueInr), i === 0 ? num(a.totalInr) : null]);
    });
  }
  return rows;
}

export function snapshotToXlsx(s: Snapshot): Uint8Array {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(holdingsSheetRows(s)), HOLDINGS_SHEETS[0]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(assetClassSheetRows(s)), HOLDINGS_SHEETS[1]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(accountsSheetRows(s)), HOLDINGS_SHEETS[2]);
  wb.Props = { Title: `Holdings as of ${s.asOf}`, CreatedDate: new Date() };
  const out = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  return new Uint8Array(out);
}

export async function holdingsXlsx(db: Db, asOf: IsoDate): Promise<Uint8Array> {
  return snapshotToXlsx(await buildSnapshot(db, asOf));
}
