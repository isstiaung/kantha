// Generates fixtures/tax/intimation_*.pdf: income-tax intimation orders ("Intimation u/s 143(1)") in the department's two
// printings. Every order opens with pages that stand in for the Hindi copy (the same figures under headings that are not
// English, as the real file's Hindi text comes out of it), then prints the order in English: the first page (the outcome, the
// small table of labels over values, "RETURN DETAILS" and the short table), the long tables "Sl.No. | Particulars | Reporting
// Heads | As provided by Taxpayer | As Computed u/s 143(1)", and what follows them.
//   - 2020_like: the older printing, a return in ITR-2 for A.Y. 2020-21, rows numbered as that year's form; no payment due;
//     a row left at 0 by the taxpayer where its formula gives a figure;
//   - 2022_like: the older printing, ITR-3 for A.Y. 2022-23; a refund with interest; the department's total income does not
//     follow the row's formula; the surcharge rows run over a page break; a page of notes;
//   - 2026_like: the newer printing, ITR-3 for A.Y. 2026-27; a refund; sub-row marks at the head of their labels, the
//     surcharge rows numbered (i), (ii), (iii) twice, a row whose sub-rows are on the next page;
//   - updated_like: the older printing, an updated return for A.Y. 2025-26; a demand; the updated return's own table before
//     the computation, rows 09 to 11 out of order, Table B, a page of notes and the challan;
//   - revised_like: the older printing, a revised return for A.Y. 2024-25; the rows after "Balance", Table B and the 87A table;
//   - misread_like: 2020_like with a row of the computation gone, another total income on the first page and a page count
//     that is not the file's.
// All data is synthetic: no real name, number, payer or amount.
//
//   node scripts/fixtures/tax-intimation-pdf.mjs

import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "fixtures", "tax");
mkdirSync(outDir, { recursive: true });

const NAME = "A B SAMPLE";
const PAN = "ABCDE1234F";
// stand-ins for Hindi set in a legacy font: what such text looks like once it is out of the file
const HI = { title: "§æÚæ 143(1) ·ð ¥ÏèÙ âê¿Ùæ", name: "Ùæ×", year: "çÙÏæüÚ‡æ ßáü", ref: "Â˜æ â´ÎÖü", sl: "·ý.â´.", what: "çßßÚ‡æ", heads: "çÚÂôÅü àæèáü", filed: "·ÚÎæÌæ mæÚæ", computed: "»‡æÙæ ·ð ¥ÙéâæÚ", row: "¥æØ ·æ çßßÚ‡æ", cell: "·éÜ ¥æØ", form: "Èæò×ü", kind: "×êÜ" };

/** A file's pages as lists of pieces, written once the number of pages is known. */
function book(file, size, footer) {
  const pages = [];
  return {
    page() {
      const ops = [];
      pages.push(ops);
      return {
        text: (str, x, y, s) => ops.push({ str, x, y, s }),
        right: (str, edge, y, s) => ops.push({ str, edge, y, s }),
        centre: (str, mid, y, s) => ops.push({ str, mid, y, s }),
      };
    },
    end(printedPages) {
      const doc = new PDFDocument({ size, margin: 0, autoFirstPage: false, info: { Title: "Intimation" } });
      doc.pipe(createWriteStream(join(outDir, file)));
      pages.forEach((ops, i) => {
        doc.addPage();
        for (const op of [...ops, { str: `Page ${i + 1} of ${printedPages ?? pages.length}`, x: footer.x, y: footer.y, s: footer.s }]) {
          doc.font("Helvetica").fontSize(op.s);
          const w = doc.widthOfString(op.str);
          const x = op.edge !== undefined ? op.edge - w : op.mid !== undefined ? op.mid - w / 2 : op.x;
          doc.text(op.str, x, op.y, { lineBreak: false, baseline: "alphabetic" });
        }
      });
      doc.end();
    },
  };
}

// -- A row of a long table --------------------------------------------------------------------------------------------------------
// { sl, head: [lines], mark, depth, label: [lines], f, c, span, above, sub, glued, tight, labelX, link: [x, dy, text], br }
//   head   what the "Particulars" column prints beside the row       mark   "(a)"; depth 1 is one step further in
//   span   the label stands in the "Particulars" column, across      above  (newer printing) its first line is above the row's
//   sub    a line that heads the sub-rows after it                   glued  (older printing) mark and label are one piece
//   tight  (newer printing) no space after the mark                  br     the page ends before this row

// -- The older printing (to A.Y. 2025-26): a page of 2479 by 3508, text at 28, figures at 26 -------------------------------------

const OLD = { size: [2479, 3508], footer: { x: 2274, y: 3482, s: 28 }, filed: 1958.5, computed: 2278, filedSummary: 1905 };

function oldPageHead(p, ay, ref, { first = false, y0 = 0 } = {}) {
  p.text("Intimation u/s 143(1)", 137, 184 + y0, 34);
  if (first) {
    p.text("Name", 145, 409, 28);
    p.text(":", 273, 409, 28);
    p.text(NAME, 293, 409, 28);
    p.text("Address", 145, 447, 28);
    p.text(":", 273, 447, 28);
    p.text("1 SAMPLE ROAD, SAMPLE NAGAR", 293, 447, 28);
    p.text("SAMPLE CITY 000001 INDIA", 293, 479, 28);
    p.text("Ph : 91-0000000000", 293, 538, 28);
  } else {
    p.text("Name", 155, 361, 28);
    p.text(`: ${NAME}`, 283, 361, 28);
  }
  const y = first ? 756 : 424;
  p.text("PAN", 145, y, 28);
  p.text(`: ${PAN}`, 273, y, 28);
  p.text("|", 600, y, 28);
  p.text("Assessment Year", 632, y, 28);
  p.text(`: ${ay}`, 860, y, 28);
  p.text("|", 1050, y, 28);
  p.text("Communication Reference No", 1086, y, 28);
  p.text(`: ${ref}`, 1470, y, 28);
}

function oldHindiPage(b, ay, ref, formType, rows) {
  const p = b.page();
  p.text(HI.title, 137, 179, 34);
  p.text(HI.name, 145, 409, 28);
  p.text(":", 212, 409, 28);
  p.text(NAME, 231, 409, 28);
  p.text(HI.year, 703, 764, 28);
  p.text(":", 911, 764, 28);
  p.text(ay, 929, 764, 28);
  p.text(HI.ref, 1168, 764, 28);
  p.text(":", 1433, 764, 28);
  p.text(ref, 1452, 764, 28);
  p.text("ITR", 245, 1391, 28);
  p.text(HI.form, 288, 1391, 28);
  p.text(formType.split(" ")[0], 245, 1436, 28);
  p.text(HI.kind, 340, 1436, 28);
  p.text(HI.sl, 222, 1952, 28);
  p.text(HI.what, 353, 1952, 28);
  p.text(HI.heads, 698, 1952, 28);
  p.text(HI.filed, 1645, 1952, 28);
  p.text(HI.computed, 2030, 1952, 28);
  rows.forEach(([f, c], i) => {
    const y = 2085 + 147 * i;
    p.text(String(i + 1).padStart(2, "0"), 222, y, 28);
    p.text(HI.row, 353, y, 28);
    p.text(HI.cell, 698, y, 28);
    p.right(f, OLD.filedSummary, y, 26);
    p.right(c, OLD.computed, y, 26);
  });
}

