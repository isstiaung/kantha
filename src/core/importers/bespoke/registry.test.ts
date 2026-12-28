import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PdfPasswordError } from "../pdf/extract";
import { loadGrid } from "../loadGrid";
import { PARSERS, detectAll, detectParser, parserById } from "./registry";
import { csvToXlsx, fixtureBytes, fixtureJson } from "./testing";

const OWN: [dir: string, file: string, parserId: string][] = [
  ["zerodha", "tradebook_like.csv", "zerodha_tradebook"],
  ["zerodha", "ledger_like.xlsx", "zerodha_ledger"],
  ["zerodha", "coin_like.csv", "zerodha_coin"],
  ["cas", "cams_cas_like.pdf", "cams_cas"],
  ["cas", "nsdl_cas_like.pdf", "nsdl_cdsl_cas"],
  ["indmoney", "us_stocks_like.csv", "indmoney_us_stocks"],
  ["equitylist", "grants_like.csv", "equitylist_grants"],
];

describe("parser registry", () => {
  it("has unique ids and a label for every parser", () => {
    const ids = PARSERS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of PARSERS) {
      expect(p.label.length).toBeGreaterThan(3);
      expect(p.accountTypes.length).toBeGreaterThan(0);
      expect(parserById(p.id)).toBe(p);
    }
  });

  it.each(OWN)("%s/%s is claimed by %s and nobody else", async (dir, file, parserId) => {
    const input = { filename: file, bytes: fixtureBytes(dir, file) };
    const all = await detectAll(input);
    expect(all.map((d) => d.parser.id)).toEqual([parserId]);
    expect(all[0]!.confidence).toBeGreaterThanOrEqual(0.8);
    const best = await detectParser(input);
    expect(best?.parser.id).toBe(parserId);
  });

  it("detects the same parser when the UI hands over a pre-loaded grid", async () => {
    const bytes = fixtureBytes("zerodha", "tradebook_like.csv");
    const { grid } = await loadGrid(bytes, "tradebook_like.csv");
    const best = await detectParser({ filename: "tradebook_like.csv", bytes, grid });
    expect(best?.parser.id).toBe("zerodha_tradebook");
  });

  it("detects tabular sources from an XLSX twin of the CSV", async () => {
    for (const [dir, file, parserId] of OWN.filter(([, f]) => f.endsWith(".csv"))) {
      const xlsx = csvToXlsx(fixtureBytes(dir, file));
      const best = await detectParser({ filename: file.replace(/\.csv$/, ".xlsx"), bytes: xlsx });
      expect(best?.parser.id, file).toBe(parserId);
    }
  });

  it("claims none of the generic bank/card fixtures", async () => {
    const dir = join(process.cwd(), "fixtures", "generic");
    for (const f of readdirSync(dir)) {
      const best = await detectParser({ filename: f, bytes: fixtureBytes("generic", f) });
      expect(best, f).toBeNull();
    }
    const hdfc = fixtureBytes("hdfc", "hdfc_savings_like.pdf");
    expect(await detectParser({ filename: "hdfc_savings_like.pdf", bytes: hdfc })).toBeNull();
  });

  it("lets PdfPasswordError propagate for an encrypted CAS, then detects with the password", async () => {
    const { password } = fixtureJson<{ password: string }>("cas", "cams_cas_like.expected.json");
    const bytes = fixtureBytes("cas", "cams_cas_like_encrypted.pdf");
    await expect(detectParser({ filename: "cas.pdf", bytes })).rejects.toBeInstanceOf(PdfPasswordError);
    await expect(detectParser({ filename: "cas.pdf", bytes, password: "wrong" })).rejects.toMatchObject({ reason: "incorrect" });
    const best = await detectParser({ filename: "cas.pdf", bytes, password });
    expect(best?.parser.id).toBe("cams_cas");
  });
});
