import { describe, expect, it } from "vitest";
import { parseDate } from "../generic/parse";
import { PdfPasswordError } from "../pdf/extract";
import { countBy, fixtureBytes, fixtureJson, sumAmounts } from "../bespoke/testing";
import type { CanonicalRow } from "../types";
import { camsKfintechCas } from "./camsKfintech";

interface ExpTxn {
  date: string;
  description: string;
  amount: string;
  units: string | null;
  nav: string | null;
  balance: string | null;
}
interface Expected {
  password: string;
  periodEnd: string;
  folios: { folio: string; schemes: { isin: string; name: string; amfi: string; registrar: string; closingUnits: string; closingNav: string; valuation: string; txns: ExpTxn[] }[] }[];
}

const expected = fixtureJson<Expected>("cas", "cams_cas_like.expected.json");
const plain = fixtureBytes("cas", "cams_cas_like.pdf");
const encrypted = fixtureBytes("cas", "cams_cas_like_encrypted.pdf");
const parse = (bytes: Uint8Array, password?: string) =>
  camsKfintechCas.parse({ filename: "cas.pdf", bytes, ...(password !== undefined ? { password } : {}) }, { accountCurrency: "INR" });

/**
 * Flatten the fixture in document order as the rows it must become: a stamp-duty line is its purchase's tax, an STT line
 * its redemption's (the amount printed is net of it), and a payout is reported income, not a row.
 */
function expectedRows() {
  const out: (ExpTxn & { folio: string; isin: string; name: string; type: CanonicalRow["type"]; taxes: string; gross: string })[] = [];
  const payouts: (ExpTxn & { isin: string })[] = [];
  for (const f of expected.folios)
    for (const s of f.schemes)
      for (const t of s.txns) {
        if (t.units === null && /Stamp Duty|STT/.test(t.description)) {
          const prev = out[out.length - 1]!;
          prev.taxes = (Number(prev.taxes) + Number(t.amount)).toFixed(2);
          if (prev.type === "SELL") prev.gross = (Number(prev.gross) + Number(t.amount)).toFixed(2);
          continue;
        }
        if (/IDCW/.test(t.description)) {
          payouts.push({ ...t, isin: s.isin });
          continue;
        }
        out.push({ ...t, folio: f.folio, isin: s.isin, name: s.name, type: t.amount.startsWith("-") ? "SELL" : "BUY", taxes: "0.00", gross: t.amount.replace("-", "") });
      }
  return { rows: out, payouts };
}

const iso = (dmy: string) => parseDate(dmy, "DD-MMM-YYYY")!;