/** The first English page: the outcome, the small table (rows of [x, label, value]), "RETURN DETAILS" and the short table. */
function oldFirstPage(b, o) {
  const p = b.page();
  oldPageHead(p, o.ay, o.ref, { first: true });
  o.outcome.forEach(([x, y, str]) => p.text(str, x, y, 34));
  o.cells.forEach((row, i) => {
    for (const [x, label, value] of row) {
      p.text(label, x, 1383 + 166 * i, 28);
      p.text(value, x, 1436 + 166 * i, 28);
    }
  });
  p.text("RETURN DETAILS", 148, 1816, 30);
  p.text("Amount in `", 1850, 1919, 28);
  p.text("Sl.No.", 222, 1941, 28);
  p.text("Particulars", 353, 1941, 28);
  p.text("Reporting Heads", 761, 1941, 28);
  p.text("As provided by Taxpayer", 1593, 1967, 28);
  p.text("As Computed u/s 143(1)", 1964, 1967, 28);
  o.summary.forEach(([what, head, f, c, link], i) => {
    const y = 2085 + 147 * i;
    p.text(String(i + 1).padStart(2, "0"), 222, y, 28);
    p.text(what, 353, y, 28);
    if (head) p.text(head, 761, y, 28);
    p.right(f, OLD.filedSummary, y, 26);
    p.right(c, OLD.computed, y, 26);
    if (link) p.text(link, 1412, y + 13, 24);
  });
  p.text("Note:", 149, 3162, 28);
  p.text("A N OFFICER", 2017, 3162, 28);
  p.text(o.note, 149, 3214, 28);
  p.text("Asst. Director of Income Tax, CPC", 1877, 3228, 28);
  p.text("Bengaluru", 2037, 3272, 28);
}

function oldTablePages(b, o, rows) {
  let p = null;
  let y = 0;
  let half = 0;
  const open = () => {
    p = b.page();
    oldPageHead(p, o.ay, o.ref);
    p.text("Amount in `", 1849, 545, 28);
    p.text("Sl.No.", 222, 567, 28);
    p.text("Particulars", 443, 567, 28);
    p.text("Reporting Heads", 715, 567, 28);
    p.text("As provided by Taxpayer", 1665, 592, 27);
    p.text("As Computed u/s 143(1)", 1984, 592, 27);
    y = 614;
    half = 0;
  };
  open();
  for (const r of rows) {
    if (r.br) open();
    const lines = r.label ?? [];
    const n = Math.max(lines.length, 1);
    const mine = n === 1 ? 0 : n === 2 ? 24 : 39;
    y += half + (r.sl ? 71 : 61.5) + mine;
    half = mine;
    const offsets = n === 1 ? [0] : n === 2 ? [-16, 13] : [-29, 0, 29];
    if (r.sl) p.text(r.sl, 189, y, 28);
    if (r.head) (r.head.length === 1 ? [0] : [-15, 14]).forEach((dy, i) => p.centre(r.head[i], 497, y + dy, 28));
    const markX = r.depth === 1 ? 769 : 715;
    if (r.span) lines.forEach((l, i) => p.text(l, r.labelX ?? 328, y + (n === 1 ? 0 : [-15, 14][i]), 28));
    else if (r.sub) p.text(lines[0], 769, y, 28);
    else if (r.glued) p.text(`${r.mark} ${lines[0]}`, markX, y, 28);
    else {
      if (r.mark) p.text(r.mark, markX, y, 28);
      const x = r.labelX ?? (r.mark ? markX + 54 : 715);
      lines.forEach((l, i) => p.text(l, x, y + offsets[i], 28));
    }
    if (r.f !== undefined) p.right(r.f, OLD.filed, y, 26);
    if (r.c !== undefined) p.right(r.c, OLD.computed, y, 26);
    if (r.link) r.link.forEach(([x, dy, str]) => p.text(str, x, y + dy, 24));
  }
}

function oldNotesPage(b, o, lines) {
  const p = b.page();
  oldPageHead(p, o.ay, o.ref);
  p.text("Notes:", 141, 541, 28);
  lines.forEach((l, i) => {
    p.text(`${i + 1}.`, 141, 610 + 79 * i, 26);
    p.text(l, 178, 610 + 79 * i, 26);
  });
  p.text("To file a Rectification Request", 141, 1133, 28);
  p.text("1", 288, 1233, 28);
  p.text("2", 1024, 1233, 28);
  p.text("www.incometax.gov.in", 377, 1263, 28);
  p.text("Log on to www.incometax.gov.in with", 337, 1511, 28);
  p.text("Click on 'Rectification' under", 1129, 1511, 28);
}

function oldMismatchPage(b, o, row) {
  const p = b.page();
  oldPageHead(p, o.ay, o.ref);
  p.text("Mismatch between Tax Credits claimed and allowed.", 834, 771, 30);
  p.text("Table B : Details of Unmatched TDS/ TCS", 148, 876, 28);
  [[316, "TAN of the Deductor /"], [645, "Year of Deduction"], [930, "TDS Credit relating"], [1255, "Amount of"], [1465, "Amount of"], [1675, "Amount of"], [1861, "Reason for Mismatch"]].forEach(([x, s]) => p.text(s, x, 975, 26));
  [[188, "Sl.No."], [645, "of TDS/ TCS"], [930, "to PAN"], [1272, "TDS/TCS"], [1482, "TDS/TCS"], [1691, "TDS/TCS"]].forEach(([x, s]) => p.text(s, x, 998, 26));
  p.text("PAN of the Buyer", 316, 1011, 26);
  [[1285, "Claimed"], [1487, "Matched"], [1682, "Mismatch"]].forEach(([x, s]) => p.text(s, x, 1033, 26));
  p.text("Form 26AS contains partial amount", 1853, 1111, 26);
  p.text("of TDS/TCS with respect to the", 1860, 1140, 26);
  p.text("1", 188, 1160, 26);
  p.text("ABCD01234E", 316, 1160, 26);
  p.text(row.year, 645, 1160, 26);
  p.text(PAN, 930, 1160, 26);
  p.right(row.claimed, 1386, 1160, 26);
  p.right(row.matched, 1595, 1160, 26);
  p.right(row.mismatch, 1806, 1160, 26);
  p.text("TAN mentioned in schedule TDS 1/", 1853, 1160, 26);
  p.text("TDS 2/ TCS", 1853, 1198, 26);
}

function oldRebatePage(b, o, rows) {
  const p = b.page();
  oldPageHead(p, o.ay, o.ref, { y0: 41 });
  p.text("Computation of 87A Rebate", 148, 512, 30);
  p.text("Sl.No.", 188, 621, 28);
  p.text("Particulars", 363, 621, 28);
  p.text("Amount", 2188, 621, 28);
  rows.forEach(([label, amount], i) => {
    const y = 721 + 69.5 * i;
    p.text(String(i + 1).padStart(2, "0"), 188, y, 28);
    p.text(label, 363, y, 28);
    p.right(amount, 2284, y, 26);
  });
}

const row = (sl, label, f, c, more = {}) => ({ sl, label: Array.isArray(label) ? label : [label], f, c, ...more });
const sub = (mark, label, f, c, more = {}) => ({ mark, label: Array.isArray(label) ? label : [label], f, c, ...more });

