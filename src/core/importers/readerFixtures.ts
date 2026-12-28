// Test helpers shared by the bespoke-parser tests.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CanonicalRow } from "@/core/importers/types";
import type { ParseInput } from "./bespoke/types";

export function fixtureInput(area: "fixedincome" | "retirement" | "cards", name: string): ParseInput {
  const bytes = new Uint8Array(readFileSync(join(process.cwd(), "fixtures", area, name)));
  return { filename: name, bytes };
}

/** Compact, order-stable view of a row for golden assertions. */
export function brief(r: CanonicalRow) {
  return {
    date: r.tradeDate,
    type: r.type,
    sym: r.instrumentRef?.symbol ?? null,
    qty: r.quantity?.toFixed() ?? null,
    price: r.price?.toFixed() ?? null,
    amount: r.amount.toFixed(),
    fees: r.fees.toFixed(),
    taxes: r.taxes.toFixed(),
    ccy: r.currency,
    at: r.tradeAt ?? null,
  };
}
