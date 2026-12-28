// Tax documents: what the tax department has on record for a person (the Annual Information Statement and the Taxpayer
// Information Summary), what the person filed (the return, as its JSON or XML) and what the department made of it (the
// intimation under section 143(1)). None of them is an account's statement: they book nothing on the ledger. Each is read into
// one `TaxDoc`, kept as it was read, and the Tax page shows its figures beside the app's own (next to what the tax
// department has on record and what was filed).
//
// This file is the contract between the readers (one per kind of document, in this folder), the store and the Tax page.
// Rules every reader keeps:
//   - A document is recognised by what it prints, never by its file's name.
//   - Nothing that says who the person is is kept: no name, PAN, Aadhaar, address, phone, e-mail, account or acknowledgement
//     number. A payer's or reporter's name is kept as printed, without the identifier printed beside it.
//   - Every figure the document gives is kept once, with where it stands (`code`, `label`) and which of the document's
//     figures it is (`basis`, `level`); a total and the items under it are both kept and never added together.
//   - A figure the reader could not place is not dropped silently: the file is held with a note that says so (a note that
//     reads as unread to `isUnreadNote`, as for a statement).

import type { IsoDate } from "@/core/model/dates";
import type { Dec } from "@/core/model/decimal";
import type { ParseInput } from "@/core/importers/bespoke/types";

export const TAX_DOC_KINDS = ["ais", "tis", "itr", "intimation"] as const;
export type TaxDocKind = (typeof TAX_DOC_KINDS)[number];

/**
 * What an entry is about. One list for all four documents, so the same thing is compared across them: the AIS's "Interest from
 * savings bank", the return's savings-bank interest in Schedule OS and the app's own figure are all `interest.savings`.
 * A reader that meets something the list lacks adds a topic here (one line) and says so in its notes to the lead; it never
 * files a figure under a topic it does not fit.
 */
export const TAX_TOPICS = [
  // income, by the kind a return asks for
  "salary",
  "houseProperty",
  "rent",
  "business",
  "interest.savings",
  "interest.deposit",
  "interest.securities",
  "interest.refund",
  "interest.other",
  "dividend",
  "gains.sale", // what a sale of securities or fund units brought in (the AIS's "Sale of securities and units of mutual fund")
  "gains.purchase", // what was paid for securities or fund units (the AIS's "Purchase of securities and units of mutual funds")
  "gains.shortTerm", // a return's short-term capital gain, by section in `detail.section`
  "gains.longTerm", // a return's long-term capital gain, by section in `detail.section`
  "gains.total", // the capital gains head as a whole
  "remittance", // money sent abroad or foreign currency bought
  "otherSources", // the head "income from other sources" as a whole
  "exempt",
  "other", // a category of its own that fits none above (the AIS's "Miscellaneous payment"): its printed name is the label
  // a return's totals
  "income.gross", // gross total income
  "deductions",
  "income.total", // total income, after deductions
  "income.slab", // the part of total income taxed at the slab rates
  "income.special", // the part taxed at special rates
  "losses.setOff",
  "losses.carried",
  // tax
  "tax.onIncome", // tax on total income before rebate, surcharge and cess
  "tax.rebate",
  "tax.surcharge",
  "tax.cess",
  "tax.relief",
  "tax.liability", // tax payable after relief, before interest and fees
  "tax.interest", // interest and fees (234A, 234B, 234C, 234F), by section in `detail.section`
  "tax.tds",
  "tax.tcs",
  "tax.advance",
  "tax.selfAssessment",
  "tax.paid", // every tax payment taken together
  "tax.refund",
  "tax.demand",
] as const;
export type TaxTopic = (typeof TAX_TOPICS)[number];

/**
 * Which of a document's figures an entry is.
 *   reported   as the source reported it (an AIS line; a TIS "reported by source" figure)
 *   processed  after the department's own processing, duplicates removed (TIS "processed by system")
 *   accepted   after the taxpayer's feedback (TIS "accepted by taxpayer / confirmed by source")
 *   filed      as the person filed it (a return's figure; an intimation's "as provided by taxpayer" column)
 *   computed   as the department computed it (an intimation's "as computed under section 143(1)" column)
 */
export const TAX_BASES = ["reported", "processed", "accepted", "filed", "computed"] as const;
export type TaxBasis = (typeof TAX_BASES)[number];