/** The computation as the forms for A.Y. 2023-24 to 2025-26 number it; `v` holds the figures as [filed, computed]. */
function rows2023(v, tail) {
  const z = ["0", "0"];
  const r = (sl, label, k, more) => row(sl, label, ...(v[k] ?? z), more);
  const s = (mark, label, k, more) => sub(mark, label, ...(v[k] ?? z), more);
  return [
    r("01", "Salaries", "salary", { head: ["HEADS OF INCOME"] }),
    r("02", "Income from house property", "house"),
    r("03", "Profit and gains from business or profession", "business"),
    r("04", "Capital gains", "gains"),
    r("05", "Income from other sources", "other"),
    r("06", "Intra head adjustments of current year losses", "intra"),
    r("07", "Total (after intra head adjustments) [7=(1+2+3+4+5)]", "gross"),
    r("08", "Losses of current year set off against 7", "setOff"),
    // the form for an updated return prints row 11 before rows 09 and 10
    ...(v.outOfOrder ? [r("11", "Gross total income (including special income) [11=(9-10)]", "gross")] : []),
    r("09", "Balance after set off of current year losses (7 - 8)", "gross"),
    r("10", "Brought forward losses to be set off against 9", "brought"),
    ...(v.outOfOrder ? [] : [r("11", "Gross total income (including special income) [11=(9-10)]", "gross")]),
    { sl: "12", head: ["SPECIAL INCOME"], ...s("(i)", "Income chargeable to tax at special rate u/s 115BBE", "bbe") },
    s("(ii)", "Income chargeable to tax at special rate other than section 115BBE", "special"),
    { sl: "13", head: ["DEDUCTIONS UNDER", "CHAPTER VIA"], ...s("(a)", "Part-B, CA and D of Chapter VI-A", "deductions") },
    s("(b)", "Part-C of Chapter VI-A", "partC"),
    s("(c)", "Total (13a + 13b)", "deductions"),
    r("14", "Deduction u/s 10AA", "aa"),
    r("15", "Total income [11-13(c)-14]", "total"),
    r("16", "Income which is included in 15 and chargeable to tax at special rates", "special"),
    r("17", "Net agricultural income/ any other income for rate purpose", "agri"),
    r("18", "Aggregate income [18=(15-16+17)]", "slab"),
    r("19", "Losses of current year to be carried forward", "carried"),
    r("20", "Deemed income u/s 115JC", "deemed"),
    { sl: "21", head: ["TAX DETAILS U/S 115JC"], ...s("(a)", "Tax payable on deemed total income u/s 115JC", "amt") },
    s("(b)", "Surcharge [on (a)]", "amt"),
    s("(c)", "Health and education cess, @4% on (21a+21b) above", "amt"),
    s("(d)", "Total Tax Payable on deemed total income (21a+21b+21c)", "amt"),
    { sl: "22", head: ["TAX PAYABLE ON TOTAL", "INCOME"], ...s("(a)", "Tax at normal rates on 18 above", "taxNormal") },
    s("(b)", "Tax at special rates", "taxSpecial"),
    s("(c)", "Rebate on agricultural income", "agri"),
    s("(d)", "Tax Payable on Total Income (22a+22b-22c)", "tax"),
    s("(e)", "Rebate u/s 87A", "rebate"),
    s("(f)", "Tax Payable after Rebate (22d-22e)", "tax"),
    { mark: "(g)", label: ["Surcharge"] },
    { sub: true, label: ["Surcharge computed before marginal relief"] },
    s("(i)", "25% of Tax on income offered u/s 115BBE", "sur", { depth: 1 }),
    s("(ii)", "10% or 15% as applicable (refer instruction)", "sur", { depth: 1 }),
    { mark: "(iii) ", depth: 1, label: ["On [(22f) - (17ii) of Schedule SI - tax on income referred in 22g(ii)", "above)]"] },
    { sub: true, label: ["Surcharge after marginal relief (if any)"] },
    s("(ia)", "25% of Tax on Income chargeable u/s 115BBE", "sur", { depth: 1, glued: true, br: true }),
    s("(iia)", "On the components mentioned that (ii) and (iii) above", "sur", { depth: 1, glued: true }),
    s("(iv)", "Total (ia + iia)", "sur", { depth: 1, glued: true }),
    s("(h)", "Health and education cess @ 4% on (22f+ 22g(iv))", "cess"),
    s("(i)", "Gross Tax Liability [22i=(22f+22g(iv)+22h)]", "liability"),
    r("23", "Gross tax payable (higher of 21d and 22i)", "liability"),
    s("(a)", ["Tax on income without including income on perquisites referred in", "section 17(2)(vi) received from employer, being an eligible start-up", "referred to in section 80-IAC (23-3b)"], "liability"),
    s("(b)", ["Tax deferred - relatable to income on perquisites referred in section", "17(2)(vi) received from employer, being an eligible start-up referred to", "in section 80-IAC (Schedule Salary)"], "deferred"),
    s("(c)", ["Tax deferred from earlier years but payable during current AY (total of", "col 7 of schedule Tax deferred on ESOP)"], "deferred"),
    r("24", ["Credit u/s 115JD of tax paid in earlier years (applicable if 22i is more than", "21d) (5 of Schedule AMTC)"], "credit"),
    r("25", "Tax payable after credit u/s 115JD [25=(23a+23c-24)]", "liability"),
    { sl: "26", head: ["TAX RELIEF"], ...s("(a)", "Section 89", "relief") },
    s("(b)", "Section 90/90A", "relief"),
    s("(c)", "Section 91", "relief"),
    s("(d)", "Total Tax Relief [26d=(26a+26b+26c)]", "relief"),
    r("27", "Net tax liability [27=(25-26d)]", "liability", { head: ["INCOME TAX LIABILITY"] }),
    { sl: "28", head: ["INTEREST AND FEE", "PAYABLE"], ...s("(a)", "Interest u/s 234A", "a234") },
    s("(b)", "Interest u/s 234B", "b234"),
    s("(c)", "Interest u/s 234C", "c234"),
    s("(d)", "Fee u/s 234F", "f234"),
    s("(e)", "Total Interest and fee payable[28e=(28a+28b+28c+28d)]", "interest"),
    r("29", "Aggregate liability [29=(27+28e)]", "aggregate"),
    { sl: "30", head: ["TAXES PAID"], ...s("(a)", "Advance Tax", "advance") },
    s("(b)", "TDS", "tds"),
    s("(c)", "TCS", "tcs"),
    s("(d)", "Self Assessment Tax", "self"),
    s("(e)", "Total Taxes Paid [30e=(30a+30b+30c+30d)]", "paid", v.variance ? { link: [[1538, -14, "Click here for"], [1509, 13, "variance details"]] } : {}),
    ...tail,
  ];
}

// -- 2020_like, and misread_like made from it ---------------------------------------------------------------------------------

