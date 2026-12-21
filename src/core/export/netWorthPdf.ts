// Net-worth statement as of a date. pdf-lib with the standard Helvetica fonts,
// which only encode WinAnsi: amounts are written as "INR 1,23,456" (no rupee glyph) and any
// character outside Latin-1 is replaced. Pure TS: no Tauri/DOM.

import { PDFDocument, PDFFont, PDFPage, StandardFonts, rgb } from "pdf-lib";
import type { Db } from "@/core/db/drizzle";
import { type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { buildSnapshot, type Snapshot } from "./snapshot";

export const TOP_HOLDINGS = 15;

const PAGE_W = 595.28; // A4 portrait
const PAGE_H = 841.89;
const MARGIN = 48;
const FOOTER_H = 30;

const INK = rgb(0.1, 0.1, 0.12);
const MUTED = rgb(0.45, 0.45, 0.5);
const RULE = rgb(0.82, 0.82, 0.85);

const inrFmt = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });
const pctFmt = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** "INR 1,23,456" with an ASCII minus; values are rounded for display only. */
export function fmtInr(v: Dec | null): string {
  if (v === null) return "n/a";
  const n = v.toDecimalPlaces(0).toNumber();
  return `${n < 0 ? "-" : ""}INR ${inrFmt.format(Math.abs(n))}`;
}

function fmtPct(v: Dec | null): string {
  return v === null ? "" : `${pctFmt.format(v.toNumber())}%`;
}

const WINANSI_EXTRA = new Set([0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2026, 0x20ac, 0x2122]);

/** Keep what Helvetica (WinAnsi) can draw; replace the rest so pdf-lib never throws on an exotic character. */
export function sanitizePdfText(s: string): string {
  let out = "";
  for (const ch of s.replace(/₹/g, "INR ")) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x2212) out += "-";
    else if (code < 0x20) out += " ";
    else if (code >= 0x7f && code <= 0x9f) out += "?"; // DEL and C1 controls have no WinAnsi glyph
    else if (code <= 0xff || WINANSI_EXTRA.has(code)) out += ch;
    else out += "?";
  }
  return out;
}

interface Column {
  header: string;
  width: number;
  align?: "left" | "right";
}

class Writer {
  page!: PDFPage;
  y = 0;
  constructor(
    readonly doc: PDFDocument,
    readonly font: PDFFont,
    readonly bold: PDFFont,
  ) {
    this.newPage();
  }

  newPage(): void {
    this.page = this.doc.addPage([PAGE_W, PAGE_H]);
    this.y = PAGE_H - MARGIN;
  }

  ensure(height: number): void {
    if (this.y - height < MARGIN + FOOTER_H) this.newPage();
  }

  fit(text: string, width: number, font: PDFFont, size: number): string {
    let t = sanitizePdfText(text);
    if (font.widthOfTextAtSize(t, size) <= width) return t;
    while (t.length > 1 && font.widthOfTextAtSize(`${t}...`, size) > width) t = t.slice(0, -1);
    return `${t.trimEnd()}...`;
  }

  text(text: string, x: number, size: number, opts: { font?: PDFFont; color?: ReturnType<typeof rgb>; width?: number; align?: "left" | "right" } = {}): void {
    const font = opts.font ?? this.font;
    const t = opts.width !== undefined ? this.fit(text, opts.width, font, size) : sanitizePdfText(text);
    let x0 = x;
    if (opts.align === "right" && opts.width !== undefined) x0 = x + opts.width - font.widthOfTextAtSize(t, size);
    this.page.drawText(t, { x: x0, y: this.y, size, font, color: opts.color ?? INK });
  }

  line(text: string, size = 10, opts: { font?: PDFFont; color?: ReturnType<typeof rgb>; gap?: number } = {}): void {
    this.ensure(size + 6);
    this.y -= size;
    this.text(text, MARGIN, size, opts);
    this.y -= opts.gap ?? 6;
  }

  heading(text: string): void {
    this.ensure(40);
    this.y -= 14;
    this.text(text, MARGIN, 12, { font: this.bold });
    this.y -= 8;
  }

  rule(): void {
    this.page.drawLine({ start: { x: MARGIN, y: this.y }, end: { x: PAGE_W - MARGIN, y: this.y }, thickness: 0.5, color: RULE });
  }

  table(columns: Column[], rows: string[][], opts: { emptyText?: string } = {}): void {
    const size = 9;
    const rowH = 15;
    const drawHeader = () => {
      this.ensure(rowH + 4);
      this.y -= size;
      let x = MARGIN;
      for (const c of columns) {
        this.text(c.header, x, size - 1, { font: this.bold, color: MUTED, width: c.width - 6, align: c.align });
        x += c.width;
      }
      this.y -= 4;
      this.rule();
      this.y -= 2;
    };
    drawHeader();
    if (rows.length === 0) {
      this.line(opts.emptyText ?? "none", size, { color: MUTED });
      return;
    }
    for (const r of rows) {
      if (this.y - rowH < MARGIN + FOOTER_H) {
        this.newPage();
        drawHeader();
      }
      this.y -= size + 2;
      let x = MARGIN;
      columns.forEach((c, i) => {
        this.text(r[i] ?? "", x, size, { width: c.width - 6, align: c.align });
        x += c.width;
      });
      this.y -= rowH - size - 2;
    }
    this.y -= 4;
  }

