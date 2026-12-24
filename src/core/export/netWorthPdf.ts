// Net worth export as of a date. pdf-lib with the standard Helvetica fonts,
// which only encode WinAnsi: amounts are written as the app writes them everywhere (strings/format.ts) with "INR" where
// the rupee sign would be ("INR 1,23,456"), and any character outside Latin-1 is replaced. Pure TS: no Tauri/DOM.

import { PDFDocument, PDFFont, PDFPage, StandardFonts, rgb } from "pdf-lib";
import type { Db } from "@/core/db/drizzle";
import { type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { t } from "@/strings";
import { dayTime, moneyFixed, percent } from "@/strings/format";
import { assetClassLabel, buildSnapshot, geographyLabel, type Snapshot } from "./snapshot";

export const TOP_HOLDINGS = 15;

const PAGE_W = 595.28; // A4 portrait
const PAGE_H = 841.89;
const MARGIN = 48;
const FOOTER_H = 30;

const INK = rgb(0.1, 0.1, 0.12);
const MUTED = rgb(0.45, 0.45, 0.5);
const RULE = rgb(0.82, 0.82, 0.85);

/** Whole rupees as the app writes them, with "INR" for the sign the font cannot draw: "INR 1,23,456", "-INR 5,000"; a dash for none. Rounded for display only. */
export function fmtInr(v: Dec | null): string {
  return sanitizePdfText(moneyFixed(v, "INR", 0));
}

function fmtPct(v: Dec | null): string {
  return v === null ? "" : percent(v);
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
    let cut = sanitizePdfText(text);
    if (font.widthOfTextAtSize(cut, size) <= width) return cut;
    while (cut.length > 1 && font.widthOfTextAtSize(`${cut}…`, size) > width) cut = cut.slice(0, -1);
    return `${cut.trimEnd()}…`;
  }

  text(text: string, x: number, size: number, opts: { font?: PDFFont; color?: ReturnType<typeof rgb>; width?: number; align?: "left" | "right" } = {}): void {
    const font = opts.font ?? this.font;
    const shown = opts.width !== undefined ? this.fit(text, opts.width, font, size) : sanitizePdfText(text);
    let x0 = x;
    if (opts.align === "right" && opts.width !== undefined) x0 = x + opts.width - font.widthOfTextAtSize(shown, size);
    this.page.drawText(shown, { x: x0, y: this.y, size, font, color: opts.color ?? INK });
  }

  line(text: string, size = 10, opts: { font?: PDFFont; color?: ReturnType<typeof rgb>; gap?: number } = {}): void {
    this.ensure(size + 6);
    this.y -= size;
    this.text(text, MARGIN, size, opts);
    this.y -= opts.gap ?? 6;
  }

  /** A sentence or more, broken between words into as many lines as the page's width needs. */
  paragraph(text: string, size = 10, opts: { font?: PDFFont; color?: ReturnType<typeof rgb>; gap?: number } = {}): void {
    const font = opts.font ?? this.font;
    const width = PAGE_W - 2 * MARGIN;
    const lines: string[] = [];
    let at = "";
    for (const word of sanitizePdfText(text).split(/\s+/).filter(Boolean)) {
      const next = at ? `${at} ${word}` : word;
      if (at && font.widthOfTextAtSize(next, size) > width) {
        lines.push(at);
        at = word;
      } else at = next;
    }
    if (at) lines.push(at);
    lines.forEach((l, i) => this.line(l, size, { ...opts, gap: i === lines.length - 1 ? (opts.gap ?? 6) : 2 }));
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
      this.line(opts.emptyText ?? t("settings.export.pdf.none"), size, { color: MUTED });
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
      const footer = sanitizePdfText(t("settings.export.pdf.page", { label, page: i + 1, pages: pages.length }));
      p.drawText(footer, { x: MARGIN, y: MARGIN - 10, size: 8, font: this.font, color: MUTED });
    });
  }
}

/** An asset class as the export names it; projected value says that it is not in the total. */
const classLabel = (k: string) => (k === "projected" ? t("settings.export.pdf.projected") : assetClassLabel(k));