function order2020(file, twist = {}) {
  const b = book(file, OLD.size, OLD.footer);
  const o = { ay: "2020-21", ref: "CPC/2021/A2/0000000000" };
  const total = twist.firstPageTotal ?? "4,28,500";
  oldHindiPage(b, o.ay, o.ref, "ITR2 Original", [[total, "4,28,500"], ["9,282", "9,282"], ["0", "0"], ["9,290", "9,290"], ["10", "10"], ["0", "0"]]);
  oldFirstPage(b, {
    ...o,
    outcome: [[430, 1012, "Your Return for A.Y. 2020-21 has been processed."], [879, 1091, "There is no payment due."]],
    cells: [
      [[244, "ITR Form Type", "ITR2 Original"], [761, "Status", "Individual"], [1260, "Intimation Order Date", "23/03/2021"], [1904, "Date of Filing", "03/12/2020"]],
      [[244, "Due Date", "10/01/2021"], [761, "Extended Due Date", "10/01/2021"]],
    ],
    summary: [
      ["Income Details", "Total Income", total, "4,28,500"],
      ["Tax Details", "Tax Liability after relief", "9,282", "9,282"],
      ["Interest and Fee Payable", "Total Interest And Fee ( 234A, 234B, 234C & 234F )", "0", "0"],
      ["Pre-paid Taxes", "Total Taxes Paid ( Advance Tax, TDS, TCS, Self Assessment Tax )", "9,290", "9,290"],
      ["Balance", null, "10", "10"],
      ["Net Amount Payable / Refundable", null, "0", "0"],
    ],
    note: "The balance payable amount below Rs.100 is not required to be paid now.",
  });
  const rows = [
    row("01", "Salaries", "3,50,000", "3,50,000", { head: ["HEADS OF INCOME"] }),
    row("02", "Income from house property", "84,000", "84,000"),
    row("03", "Income from capital gains", "0", "0"),
    row("04", "Income from other sources", "12,000", "12,000"),
    row("05", "Intra head adjustments of current year losses", "0", "0"),
    row("06", "Total of head wise income [6=(1+2+3+4)-5]", "4,46,000", "4,46,000"),
    row("07", "Losses of current year set off against 6", "0", "0"),
    row("08", "Balance after set off current year losses(6-7)", "4,46,000", "4,46,000"),
    row("09", "Brought forward losses set off against 8", "0", "0"),
    row("10", "Gross Total Income [10=(8-9)]", "4,46,000", "4,46,000"),
    { sl: "11", head: ["SPECIAL INCOME"], ...sub("(i)", "Income chargeable to tax at special rate u/s 115BBE", "0", "0") },
    sub("(ii)", "Income chargeable to tax at special rate other than section 115BBE", "0", "0"),
    row("12", "Total Deductions Under Chapter VI-A", "17,500", "17,500", { head: ["CHAPTER VI-A"] }),
    row("13", "Total Income [13=(10-12)]", "4,28,500", "4,28,500"),
    row("14", ["Income which is included in 13 and chargeable to tax at special rates (total", "of column (i) of schedule SI)"], "0", "0"),
    row("15", "Net agricultural income/ any other income for rate purpose", "0", "0"),
    // left at 0 by the taxpayer, where the formula gives the total income
    row("16", "Aggregate Income [16=(13-14+15)]", "0", "4,28,500"),
    row("17", "Loss of current year to be carried forward", "0", "0"),
    row("18", "Deemed income under section 115JC", "4,28,500", "4,28,500"),
    row("19", "Tax at normal rates on 16", "8,925", "8,925", { head: ["TAX DETAILS"] }),
    { sl: "20", ...sub("(i)", "Tax on 115BBE", "0", "0") },
    sub("(ii)", "Other than section 115BBE", "0", "0"),
    row("21", "Rebate on agricultural income", "0", "0"),
    row("22", "Tax Payable on Total Income [22=(19+20(i)+20(ii)-21)]", "8,925", "8,925"),
    row("23", "Rebate u/s 87A", "0", "0"),
    row("24", "Tax Payable after Rebate [24=(22-23)]", "8,925", "8,925"),
    { sl: "25", label: ["Surcharge"] },
    sub("(i)", "25% of Tax on Income chargeable u/s 115BBE", "0", "0"),
    sub("(ii)", ["10% or 15% as applicable of 2(ii), 3(ii), 8(ii), 11(ii), 21(ii), 23(ii) of", "Schedule SI"], "0", "0"),
    { mark: "(iii)", glued: true, label: ["On [(25) - (16(ii), 2(ii), 3(ii), 8(ii), 11(ii), 21(ii), 23(ii) of Schedule SI)]"] },
    sub("(iv)", "Total ( i + ii +iii)", "0", "0", { glued: true }),
    row("26", "Health and Education Cess @ 4% on [24+25(iv)]", "357", "357"),
    row("27", "Gross tax liability [(27=24+25(iv)+26)]", "9,282", "9,282"),
    row("28", "Relief u/s 89", "0", "0", { head: ["TAX RELIEF"] }),
    row("29", "Relief u/s 90/90A", "0", "0"),
    row("30", "Relief u/s 91", "0", "0"),
    row("31", "Total tax relief [31=(28+29+30)]", "0", "0"),
    row("32", "Net tax liability [32=(27-31)]", "9,282", "9,282", { head: ["TOTAL INCOME TAX", "LIABILITY"] }),
    { sl: "33", br: true, head: ["INTEREST AND FEE", "PAYABLE"], ...sub("(a)", "Interest u/s 234A", "0", "0") },
    sub("(b)", "Interest u/s 234B", "0", "0"),
    sub("(c)", "Interest u/s 234C", "0", "0"),
    sub("(d)", "Fee u/s 234F", "0", "0"),
    sub("(e)", "Total Interest And Fee Payable [33e=(33(a)+33(b)+33(c)+33(d)]", "0", "0"),
    row("34", "Aggregate income tax liability [34=(32+33e)]", "9,282", "9,282"),
    { sl: "35", head: ["PRE-PAID TAXES"], ...sub("(a)", "Advance Tax", "0", "0") },
    sub("(b)", "TDS", "9,290", "9,290"),
    sub("(c)", "TCS", "0", "0"),
    sub("(d)", "Self Assessment Tax", "0", "0"),
    sub("(e)", "Total tax paid [35e= {35(a)+35(b)+35(c)+35(d)}]", "9,290", "9,290"),
    { sl: "36", head: ["Balance"], f: "10", c: "10" },
  ];
  oldTablePages(b, o, twist.without ? rows.filter((r) => r.sl !== twist.without) : rows);
  b.end(twist.printedPages);
}

// -- 2022_like ------------------------------------------------------------------------------------------------------------------

