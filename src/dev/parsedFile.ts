// A parser's result saved as JSON for the dev dry runs (Decimals tagged so they come back as Decimals).
import { D, type Dec } from "@/core/model/decimal";
import type { ParseResult } from "@/core/importers";

const isDec = (v: unknown): v is Dec => typeof v === "object" && v !== null && typeof (v as Dec).toFixed === "function" && typeof (v as Dec).isZero === "function";

export function encodeParsed(r: ParseResult): string {
  return JSON.stringify(r, function (this: Record<string, unknown>, k, v) {
    const raw = this[k];
    return isDec(raw) ? { $dec: raw.toFixed() } : v;
  });
}

export function decodeParsed(text: string): ParseResult {
  return JSON.parse(text, (_k, v) => (v && typeof v === "object" && typeof (v as { $dec?: unknown }).$dec === "string" ? D((v as { $dec: string }).$dec) : v)) as ParseResult;
}