export interface TaxDocEntry {
  topic: TaxTopic;
  /**
   * Where in the document the figure stands, in the document's own terms: an AIS or TIS information code as printed
   * ("TDS-194A", "SFT-016(SB)"), a return's schedule and field ("ScheduleOS.IntrstFrmSavingBank"), an intimation's row
   * ("22(a)"). Stable for one kind of document, so two years' documents line up.
   */
  code: string;
  /** The label as the document prints it ("Interest income (SFT-016) - Savings"); a return's field name where it prints none. */
  label: string;
  /** Who paid or reported it, as printed, without the identifier printed beside it ("EXAMPLE BANK LIMITED"). */
  party?: string;
  /** The entry's own day where it has one: paid or credited, reported, a tax payment's deposit. */
  date?: IsoDate;
  amount: Dec;
  /** Tax deducted or collected with it (an AIS Part B1 line, a row of a return's TDS schedule). */
  tax?: Dec;
  basis: TaxBasis;
  /**
   * "total": the document's own total for the topic at this place (a TIS category, an AIS information block, a return's
   * schedule total). "item": one line under a total. A reader gives both where the document prints both.
   */
  level: "total" | "item";
  /** The AIS marks the line Inactive (replaced or a duplicate): kept for the record, never counted. */
  inactive?: boolean;
  /** Anything else the line prints that a comparison may need, as printed: section, quarter, quantity, security, ISIN, cost. */
  detail?: Record<string, string>;
}

export const TAX_FILINGS = ["original", "revised", "belated", "updated", "other"] as const;
export type TaxFiling = (typeof TAX_FILINGS)[number];

/** One document, read. */
export interface TaxDoc {
  kind: TaxDocKind;
  /** The financial year it is about, by its first calendar year: 2025 is FY 2025-26, assessment year 2026-27. */
  fy: number;
  /**
   * The day the document gives for itself: generated (AIS, TIS), filed (a return), ordered (an intimation). It says which of
   * two documents of one kind and year is the later; null where the document prints none.
   */
  asOf: IsoDate | null;
  /** A return's form ("ITR-3"); an intimation's section ("143(1)"). */
  form?: string;
  /** Which filing a return is, or which filing an intimation answers. */
  filing?: TaxFiling;
  /** An intimation: the day the return it answers was filed, which ties the two. */
  filedOn?: IsoDate;
  /** A return or an intimation: the regime the person was taxed under. */
  regime?: "new" | "old";
  entries: TaxDocEntry[];
  /** Notes for the import plan; one that reads as unread (`isUnreadNote`) holds the file for a person to look at. */
  warnings: string[];
}

/** A reader of one kind of document. */
export interface TaxDocReader {
  /** Stable id; doubles as `import_batches.source` ("ais_pdf", "tis_pdf", "itr_json", "itr_xml", "intimation_pdf"). */
  id: string;
  kind: TaxDocKind;
  label: string;
  /**
   * Confidence 0..1 that the file is this document, from what it prints (a PDF's first pages, a data file's own keys). Cheap.
   * May throw `PdfPasswordError` for an encrypted PDF, as a statement's reader does.
   */
  detect(input: ParseInput): Promise<number>;
  read(input: ParseInput): Promise<TaxDoc>;
}

/**
 * Every reader's id. Kept here, apart from the readers themselves, so code that only needs to know an import is a tax
 * document (To settle, the import history) does not pull every reader in. `registry.test.ts` holds the two lists together.
 */
export const TAX_DOC_READER_IDS: ReadonlySet<string> = new Set(["ais_pdf", "tis_pdf", "itr_json", "itr_xml", "intimation_pdf"]);

/** A financial year's label as returns and statements write it: 2025 → "2025-26". */
export const fyLabel = (fy: number): string => `${fy}-${String((fy + 1) % 100).padStart(2, "0")}`;

/** The financial year an assessment year follows: "2026-27" or 2026 → 2025. Null when the text is no year. */
export function fyOfAssessmentYear(ay: string | number): number | null {
  const m = /^(\d{4})/.exec(String(ay).trim());
  return m ? Number(m[1]) - 1 : null;
}

/** The financial year a "2025-26" label names: 2025. Null when the text is no such label. */
export function fyOfLabel(label: string): number | null {
  const m = /^(\d{4})\s*-\s*(\d{2}|\d{4})$/.exec(label.trim());
  if (!m) return null;
  const first = Number(m[1]);
  return Number(m[2]) % 100 === (first + 1) % 100 ? first : null;
}