function order2022(file) {
  const b = book(file, OLD.size, OLD.footer);
  const o = { ay: "2022-23", ref: "CPC/2223/A3/0000000000" };
  oldHindiPage(b, o.ay, o.ref, "ITR3 Original", [["No", "No"], ["7,66,500", "7,81,500"], ["67,132", "69,472"], ["1,210", "1,150"], ["84,000", "84,000"], ["15,658", "13,650"]]);
  oldFirstPage(b, {
    ...o,
    outcome: [[582, 933, "You have a Refund for A.Y. 2022-23"], [456, 1128, "* Amount of Refund :"], [854, 1128, "` 13,650"], [1261, 1128, "Refund Sequence No :"], [1707, 1128, "0000000000"]],
    cells: [
      [[244, "ITR Form Type", "ITR3 Original"], [761, "Date of Filing", "08/07/2022"], [1260, "Intimation Order Date", "28/07/2022"]],
      [[244, "Due Date", "31/07/2022"], [761, "Extended Due Date", "31/07/2022"], [1260, "Status", "Individual"], [1850, "Residential status", "Resident"]],
    ],
    summary: [
      ["Taxation option", "Opted for 115BAC", "No", "No"],
      ["Income Details", "Total Income", "7,66,500", "7,81,500"],
      ["Tax Details", "Tax Liability after relief", "67,132", "69,472"],
      ["Interest and Fee Payable", "Total Interest And Fee ( 234A, 234B, 234C & 234F )", "1,210", "1,150"],
      ["Pre-paid Taxes", "Total Taxes Paid ( Advance Tax, TDS, TCS, Self Assessment Tax )", "84,000", "84,000"],
      ["Refund Details", "Refund Amount (Including 244A interest)", "15,658", "13,650"],
    ],
    note: "Refund will be credited to your bank account within 15 days from the date of receipt of intimation.",
  });
  oldTablePages(b, o, [
    row("01", "Salary", "0", "0", { head: ["HEADS OF INCOME"] }),
    row("02", "Income from house property", "1,20,000", "1,20,000"),
    row("03", "Profit and gains from business or profession", "6,40,000", "6,40,000"),
    row("04", "Capital gains", "25,000", "25,000"),
    row("05", "Income from other sources", "31,504", "31,504"),
    row("06", "Intra head adjustments of current year losses", "0", "0"),
    row("07", "Total (after intra head adjustments) [7=(1+2+3+4+5)]", "8,16,504", "8,16,504"),
    row("08", "Losses of current year set off against 7", "0", "0"),
    row("09", "Balance after set off of current year losses (7 - 8)", "8,16,504", "8,16,504"),
    row("10", "Brought forward losses to be set off against 9", "0", "0"),
    row("11", "Gross total income (including special income) [11=(9-10)]", "8,16,504", "8,16,504"),
    { sl: "12", head: ["SPECIAL INCOME"], ...sub("(i)", "Income chargeable to tax at special rate u/s 115BBE", "0", "0") },
    sub("(ii)", "Income chargeable to tax at special rate other than section 115BBE", "25,000", "40,000"),
    { sl: "13", head: ["DEDUCTIONS UNDER", "CHAPTER VIA"], ...sub("(a)", "Part-B, CA and D of Chapter VI-A", "50,000", "50,000") },
    sub("(b)", "Part-C of Chapter VI-A", "0", "0"),
    sub("(c)", "Total (13a + 13b)", "50,000", "50,000"),
    row("14", "Deduction u/s 10AA", "0", "0"),
    // the department's total income is not what the row's formula gives
    row("15", "Total income [11-13(c)-14]", "7,66,500", "7,81,500"),
    row("16", "Income which is included in 15 and chargeable to tax at special rates", "25,000", "40,000"),
    row("17", "Net agricultural income/ any other income for rate purpose", "0", "0"),
    row("18", "Aggregate income [18=(15-16+17)]", "7,41,500", "7,41,500"),
    row("19", "Losses of current year to be carried forward", "0", "0"),
    row("20", "Deemed income u/s 115JC", "7,66,500", "7,66,504"),
    { sl: "21", head: ["TAX PAYABLE ON TOTAL", "INCOME"], ...sub("(a)", "Tax at normal rates on 18 above", "60,800", "60,800") },
    sub("(b)", "Tax at special rates", "3,750", "6,000"),
    sub("(c)", "Rebate on agricultural income", "0", "0"),
    sub("(d)", "Tax Payable on Total Income (21a+21b-21c)", "64,550", "66,800"),
    sub("(e)", "Rebate u/s 87A", "0", "0"),
    sub("(f)", "Tax Payable after Rebate (21d-21e)", "64,550", "66,800"),
    { mark: "(g)", label: ["Surcharge"] },
    { sub: true, label: ["Surcharge computed before marginal relief"] },
    sub("(i)", "25% of Tax on income offered u/s 115BBE in Schedule SI", "0", "0", { depth: 1 }),
    sub("(ii)", ["10% or 15%, as applicable of 2(ii), 3(ii), 9(ii), 12(ii), 22(ii), 24(ii) of", "Schedule SI"], "0", "0", { depth: 1 }),
    sub("(iii)", "On [(21f) - (17(ii), 2(ii), 3(ii), 9(ii), 12(ii), 22(ii), 24(ii) of Schedule SI)]", "0", "0", { depth: 1, glued: true }),
    { sub: true, label: ["Surcharge after marginal relief (if any)"] },
    sub("(ia)", "25% of Tax on Income chargeable u/s 115BBE", "0", "0", { depth: 1, glued: true, br: true }),
    sub("(iia)", "On the components mentioned that (ii) and (iii) above", "0", "0", { depth: 1, glued: true }),
    sub("(iv)", "Total (ia + iia)", "0", "0", { depth: 1, glued: true }),
    sub("(h)", "Health and education cess @ 4% on (21f+ 21g(iv))", "2,582", "2,672"),
    sub("(i)", "Gross Tax Liability [21i=(21f+21g(iv)+21h)]", "67,132", "69,472"),
    { sl: "22", head: ["TAX RELIEF"], ...sub("(a)", "Section 89", "0", "0") },
    sub("(b)", "Section 90/90A", "0", "0"),
    sub("(c)", "Section 91", "0", "0"),
    sub("(d)", "Total [22d=(22a+22b+22c)]", "0", "0"),
    row("23", "Net tax liability [23=(21i-22d)]", "67,132", "69,472", { head: ["INCOME TAX LIABILITY"] }),
    { sl: "24", head: ["INTEREST AND FEE", "PAYABLE"], ...sub("(a)", "Interest u/s 234A", "0", "0") },
    sub("(b)", "Interest u/s 234B", "0", "0"),
    sub("(c)", "Interest u/s 234C", "1,210", "1,150"),
    sub("(d)", "Fee u/s 234F", "0", "0"),
    sub("(e)", "Total Interest and fee [24e=(24a+24b+24c+24d)]", "1,210", "1,150"),
    row("25", "Aggregate liability [25=(23+24e)]", "68,342", "70,622"),
    { sl: "26", head: ["PRE-PAID TAXES"], ...sub("(a)", "Advance tax", "20,000", "20,000") },
    sub("(b)", "TDS", "64,000", "64,000"),
    sub("(c)", "TCS", "0", "0"),
    sub("(d)", "Self assessment tax", "0", "0"),
    sub("(e)", "Total Taxes Paid [26e=(26a+26b+26c+26d)]", "84,000", "84,000"),
    row("27", "Refund amount [27=(26e-25)]", "15,658", "13,378", { head: ["REFUND"] }),
    row("28", "Delay attributable to Taxpayer (in months)", "N/A", "0"),
    row("29", "Interest u/s 244A on refund (on item 27 above after considering item 28)", "N/A", "267"),
    row("30", ["TDS deducted on interest paid u/s 244A (on item 29 above and for", "NON-RESIDENT only)"], "N/A", "0"),
    row("31", "Total income tax refund [31=(27+29-30)]", "N/A", "13,645"),
    { sl: "32", span: true, label: ["Less: Amount of refund adjusted against demand(s) of earlier AY(s) and interest payable under section", "220(2) after following due process under section 245."], c: "0" },
    { sl: "33", span: true, label: ["Net Amount Refundable 33=(31-32)"], c: "13,650" },
  ]);
  oldNotesPage(b, o, [
    "Interest u/s 244A of the Income Tax Act, 1961 is computed up to the date of issue of the refund.",
    "The refund determined in this intimation, along with interest u/s 244A is subject to adjustment of arrear demand, if any, u/s 245.",
    "If you consider that any part of this intimation requires to be rectified, you may request for a rectification u/s 154 of the Income Tax Act 1961.",
  ]);
  b.end();
}

// -- updated_like ---------------------------------------------------------------------------------------------------------------