export async function snapshotToPdf(s: Snapshot, generatedAt: Date = new Date()): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(t("settings.export.pdf.documentTitle", { date: s.asOf }));
  doc.setProducer(t("app.name"));
  doc.setCreationDate(generatedAt);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const w = new Writer(doc, font, bold);
  const contentW = PAGE_W - 2 * MARGIN;

  w.line(t("settings.export.pdf.title"), 20, { font: bold, gap: 4 });
  w.line(t("settings.export.pdf.asOf", { date: s.asOf }), 11, { color: MUTED, gap: 14 });
  w.line(t("settings.export.pdf.total", { amount: fmtInr(s.point.totalInr) }), 15, { font: bold, gap: 4 });
  w.line(t("settings.export.pdf.portfolioAndLiabilities", { portfolio: fmtInr(s.point.portfolioInr), liabilities: fmtInr(s.point.liabilitiesInr) }), 10, { color: MUTED, gap: 6 });
  if (s.point.unpricedCount > 0) w.line(t("settings.export.pdf.noPriceNote", { count: s.point.unpricedCount }), 9, { color: MUTED });

  const total = s.point.totalInr;
  const share = (v: Dec) => (total.isZero() ? null : v.div(total).times(100));
  const breakdown = (rec: Record<string, Dec>, label: (k: string) => string) =>
    Object.entries(rec)
      .sort((a, b) => b[1].comparedTo(a[1]))
      .map(([k, v]) => [label(k), fmtInr(v), fmtPct(share(v))]);

  w.heading(t("settings.export.pdf.byAssetClass"));
  w.table([{ header: t("terms.assetClass"), width: contentW * 0.5 }, { header: t("terms.value"), width: contentW * 0.3, align: "right" }, { header: t("settings.export.pdf.share"), width: contentW * 0.2, align: "right" }], breakdown(s.point.byAssetClass, classLabel));

  w.heading(t("settings.export.pdf.byGeography"));
  w.table([{ header: t("settings.export.holdingColumns.geography"), width: contentW * 0.5 }, { header: t("terms.value"), width: contentW * 0.3, align: "right" }, { header: t("settings.export.pdf.share"), width: contentW * 0.2, align: "right" }], breakdown(s.point.byGeography, geographyLabel));

  w.heading(t("settings.export.pdf.liabilities"));
  const liabilities = s.accounts
    .filter((a) => a.account.type === "credit_card" || (a.totalInr !== null && a.totalInr.lt(0)))
    .map((a) => [`${a.account.institution} · ${a.account.name}`, fmtInr(a.totalInr)]);
  w.table([{ header: t("terms.account"), width: contentW * 0.7 }, { header: t("terms.balance"), width: contentW * 0.3, align: "right" }], liabilities, { emptyText: t("settings.export.pdf.noLiabilities") });

  w.heading(t("settings.export.pdf.topHoldings", { count: TOP_HOLDINGS }));
  const top = s.holdings
    .filter((h) => h.valueInr !== null && h.valueInr.gt(0))
    .slice(0, TOP_HOLDINGS)
    .map((h) => [h.instrument?.name ?? h.instrumentId, h.account ? `${h.account.institution} · ${h.account.name}` : h.accountId, classLabel(h.valued.assetClass), fmtInr(h.valueInr), fmtPct(h.weightPct)]);
  w.table(
    [
      { header: t("terms.instrument"), width: contentW * 0.34 },
      { header: t("terms.account"), width: contentW * 0.26 },
      { header: t("terms.assetClass"), width: contentW * 0.12 },
      { header: t("terms.value"), width: contentW * 0.17, align: "right" },
      { header: t("settings.export.pdf.weight"), width: contentW * 0.11, align: "right" },
    ],
    top,
    { emptyText: t("settings.export.pdf.noPricedHoldings") },
  );

  if (s.warnings.length > 0) {
    w.heading(t("settings.export.pdf.warnings"));
    for (const msg of s.warnings.slice(0, 10)) w.paragraph(msg, 8, { color: MUTED, gap: 3 });
    if (s.warnings.length > 10) w.line(t("settings.export.pdf.more", { count: s.warnings.length - 10 }), 8, { color: MUTED });
  }

  w.footers(t("settings.export.pdf.footer", { when: dayTime(generatedAt.toISOString()), app: t("app.name") }));
  return doc.save();
}

export async function netWorthPdf(db: Db, asOf: IsoDate, generatedAt?: Date): Promise<Uint8Array> {
  return snapshotToPdf(await buildSnapshot(db, asOf), generatedAt);
}
