// Holdings export workbook. SheetJS; numbers are written as spreadsheet numbers,
// which is a display conversion like fmtMoney: nothing is read back into the ledger from here.
// Pure TS: no Tauri/DOM.

import * as XLSX from "xlsx";
import type { Db } from "@/core/db/drizzle";
import type { ValuedPosition } from "@/core/engine/valuation";
import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { t, type StringKey } from "@/strings";
import { accountStatusLabel, accountTypeLabel, assetClassLabel, buildSnapshot, geographyLabel, kindLabel, type Snapshot } from "./snapshot";

const SHEET_KEYS = ["settings.export.sheets.holdings", "settings.export.sheets.byAssetClass", "settings.export.sheets.accounts"] as const satisfies readonly StringKey[];

/** The workbook's sheet names, in order: read from the catalog each time one is asked for (the language is set after modules load). */
export const HOLDINGS_SHEETS: readonly [string, string, string] = (() => {
  const out: string[] = [];
  SHEET_KEYS.forEach((key, i) => Object.defineProperty(out, i, { enumerable: true, get: () => t(key) }));
  return out as unknown as readonly [string, string, string];
})();

type Cell = string | number | null;

function num(v: Dec | null | undefined, dp = 2): number | null {
  return v === null || v === undefined ? null : Number(v.toDecimalPlaces(dp).toFixed());
}

/** What to know of the figure a holding is counted at: nothing when it is current. */
function valueNote({ valuedBy: by, fxStale }: ValuedPosition): string {
  if (by?.kind === "cost") return t("settings.export.atCost");
  if (by?.kind === "none") return t("settings.export.noPrice");
  if (by?.stale) return by.kind === "valuation" ? t("settings.export.oldValue") : t("settings.export.oldPrice");
  return fxStale ? t("settings.export.oldRate") : "";
}

export function holdingsSheetRows(s: Snapshot): Cell[][] {
  const rows: Cell[][] = [
    [
      t("terms.account"),
      t("terms.instrument"),
      t("settings.export.holdingColumns.kind"),
      t("terms.assetClass"),
      t("settings.export.holdingColumns.subClass"),
      t("settings.export.holdingColumns.geography"),
      t("terms.currency"),
      t("terms.quantity"),
      t("terms.price"),
      t("settings.export.holdingColumns.averageCost"),
      t("settings.export.holdingColumns.cost"),
      t("settings.export.holdingColumns.value"),
      t("settings.export.holdingColumns.gain"),
      t("settings.export.holdingColumns.weight"),
      t("settings.export.holdingColumns.priceDate"),
      t("settings.export.holdingColumns.priceNote"),
    ],
  ];
  for (const h of s.holdings) {
    rows.push([
      h.account ? `${h.account.institution} · ${h.account.name}` : h.accountId,
      h.instrument?.name ?? h.instrumentId,
      h.instrument ? kindLabel(h.instrument.kind) : "",
      assetClassLabel(h.valued.assetClass),
      h.valued.subClass ?? "",
      geographyLabel(h.valued.geography),
      h.currency,
      num(h.quantity, 8),
      num(h.priceNative, 4),
      num(h.avgCostInr),
      num(h.costInr),
      num(h.valueInr),
      num(h.unrealisedInr),
      num(h.weightPct),
      h.valued.valuedBy?.date ?? "",
      valueNote(h.valued),
    ]);
  }
  rows.push([]);
  rows.push([t("settings.export.totalHoldings"), null, null, null, null, null, null, null, null, null, null, num(s.holdingsTotalInr)]);
  return rows;
}

export function assetClassSheetRows(s: Snapshot): Cell[][] {
  const rows: Cell[][] = [[t("terms.assetClass"), t("settings.export.holdingColumns.value"), t("settings.export.shareOfNetWorth")]];
  const total = s.point.totalInr;
  const entries = Object.entries(s.point.byAssetClass).sort((a, b) => b[1].comparedTo(a[1]));
  for (const [cls, value] of entries) {
    rows.push([assetClassLabel(cls), num(value), total.isZero() ? null : num(value.div(total).times(100))]);
  }
  rows.push([]);
  rows.push([t("settings.export.netWorthInr"), num(total), 100]);
  rows.push([t("settings.export.portfolioInr"), num(s.point.portfolioInr), null]);
  rows.push([t("settings.export.liabilitiesInr"), num(s.point.liabilitiesInr), null]);
  if (s.point.unpricedCount > 0) rows.push([t("settings.export.noPriceNote", { count: s.point.unpricedCount })]);
  return rows;
}

export function accountsSheetRows(s: Snapshot): Cell[][] {
  const rows: Cell[][] = [
    [
      t("terms.account"),
      t("terms.institution"),
      t("settings.export.accountColumns.type"),
      t("settings.export.accountColumns.status"),
      t("terms.currency"),
      t("settings.export.accountColumns.cashOrValue"),
      t("settings.export.accountColumns.cashOrValueInr"),
      t("settings.export.accountColumns.total"),
    ],
  ];
  for (const a of s.accounts) {
    if (a.balances.length === 0) {
      rows.push([a.account.name, a.account.institution, accountTypeLabel(a.account.type), accountStatusLabel(a.account.status), a.account.currency, 0, 0, num(a.totalInr)]);
      continue;
    }
    a.balances.forEach((b, i) => {
      rows.push([a.account.name, a.account.institution, accountTypeLabel(a.account.type), accountStatusLabel(a.account.status), b.currency, num(b.native), num(b.valueInr), i === 0 ? num(a.totalInr) : null]);
    });
  }
  return rows;
}

export function snapshotToXlsx(s: Snapshot): Uint8Array {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(holdingsSheetRows(s)), HOLDINGS_SHEETS[0]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(assetClassSheetRows(s)), HOLDINGS_SHEETS[1]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(accountsSheetRows(s)), HOLDINGS_SHEETS[2]);
  wb.Props = { Title: t("settings.export.workbookTitle", { date: s.asOf }), CreatedDate: new Date() };
  const out = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  return new Uint8Array(out);
}

export async function holdingsXlsx(db: Db, asOf: IsoDate): Promise<Uint8Array> {
  return snapshotToXlsx(await buildSnapshot(db, asOf));
}