function orderUpdated(file) {
  const b = book(file, OLD.size, OLD.footer);
  const o = { ay: "2025-26", ref: "CPC/2526/B3/0000000000" };
  oldHindiPage(b, o.ay, o.ref, "ITR3 Updated", [["7,30,000", "7,30,000"], ["8,125", "8,550"], ["8,125", "8,125"], ["0", "385"]]);
  oldFirstPage(b, {
    ...o,
    outcome: [[582, 933, "You have a Demand for A.Y. 2025-26"], [456, 1128, "Amount of Demand :"], [853, 1128, "` 385"], [1261, 1128, "Demand Reference No :"], [1707, 1128, "0000000000000000T"]],
    cells: [
      [[244, "ITR Form Type", "ITR 3 Updated Return"], [871, "Date of Filing of Updated Return:", "19/05/2026"], [1461, "Intimation Order Date", "14/10/2026"]],
      [[261, "Status", "Individual"], [875, "Residential status", "Resident"]],
    ],
    summary: [
      ["Income Details", "Updated Income", "7,30,000", "7,30,000"],
      ["Tax Details", "Tax liability (Including additional Income Tax)", "8,125", "8,550"],
      ["Pre-paid Taxes", "Total Tax paid u/s 140B", "8,125", "8,125"],
      ["Tax Payable", "Net Amount Payable", "0", "385", "Click Here to E-PAY TAX"],
    ],
    note: "This intimation may be treated as a notice of demand u/s 156 of the Income Tax Act, 1961.",
  });
  const at = { labelX: 822 };
  oldTablePages(b, o, [
    { sl: "01", head: ["HEADS OF INCOME"], mark: "(A)", label: ["Heads of Income"], ...at },
    sub("(a)", "Income from Salary", "0", "0", { depth: 1 }),
    sub("(b)", "Income from House Property", "0", "0", { depth: 1 }),
    sub("(c)", "Income from Business or Profession", "0", "0", { depth: 1 }),
    sub("(d)", "Income from capital gains", "0", "0", { depth: 1 }),
    sub("(e)", "Income from Other sources", "30,000", "30,000", { depth: 1 }),
    sub("(f)", "Total Additional Income (a+b+c+d+e)", "30,000", "30,000", { depth: 1 }),
    sub("(B)", ["Total income as per last valid return (Only in cases where the", "Income Tax return has been previously filed)"], "7,00,000", "7,00,000", at),
    row("02", "Total income As per Part-BTI", "7,30,000", "7,30,000", at),
    row("03", ["Amount payable, if any (To be taken from the 'Amount payable' of", "Part B-TTI of the updated ITR)"], "6,500", "6,800", at),
    row("04", ["Amount refundable, if any (To be taken from 'Refund' of Part B-TTI", "of the updated ITR)"], "0", "0", at),
    row("05", ["Amount payable on the basis of last valid return (only in", "applicable cases)"], "0", "0", at),
    { sl: "06", ...sub("(i)", "Refund claimed as per last valid return, if any", "0", "0", at) },
    sub("(ii)", ["Total Refund issued as per last valid return, if any (including", "interest u/s 244A received)"], "0", "40", at),
    row("07", "Fee for default in furnishing return of income u/s 234F", "0", "0", at),
    row("08", ["Regular Assessment Tax, if any (in applicable cases)[Please", "mention the tax paid if any which is over and above the tax payable", "declared in sl.no.5 ]"], "0", "0", at),
    { sl: "09", label: ["Aggregate liability on additional income,"], ...at },
    // one of the two is the taxpayer's case; the other is left at 0
    sub("(a)", "In Case Refund Has Been Issued (3+6ii-(5+8+4))", "0", "6,840", { depth: 1 }),
    sub("(b)", "In case Refund has not been issued (3+6i-(5+8+4))", "6,500", "0", { depth: 1 }),
    row("10", ["Additional income-tax liability on updated income [25% or 50% or", "60% or 70% of (9-7)]"], "1,625", "1,710", at),
    row("11", "Amount payable (9+10)", "8,125", "8,550", at),
    row("12", "Tax Paid u/s 140B", "8,125", "8,125", at),
    row("13", "Balance Tax Payable (11-12)", "0", "425", at),
    { sl: "14", span: true, labelX: 310, label: ["Net Amount Payable (13-6ii+5)"], c: "385", link: [[1400, 0, "Click Here to E-PAY TAX"]] },
  ]);
  oldTablePages(
    b,
    o,
    rows2023(
      {
        outOfOrder: true,
        variance: true,
        business: ["6,50,000", "6,50,000"],
        other: ["1,10,002", "1,10,002"],
        gross: ["7,60,002", "7,60,002"],
        deductions: ["30,000", "30,000"],
        total: ["7,30,000", "7,30,000"],
        slab: ["7,30,000", "7,30,000"],
        deemed: ["7,30,000", "7,30,000"],
        taxNormal: ["58,500", "58,498"],
        tax: ["58,500", "58,498"],
        cess: ["2,340", "2,340"],
        liability: ["60,840", "60,838"],
        b234: ["2,100", "2,400"],
        c234: ["600", "600"],
        interest: ["2,700", "3,000"],
        aggregate: ["63,540", "63,838"],
        tds: ["12,001", "12,000"],
        self: ["45,000", "45,000"],
        paid: ["57,001", "57,000"],
      },
      [],
    ),
  );
  oldNotesPage(b, o, [
    "The present updated return of income has been filed under self-certification by the taxpayer.",
    "This intimation may be treated as a notice of demand u/s 156 of the Income Tax Act, 1961.",
    "If you consider that any part of this intimation requires to be rectified, you may request for a rectification u/s 154 of the Income Tax Act 1961.",
  ]);
  oldMismatchPage(b, o, { year: "2024", claimed: "12,001", matched: "12,000", mismatch: "1" });
  // the challan filled in for paying the demand: a page with no title
  const p = b.page();
  p.text("Name", 155, 122, 28);
  p.text(`: ${NAME}`, 283, 122, 28);
  p.text("CHALLAN NO./ITNS 280", 149, 641, 28);
  p.text("Click Here to E-PAY TAX", 2040, 641, 28);
  p.text("Tax Applicable (Tick One)*", 199, 757, 28);
  p.text("Details of Payments", 199, 1300, 28);
  p.text("Amount (In Rs.Only)", 1380, 1354, 28);
  p.text("Income Tax", 199, 1413, 28);
  p.text("385", 1550, 1413, 28);
  p.text("Total", 199, 1818, 28);
  p.text("385", 1550, 1818, 28);
  p.text("for the Assessment Year______________________", 199, 3230, 28);
  p.text("2025-26", 592, 3230, 28);
  b.end();
}

// -- revised_like ---------------------------------------------------------------------------------------------------------------

function orderRevised(file) {
  const b = book(file, OLD.size, OLD.footer);
  const o = { ay: "2024-25", ref: "CPC/2425/V3/0000000000" };
  oldHindiPage(b, o.ay, o.ref, "ITR3 Revised", [["No", "No"], ["12,40,000", "12,40,000"], ["99,840", "99,840"], ["0", "0"], ["99,865", "99,864"], ["0", "20"], ["0", "0"]]);
  oldFirstPage(b, {
    ...o,
    outcome: [[430, 933, "Your Return for A.Y. 2024-25 has been processed."], [879, 1012, "There is no payment due."]],
    cells: [
      [[244, "ITR Form Type", "ITR3 Revised"], [746, "Date of Filing Revised Return", "26/11/2024"], [1338, "Intimation Order Date", "14/01/2025"], [1889, "Due Date for Filing Original Return", "31/07/2024"]],
      [[244, "Extended Due Date", "31/07/2024"], [746, "Date of Filing Original Return", "05/07/2024"], [1338, "Status", "Individual"], [1889, "Residential Status", "Resident"]],
    ],
    summary: [
      ["Taxation option", "Opting out of new tax regime as per sec. 115BAC(6)", "No", "No"],
      ["Income Details", "Total Income", "12,40,000", "12,40,000"],
      ["Tax Details", "Tax Liability after relief", "99,840", "99,840"],
      ["Interest and Fee Payable", "Total Interest And Fee ( 234A, 234B, 234C & 234F )", "0", "0"],
      ["Pre-paid Taxes", "Total Taxes Paid ( Advance Tax, TDS, TCS, Self Assessment Tax )", "99,865", "99,864"],
      ["Balance", null, "0", "20"],
      ["Net Amount Payable / Refundable", null, "0", "0"],
    ],
    note: "Refunds will be issued only for amounts exceeding Rs. 100",
  });
  oldTablePages(
    b,
    o,
    rows2023(
      {
        salary: ["11,00,000", "11,00,000"],
        gains: ["90,000", "90,000"],
        other: ["50,003", "50,003"],
        gross: ["12,40,003", "12,40,003"],
        special: ["90,000", "90,000"],
        total: ["12,40,000", "12,40,000"],
        slab: ["11,50,000", "11,50,000"],
        taxNormal: ["82,500", "82,500"],
        taxSpecial: ["13,500", "13,500"],
        tax: ["96,000", "96,000"],
        cess: ["3,840", "3,840"],
        liability: ["99,840", "99,840"],
        aggregate: ["99,840", "99,840"],
        tds: ["99,865", "99,864"],
        paid: ["99,865", "99,864"],
      },
      [
        { sl: "31", head: ["Balance"], f: "0", c: "20" },
        { sl: "32", label: ["Adjustment of refund(s) issued / payment(s) made as per the previous order(s)"], labelX: 822 },
        sub("(a)", "Total income tax refund(s) already issued as per the previous order(s)", undefined, "0"),
        sub("(b)", "Payment(s) made against demand(s) raised by the previous order(s)", undefined, "0"),
        row("33", "Net amount refundable after considering refunds issued earlier [33=(31-32(a)+32(b))]", undefined, "20"),
        { sl: "34", span: true, label: ["Less: Amount of refund adjusted against demand(s) of earlier AY(s) and interest payable under section", "220(2) after following due process under section 245(1)."], c: "0" },
        { sl: "35", span: true, label: ["Balance refundable (33 - 34)"], c: "20" },
        { sl: "36", span: true, label: ["Balance (after adjustment(s), if any)"], c: "0" },
      ],
    ),
  );
  oldMismatchPage(b, o, { year: "2023", claimed: "99,865", matched: "99,864", mismatch: "1" });
  oldRebatePage(b, o, [
    ["Total income as computed", "12,40,000"],
    ["Less: Income chargeable at special rates", "90,000"],
    ["Balance income taxable at slab rate and thus eligible for 87A rebate (1-2)", "11,50,000"],
    ["Eligible 87A rebate on the income as per Sr no 3", "0"],
  ]);
  b.end();
}