describe("cams/kfintech CAS", () => {
  it("reproduces every trade in document order, its charges inside it", async () => {
    const r = await parse(plain);
    expect(r.warnings).toEqual([]);
    const { rows: exp, payouts } = expectedRows();
    expect(r.rows).toHaveLength(exp.length);
    expect(exp.length).toBe(12);
    r.rows.forEach((row, i) => {
      const e = exp[i]!;
      expect(row.tradeDate, `row ${i} date`).toBe(iso(e.date));
      expect(row.type, `row ${i} type (${e.description})`).toBe(e.type);
      expect(row.amount.toFixed(2), `row ${i} amount`).toBe(e.gross);
      expect(row.taxes.toFixed(2), `row ${i} taxes`).toBe(e.taxes);
      expect(row.quantity?.toFixed(3) ?? null, `row ${i} units`).toBe(e.units === null ? null : e.units.replace("-", ""));
      expect(row.price?.toFixed(4) ?? null, `row ${i} nav`).toBe(e.nav);
      expect(row.instrumentRef).toEqual({ isin: e.isin, name: e.name });
      expect(row.narration).toBe(`${e.description} (folio ${e.folio}, ${e.isin})`);
      expect(row.raw.folio).toBe(e.folio);
      expect(row.currency).toBe("INR");
      expect(row.rowIndex).toBe(i);
    });
    expect(countBy(r.rows)).toEqual({ BUY: 9, SELL: 3 });
    // what the bank paid for the purchases and received for the redemptions, to the paisa
    const paid = r.rows.filter((x) => x.type === "BUY").reduce((n, x) => n.plus(x.amount).plus(x.taxes).plus(x.fees), sumAmounts([], "BUY"));
    expect(paid.toFixed(2)).toBe("115000.00");
    const received = r.rows.filter((x) => x.type === "SELL").reduce((n, x) => n.plus(x.amount).minus(x.taxes), sumAmounts([], "SELL"));
    expect(received.toFixed(2)).toBe("35000.00");
    // the payout is income the fund reports and the bank receives
    expect(r.reportedIncome?.map((x) => [x.kind, x.date, x.amount.toFixed(2), x.instrumentRef.isin])).toEqual(payouts.map((p) => ["DIVIDEND", iso(p.date), p.amount, p.isin]));
  });

  it("carries scheme metadata in raw and pairs the switch legs", async () => {
    const { rows } = await parse(plain);
    expect(rows[0]!.raw).toMatchObject({ amfi: "101TSDG", registrar: "CAMS", isin: "INF123A01234", description: "Purchase - SIP", page: "1" });
    const kfin = rows.find((x) => x.raw.isin === "INF789C01456")!;
    expect(kfin.raw).toMatchObject({ amfi: "100ABC", registrar: "KFINTECH", page: "2" });
    const out = rows.find((x) => /^Switch Out/.test(x.narration!))!;
    const inn = rows.find((x) => /^Switch In/.test(x.narration!))!;
    expect(out.type).toBe("SELL");
    expect(inn.type).toBe("BUY");
    expect(out.raw.groupId).toMatch(/^switch:2024-06-20:\d+$/);
    expect(inn.raw.groupId).toBe(out.raw.groupId);
    expect(rows.filter((x) => x.raw.groupId).length).toBe(2);
    expect(rows.find((x) => x.type === "DIVIDEND")).toBeUndefined();
  });

  it("emits one holding checkpoint per scheme from the closing line", async () => {
    const r = await parse(plain);
    const schemes = expected.folios.flatMap((f) => f.schemes);
    expect(r.checkpoints).toHaveLength(schemes.length);
    r.checkpoints.forEach((cp, i) => {
      const s = schemes[i]!;
      expect(cp).toMatchObject({ date: expected.periodEnd, kind: "holding", currency: "INR", instrumentRef: { isin: s.isin, name: s.name } });
      expect(cp.quantity!.toFixed(3)).toBe(s.closingUnits);
      expect(cp.value!.toFixed(2)).toBe(s.valuation);
    });
    expect(r.instrumentsSeen).toEqual(schemes.map((s) => ({ isin: s.isin, name: s.name })));
  });

  it("needs the password for the encrypted twin and then parses identically", async () => {
    await expect(parse(encrypted)).rejects.toBeInstanceOf(PdfPasswordError);
    await expect(parse(encrypted, "nope")).rejects.toMatchObject({ reason: "incorrect" });
    const a = await parse(plain);
    const b = await parse(encrypted, expected.password);
    const strip = (rows: CanonicalRow[]) => rows.map((x) => [x.tradeDate, x.type, x.amount.toFixed(), x.taxes.toFixed(), x.quantity?.toFixed(), x.narration, x.raw.groupId]);
    expect(strip(b.rows)).toEqual(strip(a.rows));
    expect(b.checkpoints.map((c) => c.quantity!.toFixed())).toEqual(a.checkpoints.map((c) => c.quantity!.toFixed()));
  });

  it("flags a non-zero opening balance and a unit mismatch", async () => {
    const { parseLines } = await import("./camsKfintech");
    const mk = (text: string, i: number) => ({ page: 1, y: i * 10, text, items: [] });
    const lines = [
      "Consolidated Account Statement",
      "01-Jan-2024 To 30-Jun-2024",
      "Folio No: 111 / 0 PAN: XXXXX0000X",
      "100XYZ-INF999Z09999-Some Fund - Growth (Advisor: DIRECT) Registrar : CAMS",
      "Opening Unit Balance: 10.000",
      "05-Jan-2024 Purchase 1,000.00 10.000 100.0000 20.000",
      "05-Jan-2024 IDCW Reinvestment 50.00 0.500 100.0000 20.500",
      "Closing Unit Balance: 21.000 NAV on 30-Jun-2024: INR 101.0000 Valuation on 30-Jun-2024: INR 2,121.00",
    ].map(mk);
    const result = { rows: [], warnings: [], checkpoints: [], instrumentsSeen: [] };
    parseLines(lines, "INR", result);
    expect(result.rows.map((r: CanonicalRow) => r.type)).toEqual(["BUY", "DIVIDEND", "BUY"]);
    const [, div, reinvest] = result.rows as CanonicalRow[];
    expect(div!.raw.groupId).toBe(reinvest!.raw.groupId);
    expect(result.warnings.some((w: string) => /opens with 10 units/.test(w))).toBe(true);
    expect(result.warnings.some((w: string) => /closing units 21 ≠ opening \+ transactions 20.5/.test(w))).toBe(true);
  });

  it("a charge with no trade above it stays a row of its own; a reinvested payout stays with its units", async () => {
    const { parseLines } = await import("./camsKfintech");
    const mk = (text: string, i: number) => ({ page: 1, y: i * 10, text, items: [] });
    const lines = [
      "Consolidated Account Statement",
      "01-Jan-2024 To 30-Jun-2024",
      "Folio No: 111 / 0 PAN: XXXXX0000X",
      "100XYZ-INF999Z09999-Some Fund - Growth (Advisor: DIRECT) Registrar : CAMS",
      "Opening Unit Balance: 0.000",
      "04-Jan-2024 *** Stamp Duty *** (0.05)",
      "05-Jan-2024 Purchase 999.95 10.000 99.9950 10.000",
      "05-Jan-2024 *** Stamp Duty *** 0.05",
      "06-Jan-2024 *** Stamp Duty *** 0.02",
      "Closing Unit Balance: 10.000 NAV on 30-Jun-2024: INR 101.0000 Valuation on 30-Jun-2024: INR 1,010.00",
    ].map(mk);
    const result = { rows: [] as CanonicalRow[], warnings: [], checkpoints: [], instrumentsSeen: [] };
    parseLines(lines, "INR", result);
    expect(result.rows.map((r) => [r.tradeDate, r.type, r.amount.toFixed(2), r.taxes.toFixed(2), r.rowIndex])).toEqual([
      ["2024-01-04", "TAX", "-0.05", "0.00", 0],
      ["2024-01-05", "BUY", "999.95", "0.05", 1],
      ["2024-01-06", "TAX", "0.02", "0.00", 2],
    ]);
  });
});