  footers(label: string): void {
    const pages = this.doc.getPages();
    pages.forEach((p, i) => {
      const t = sanitizePdfText(`${label}  ·  Page ${i + 1} of ${pages.length}`);
      p.drawText(t, { x: MARGIN, y: MARGIN - 10, size: 8, font: this.font, color: MUTED });
    });
  }
}

const TITLE_CASE: Record<string, string> = { equity: "Equity", debt: "Debt", gold: "Gold & silver", cash: "Cash", liability: "Liabilities", projected: "Projected (excluded)", india: "India", us: "US", singapore: "Singapore", global: "Global" };
const label = (k: string) => TITLE_CASE[k] ?? k;

export async function snapshotToPdf(s: Snapshot, generatedAt: Date = new Date()): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Net worth statement as of ${s.asOf}`);
  doc.setProducer("Kantha");
  doc.setCreationDate(generatedAt);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const w = new Writer(doc, font, bold);
  const contentW = PAGE_W - 2 * MARGIN;

  w.line("Net worth statement", 20, { font: bold, gap: 4 });
  w.line(`As of ${s.asOf}`, 11, { color: MUTED, gap: 14 });
  w.line(`Total net worth  ${fmtInr(s.point.totalInr)}`, 15, { font: bold, gap: 4 });
  w.line(`Portfolio (investments only)  ${fmtInr(s.point.portfolioInr)}      Liabilities  ${fmtInr(s.point.liabilitiesInr)}`, 10, { color: MUTED, gap: 6 });
  if (s.point.unpricedCount > 0) w.line(`${s.point.unpricedCount} position(s) have no price: carried at cost where a cost is known, otherwise excluded from every figure above.`, 9, { color: MUTED });

  const total = s.point.totalInr;
  const share = (v: Dec) => (total.isZero() ? null : v.div(total).times(100));
  const breakdown = (rec: Record<string, Dec>) =>
    Object.entries(rec)
      .sort((a, b) => b[1].comparedTo(a[1]))
      .map(([k, v]) => [label(k), fmtInr(v), fmtPct(share(v))]);

  w.heading("By asset class");
  w.table([{ header: "Asset class", width: contentW * 0.5 }, { header: "Value", width: contentW * 0.3, align: "right" }, { header: "Share", width: contentW * 0.2, align: "right" }], breakdown(s.point.byAssetClass));

  w.heading("By geography");
  w.table([{ header: "Geography", width: contentW * 0.5 }, { header: "Value", width: contentW * 0.3, align: "right" }, { header: "Share", width: contentW * 0.2, align: "right" }], breakdown(s.point.byGeography));

  w.heading("Liabilities");
  const liabilities = s.accounts
    .filter((a) => a.account.type === "credit_card" || (a.totalInr !== null && a.totalInr.lt(0)))
    .map((a) => [`${a.account.institution} · ${a.account.name}`, fmtInr(a.totalInr)]);
  w.table([{ header: "Account", width: contentW * 0.7 }, { header: "Balance", width: contentW * 0.3, align: "right" }], liabilities, { emptyText: "No liabilities" });

  w.heading(`Top ${TOP_HOLDINGS} holdings`);
  const top = s.holdings
    .filter((h) => h.valueInr !== null && h.valueInr.gt(0))
    .slice(0, TOP_HOLDINGS)
    .map((h) => [h.instrument?.name ?? h.instrumentId, h.account ? `${h.account.institution} · ${h.account.name}` : h.accountId, label(h.valued.assetClass), fmtInr(h.valueInr), fmtPct(h.weightPct)]);
  w.table(
    [
      { header: "Instrument", width: contentW * 0.34 },
      { header: "Account", width: contentW * 0.26 },
      { header: "Class", width: contentW * 0.12 },
      { header: "Value", width: contentW * 0.17, align: "right" },
      { header: "Weight", width: contentW * 0.11, align: "right" },
    ],
    top,
    { emptyText: "No priced holdings" },
  );

  if (s.warnings.length > 0) {
    w.heading("Ledger warnings");
    for (const msg of s.warnings.slice(0, 10)) w.line(msg, 8, { color: MUTED, gap: 3 });
    if (s.warnings.length > 10) w.line(`${s.warnings.length - 10} more`, 8, { color: MUTED });
  }

  w.footers(`Generated ${generatedAt.toISOString().replace("T", " ").slice(0, 16)} UTC  ·  Kantha  ·  tracking-grade, not tax-grade`);
  return doc.save();
}

export async function netWorthPdf(db: Db, asOf: IsoDate, generatedAt?: Date): Promise<Uint8Array> {
  return snapshotToPdf(await buildSnapshot(db, asOf), generatedAt);
}