// -- The newer printing (from A.Y. 2026-27): an A4 page in points, everything at 7 ------------------------------------------------

const NEW = { size: [595.28, 841.89], footer: { x: 520, y: 824.5, s: 6 }, filed: 468.5, computed: 550.6 };

function newPageHead(p, ay, first) {
  p.text("Intimation u/s 143(1)", 40, 41, 9);
  p.text("Name", 45, first ? 84 : 89, 7);
  p.text(`: ${NAME}`, 85, first ? 84 : 89, 7);
  const y = first ? 152 : 101;
  p.text("PAN", 45, y, 7);
  p.text(`: ${PAN}`, 74, y, 7);
  p.text("Assessment Year", 159, y, 7);
  p.text(`: ${ay}`, 215, y, 7);
  p.text("Acknowledgement No", 282, y, 7);
  p.text(": 000000000000000", 350, y, 7);
}

function newTableHead(p, y, particularsX) {
  p.text("Amount in Rs.", 459, y - 8, 7);
  p.text("Sl.No.", 46.2, y, 7);
  p.text("Particulars", particularsX, y, 7);
  p.text("Reporting Heads", 168, y, 7);
  p.text("As provided by", 423, y + 13, 7);
  p.text("As Computed u/s", 496, y + 13, 7);
  p.text("Taxpayer", 440.4, y + 21, 7);
  p.text("143(1)", 530, y + 21, 7);
}

function newTablePages(b, ay, rows) {
  let p = null;
  let y = 0;
  let grouped = false;
  const open = () => {
    p = b.page();
    newPageHead(p, ay, false);
    newTableHead(p, 139.2, 100.2);
    y = 160.3;
  };
  open();
  for (const r of rows) {
    if (r.br) open();
    const lines = r.label ?? [];
    // a wider gap where the "Particulars" column starts or ends a group
    y += r.head || (r.sl && grouped) ? 15.6 : 12.9;
    if (r.sl) grouped = Boolean(r.head);
    const x = r.span ? 80 : r.depth === 1 || (r.sub && r.depth !== 0) ? 178 : 168;
    const texts = lines.map((l, i) => (i === 0 && r.mark ? `${r.mark}${r.tight ? "" : " "}${l}` : l));
    let at = y;
    if (r.above) {
      p.text(texts[0], x, y, 7);
      at = y + 8.2;
      p.text(texts[1], x, at, 7);
    } else texts.forEach((l, i) => p.text(l, x, y + 8.2 * i, 7));
    if (r.sl) p.text(r.sl, 51.7, at, 7);
    if (r.head) r.head.forEach((h, i) => p.centre(h, 117, y + 8.5 * i, 7));
    if (r.f !== undefined) p.right(r.f, NEW.filed, at, 7);
    if (r.c !== undefined) p.right(r.c, NEW.computed, at, 7);
    y += 8.2 * (Math.max(lines.length, 1) - 1);
  }
}