// The layout CAMS has sent since its V3 template.
describe("cams/kfintech CAS, V3 layout", () => {
  const v3 = fixtureBytes("cas", "cams_cas_v3_like.pdf");
  const read = () => camsKfintechCas.parse({ filename: "cas.pdf", bytes: v3 }, { accountCurrency: "INR" });

  it("is recognised", async () => {
    expect(await camsKfintechCas.detect({ filename: "cas.pdf", bytes: v3 })).toBeGreaterThan(0.9);
  });

  it("reads the folio schemes: charges inside their trades, a wrapped description joined, the heading's stray number left out of the name", async () => {
    const r = await read();
    expect(r.rows.map((x) => [x.tradeDate, x.type, x.amount.toFixed(2), x.fees.toFixed(2), x.taxes.toFixed(2), x.quantity?.toFixed(3), x.raw.folio, x.raw.isin])).toEqual([
      ["2013-10-17", "BUY", "9900.00", "100.00", "0.00", "440.000", "11223344/0", "INF123A01111"],
      ["2015-02-05", "SELL", "6250.00", "0.00", "0.06", "200.000", "11223344/0", "INF123A01111"],
      ["2019-11-11", "BUY", "10000.00", "0.00", "0.00", "10.000", "401122334455/0", "INF789C01CC6"],
      ["2019-11-18", "DIVIDEND", "2.00", "0.00", "0.00", undefined, "401122334455/0", "INF789C01CC6"],
      ["2019-11-18", "BUY", "2.00", "0.00", "0.00", "0.002", "401122334455/0", "INF789C01CC6"],
      ["2019-11-25", "SELL", "10002.00", "0.00", "0.00", "10.002", "401122334455/0", "INF789C01CC6"],
      ["2019-11-11", "BUY", "10000.00", "0.00", "0.00", "10.000", "401122334466/0", "INF789C01CC6"],
      ["2019-11-18", "SELL", "4000.00", "0.00", "0.00", "4.000", "401122334466/0", "INF789C01CC6"],
      ["2014-05-06", "BUY", "18000.00", "0.00", "0.00", "1200.000", "499887766554/0", "INF789C01D40"],
      ["2021-09-07", "BUY", "1999.90", "0.00", "0.10", "22.726", "5566778899/0", "INF321D01222"],
      ["2021-10-07", "BUY", "1999.90", "0.00", "0.10", "21.857", "5566778899/0", "INF321D01222"],
      ["2021-11-08", "BUY", "1999.90", "0.00", "0.10", "21.504", "5566778899/0", "INF321D01222"],
      ["2024-04-15", "SELL", "9252.18", "0.00", "0.09", "66.087", "5566778899/0", "INF321D01222"],
    ]);
    expect(r.rows.map((x) => x.rowIndex)).toEqual(r.rows.map((_, i) => i));
    expect(r.rows[0]!.raw).toMatchObject({ amfi: "101MCGPG", registrar: "KFINTECH", scheme: "Sample Mid Cap Fund - Regular Growth", charges: "100" });
    expect(r.rows[1]!.raw.stt).toBe("0.06");
    expect(r.rows[5]!.narration).toBe("Redemption Directly credited to your Bank account (SAMPLE BANK-DCB) (NAV Dt : 25/11/2019) (folio 401122334455/0, INF789C01CC6)");
    expect(r.rows[2]!.instrumentRef).toEqual({ isin: "INF789C01CC6", name: "DEMO INDIA MONEY MARKET FUND - DAILY IDCW PLAN" });
    // the reinvested payout is income here and the units it bought, as one group
    expect(r.rows[3]!.raw.groupId).toBe(r.rows[4]!.raw.groupId);
    // the two folios' same-day purchases of one scheme are two rows, told apart by the folio
    expect(new Set(r.rows.map((x) => `${x.type} ${x.narration}`)).size).toBe(r.rows.length);
  });

  it("leaves out the schemes held in demat form, and says so", async () => {
    const r = await read();
    expect(r.rows.some((x) => x.raw.isin === "INF123A01AA2" || x.raw.isin === "INF456B01BB9")).toBe(false);
    expect(r.checkpoints.some((c) => c.instrumentRef?.isin === "INF123A01AA2" || c.instrumentRef?.isin === "INF456B01BB9")).toBe(false);
    expect(r.instrumentsSeen.map((i) => i.isin)).toEqual(["INF123A01111", "INF789C01CC6", "INF789C01D40", "INF321D01222"]);
    expect(r.warnings).toHaveLength(1);
    // the heading that ran over carries its ISIN's last character on the next line
    expect(r.warnings[0]).toMatch(/^2 schemes held in demat form left out: .*Sample Large Cap Fund - Direct Growth \[INF123A01AA2\]; Demo Global Multi Asset Allocation Fund of Funds with Quarterly Rebalancing-Direct-Growth \[INF456B01BB9\]$/);
  });

  it("reports the payouts for the bank's credits, across a page break, and one closing balance a scheme", async () => {
    const r = await read();
    expect(r.reportedIncome?.map((x) => [x.kind, x.date, x.amount.toFixed(2), x.instrumentRef.isin])).toEqual([
      ["DIVIDEND", "2015-03-12", "480.00", "INF789C01D40"],
      ["DIVIDEND", "2018-01-19", "780.00", "INF789C01D40"],
      ["DIVIDEND", "2024-08-08", "1320.00", "INF789C01D40"],
    ]);
    expect(r.checkpoints.map((c) => [c.date, c.instrumentRef?.isin, c.quantity?.toFixed(3), c.value?.toFixed(2)])).toEqual([
      ["2025-06-30", "INF123A01111", "240.000", "17160.00"],
      ["2025-06-30", "INF789C01CC6", "6.000", "6000.00"],
      ["2025-06-30", "INF789C01D40", "1200.000", "29520.00"],
      ["2025-06-30", "INF321D01222", "0.000", "0.00"],
    ]);
  });
});