function order2026(file) {
  const b = book(file, NEW.size, NEW.footer);
  const ay = "2026-27";
  const summary = [
    ["Taxation option", "Opting for Old Tax Regime", "No", "No"],
    ["Income Details", "Total Income", "19,00,000", "19,00,000"],
    ["Tax Details", "Tax Liability after relief", "2,28,280", "2,28,281"],
    ["Interest and Fee Payable", "Total Interest And Fee ( 234A, 234B, 234C, 234F & 234-I)", "0", "0"],
    ["Pre-paid Taxes", "Total Taxes Paid ( Advance Tax, TDS, TCS, Self Assessment Tax )", "2,50,000", "2,50,000"],
    ["Refund Details", "Refund Amount (Including 244A interest)", "21,720", "21,720"],
  ];
  // the Hindi copy's first page
  let p = b.page();
  p.text(HI.title, 32, 41, 9);
  p.text(HI.year, 163, 163, 7);
  p.text(": 2026-27", 197, 163, 7);
  p.text(HI.ref, 402, 163, 7);
  p.text(": CPC/2627/A3/0000000000", 443, 163, 7);
  p.text(`ITR ${HI.form}`, 60, 311, 7);
  p.text("ITR3", 60, 322, 7);
  p.text(HI.kind, 79, 322, 7);
  p.text(HI.sl, 49, 446, 7);
  p.text(HI.what, 75, 446, 7);
  p.text(HI.heads, 168, 446, 7);
  p.text(HI.filed, 421, 460, 7);
  p.text(HI.computed, 506, 460, 7);
  summary.forEach(([, , f, c], i) => {
    const y = 488 + 32.3 * i;
    p.text(String(i + 1).padStart(2, "0"), 51.7, y, 7);
    p.text(HI.row, 75, y, 7);
    p.text(HI.cell, 168, y, 7);
    p.right(f, NEW.filed, y, 7);
    p.right(c, NEW.computed, y, 7);
  });
  p.text("Click here for English version", 54, 766, 7);
  // the first English page
  p = b.page();
  newPageHead(p, ay, true);
  p.text("You have a Refund for A.Y. 2026-27", 156, 204, 12);
  p.text("Amount of Refund :", 110, 236, 10);
  p.text("Rs. 21,720", 209, 236, 10);
  p.text("Refund Sequence No :", 337, 236, 10);
  p.text("0000000000", 446, 236, 10);
  [[60, "ITR Form Type", "ITR3 Original"], [173, "Date of Filing", "08/07/2026"], [302, "Intimation Order Date", "05/10/2026"], [430, "Due Date", "31/08/2026"]].forEach(([x, label, value]) => {
    p.text(label, x, 297, 7);
    p.text(value, x, 305, 7);
  });
  [[60, "Extended Due Date", "31/08/2026"], [173, "Status", "Individual"], [302, "Residential Status", "Resident"]].forEach(([x, label, value]) => {
    p.text(label, x, 340, 7);
    p.text(value, x, 348, 7);
  });
  p.text("RETURN DETAILS", 40, 399, 8);
  newTableHead(p, 442, 75);
  summary.forEach(([what, head, f, c], i) => {
    const y = 483 + 33.2 * i;
    p.text(String(i + 1).padStart(2, "0"), 51.7, y, 7);
    p.text(what, 75, y, 7);
    p.text(head, 168, y, 7);
    p.right(f, NEW.filed, y, 7);
    p.right(c, NEW.computed, y, 7);
  });
  p.text("Note: Refund expected to be credited to your bank account within 15 days from the date of receipt of intimation.", 40, 694, 7);
  p.text("Centralized Processing Center", 441, 772, 7);
  p.text("Income Tax Department", 450, 780, 7);
  p.text("Bengaluru", 472, 788, 7);
  const z = ["0", "0"];
  const liability = ["2,28,280", "2,28,281"];
  const surcharge = [
    sub("(i)", "25% of 16 (ii) of Schedule SI", ...z, { depth: 1 }),
    sub("(ii)", "10% or 15% as applicable", ...z, { depth: 1 }),
    sub("(iii)", ["On [(22f) - (16(ii) of schedule SI - tax on income referred in", "22g(ii)above)]"], ...z, { depth: 1 }),
  ];
  newTablePages(b, ay, [
    row("01", "Salaries", "18,00,000", "18,00,000", { head: ["HEADS OF INCOME"] }),
    row("02", "Income from house property", ...z),
    row("03", "Profit and gains from business or profession", ...z),
    row("04", "Capital gains", "60,000", "60,000"),
    row("05", "Income from other sources", "40,003", "40,003"),
    row("06", "Intra head adjustments of current year losses", ...z),
    row("07", "Total of Head Wise Income [7=(1+2+3+4+5)]", "19,00,003", "19,00,003"),
    row("08", "Losses of current year to be set off against 7", ...z),
    row("09", "Balance after set off of current year losses (7 - 8)", "19,00,003", "19,00,003"),
    row("10", "Brought forward losses to be set off against 9", ...z),
    row("11", "Gross total income [11=(9-10)]", "19,00,003", "19,00,003"),
    { sl: "12", head: ["SPECIAL INCOME"], ...sub("(i)", "Income chargeable to tax at special rate u/s 115BBE", ...z) },
    sub("(ii)", ["Income chargeable to tax at special rate other than section", "115BBE"], "60,000", "60,000"),
    { sl: "13", head: ["DEDUCTIONS UNDER", "CHAPTER VIA"], ...sub("(a)", "Part-B, CA and D of Chapter VI-A", ...z) },
    sub("(b)", "Part-C of Chapter VI-A", ...z),
    sub("(c)", "Total (13a + 13b)", ...z),
    row("14", "Deduction u/s 10AA", ...z),
    row("15", "Total income [11-13(c)-14]", "19,00,000", "19,00,000"),
    row("16", "Income which is included in 15 and chargeable to tax at special rates", "60,000", "60,000"),
    row("17", "Net agricultural income/ any other income for rate purpose", ...z),
    row("18", "Aggregate income [18=(15-16+17)]", "18,40,000", "18,40,000"),
    row("19", "Losses of current year to be carried forward", ...z),
    row("20", "Deemed income u/s 115JC", ...z),
    { sl: "21", head: ["TAX DETAILS U/S 115JC"], ...sub("(a)", "Tax payable on deemed total income u/s 115JC", ...z) },
    sub("(b)", "Surcharge [on (a)] (if applicable)", ...z),
    sub("(c)", "Health and education cess, @4% on (21a+21b) above", ...z),
    sub("(d)", "Total Tax Payable on deemed total income (21a+21b+21c)", ...z),
    { sl: "22", head: ["TAX PAYABLE ON TOTAL", "INCOME"], ...sub("(a)", "Tax at normal rates on 18 of PartB-TI", "2,12,000", "2,12,001", { tight: true }) },
    sub("(b)", "Tax at special rates", "7,500", "7,500"),
    sub("(c)", "Rebate on agricultural income", ...z),
    sub("(d)", "Tax Payable on Total Income (22a+22b-22c)", "2,19,500", "2,19,501"),
    sub("(e)", "Rebate u/s 87A", ...z),
    sub("(f)", "Tax Payable after Rebate (22d-22e)", "2,19,500", "2,19,501"),
    { mark: "(g)", label: ["Surcharge"] },
    { sub: true, depth: 0, label: ["Surcharge computed before marginal relief"] },
    ...surcharge,
    { sub: true, label: ["Surcharge after marginal relief"] },
    ...surcharge,
    sub("(iv)", "Total (ia + iia)", ...z, { depth: 1 }),
    sub("(h)", "Health and education cess @ 4% on (22f+ 22g(iv))", "8,780", "8,780"),
    sub("(i)", "Gross Tax Liability [22i=(22f+22g(iv)+22h)]", ...liability),
    row("23", "Gross tax payable (higher of 21d and 22i)", ...liability),
    sub("(a)", ["Tax on income without including income on perquisites referred in", "section 17(2)(vi) received from employer, being an eligible start-up", "referred to in section 80-IAC"], ...liability, { br: true }),
    sub("(b)", ["Tax deferred - relatable to income on perquisites referred in", "section 17(2)(vi) received from employer, being an eligible start-up", "referred to in section 80-IAC"], ...z),
    sub("(c)", ["Tax deferred from earlier years but payable during current AY (total", "of col 7 of schedule Tax deferred on ESOP)"], ...z),
    row("24", "Credit u/s 115JD of tax paid in earlier years", ...z),
    row("25", "Tax payable after credit u/s 115JD (23a+23c-24)", ...liability),
    { sl: "26", head: ["TAX RELIEF"], ...sub("(a)", "Section 89", ...z) },
    sub("(b)", "Section 90/90A", ...z),
    sub("(c)", "Section 91", ...z),
    sub("(d)", "Total Tax Relief [26d=(26a+26b+26c)]", ...z),
    row("27", "Net tax liability [27=(25-26d)]", ...liability, { head: ["INCOME TAX LIABILITY"] }),
    { sl: "28", head: ["INTEREST AND FEE", "PAYABLE"], ...sub("(a)", "Interest u/s 234A", ...z) },
    sub("(b)", "Interest u/s 234B", ...z),
    sub("(c)", "Interest u/s 234C", ...z),
    sub("(d)", "Fee u/s 234F", ...z),
    sub("(e)", "Fee u/s 234-I", ...z),
    sub("(f)", "Total Interest and fee payable[28f=(28a+28b+28c+28d+28e)]", ...z),
    row("29", "Aggregate liability [29=(27+28f)]", ...liability),
    { sl: "30", head: ["TAXES PAID"], ...sub("(a)", "Advance Tax", ...z) },
    sub("(b)", "TDS", "2,50,000", "2,50,000"),
    sub("(c)", "TCS", ...z),
    sub("(d)", "Self Assessment Tax", ...z),
    sub("(e)", "Total Taxes Paid [30e=(30a+30b+30c+30d)]", "2,50,000", "2,50,000"),
    row("31", "Refund Amount [31=(30e-29)]", "21,720", "21,719", { head: ["REFUND"] }),
    row("32", "Delay attributable to taxpayer (in months)", "N/A", "0"),
    row("33", ["Interest u/s 244A on refund (on item 31 above after considering item", "32)"], "N/A", "0"),
    row("34", ["TDS deducted on interest paid u/s 244A (on item 33 above and for", "NON-RESIDENT only)"], "N/A", "0"),
    row("35", "Total income tax refund [35=(31+33-34)]", "N/A", "21,720"),
    { sl: "36", span: true, above: true, label: ["Less: Amount of refund adjusted against demand(s) of earlier AY(s) and interest payable under section 220(2) after following", "due process under section 245(1)."], c: "0" },
    { sl: "37", span: true, label: ["Net Amount Refundable 37=(35-36)"], c: "21,720" },
  ]);
  // the refund notes
  p = b.page();
  newPageHead(p, ay, false);
  p.text("*Refund Notes:", 40, 128, 7);
  p.text("1.", 40, 160, 7);
  p.text("For the purpose of credit of refund to your bank account, it is necessary that you have validated and then nominated your bank account on e-Filing portal.", 54, 160, 7);
  p.text("2.", 40, 190, 7);
  p.text("If you consider that any part of this intimation requires to be rectified, you may request for a rectification u/s 154 of the Income Tax Act 1961.", 54, 190, 7);
  p.text("To file a Rectification Request", 40, 515, 7);
  b.end();
}

order2020("intimation_2020_like.pdf");
order2020("intimation_misread_like.pdf", { without: "06", firstPageTotal: "4,38,500", printedPages: 6 });
order2022("intimation_2022_like.pdf");
order2026("intimation_2026_like.pdf");
orderUpdated("intimation_updated_like.pdf");
orderRevised("intimation_revised_like.pdf");
