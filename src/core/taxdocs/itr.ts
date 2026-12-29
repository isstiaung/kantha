// A filed income-tax return as the e-filing portal gives it under "View filed returns": a JSON file from assessment year
// 2021-22, an XML file before. Both hold the same thing, the return utility's own data: a root `ITR` with one key for the
// form (`ITR1` … `ITR7`) and under it one key a part or schedule. The XML is read into the JSON's shape (itrXml.ts) and one
// mapping reads both. Nothing is computed: each figure is copied out with where it stands.
//
// Two layouts are read, told apart by their parts, never by the year or the file's name:
//   - the schedule layout of ITR-2 and ITR-3: `PartB-TI` (heads of income to total income), `PartB_TTI` (tax, interest,
//     taxes paid, refund) and a schedule a head or a table. The same thing moved or was renamed over the years, and every
//     place it was seen in is read: a row table with one row is an object in XML and an array in JSON; the deductions of
//     Part B-TI are `DeductionsUndSchVIADtl.TotDeductUndSchVIA` in ITR-3 and `DeductionsUnderScheduleVIA` in ITR-2; rebate,
//     surcharge and cess stand under `ComputationOfTaxLiability.TaxPayableOnTI` or straight under it; the tax on deemed
//     income has two sets of names; the second quarter of a quarter-wise table is `Up16Of6To15Of9` or `Upto15Of9`; from
//     assessment year 2025-26 a capital-gains block is split at 23 Jul 2024 into parts whose names end in `_BE` and plain
//     ones, with a total of its own beside them; a short-term rate of 20% and a long-term rate of 12.5% join the others;
//   - the flat layout of ITR-1 and ITR-4 as they were up to assessment year 2018-19: `ITR1_IncomeDeductions` or
//     `IncomeDeductions`, `ITR1_TaxComputation` or `TaxComputation`, `TaxPaid`, `Refund`, the TDS tables and ITR-4's
//     `ScheduleBP`. A later year's ITR-1 or ITR-4 is read by the same parts; what it adds is named and the file held.
// A figure that means the same has the same code in both layouts and in JSON and XML ("PartB-TI.GrossTotalIncome",
// "PartB-TTI.NetTaxLiability", "ScheduleTDS2.TDSOthThanSalaryDtls"), so two years line up; the label is the field's own name
// in the file. Any other form (ITR-5, ITR-6, ITR-7) is not read at all and the file is held, saying so.
//
// What is kept, all with basis "filed":
//   - the computation (Part B-TI, Part B-TTI, an updated return's Part B-ATI): each figure that is one of the topics, zero
//     or not; a step of the computation that is none of the topics (the heads' total before losses, tax and interest taken
//     together) as "other" under its field's name, when it is not zero;
//   - per schedule its own total, zero or not, and its lines that are not zero: salary, house property (a property's
//     income and rent; no address, owner or tenant), business (the head, and gross receipts and income under the
//     presumptive sections), capital gains (each block of Schedule CG with its section in `detail.section`, the set-off
//     inside the head, the quarter-wise table with `detail.period` 1 to 5), Schedule 112A and 115AD row by row (ISIN, name of
//     the security, quantity, sale value, cost, the 31 Jan 2018 value; the amount is the gain),
//     other sources (interest by its kind, dividends and their five periods, every other line under its field's name),
//     deductions by section, income at special rates by section, exempt income, losses set off and carried forward, relief
//     for tax paid abroad, each row of the TDS and TCS tables (the deductor's name where the table has one, the income, the
//     tax deducted, the tax claimed; never a TAN) and each tax payment (its day and amount, advance tax up to 31 Mar of
//     the year and self-assessment tax after; never a bank's code or a challan number);
//   - a figure the forms name as a sum of others is a total at its place, never a line beside the lines it adds up;
//   - a row of a head of income, or a whole schedule, that the mapping has no name for and that with the
//     rows it knows adds up to the form's own totals: as "other", under the form's own names;
//   - of Schedule FA (assets abroad) only, per table, the value figures of each row and how many rows the table has.
// Nothing that says who the person is is read: no name, PAN, Aadhaar, address, phone, e-mail, bank account,
// acknowledgement number, donee, tenant or co-owner. The balance sheet, the profit and loss account, depreciation and the
// workings of single deductions (Schedule 80G and its like), the alternate minimum tax and the audit details are left out.
//
// The return must agree with itself, or the file is held (a note that reads as unread):
//   - the heads of income add up to the total the return states, and that total less the losses set off is the gross total
//     income; the gross total income less deductions is the total income, within ₹5 (total income is rounded to the nearest
//     ten rupees);
//   - advance tax, TDS, TCS and self-assessment tax add up to the taxes paid; tax and interest less taxes paid is the
//     amount payable or the refund, within ₹5 (both are rounded to ten);
//   - each table's rows add up to the table's own total, within ₹1 (TDS and TCS rows by the tax claimed, tax payments,
//     Schedule 112A and 115AD by gain and by sale value, Schedule SI by income and by tax, the properties of
//     Schedule HP, the kinds of interest of Schedule OS, the blocks of Schedule CG short-term and long-term); the TDS and TCS
//     tables and the tax payments come to what the computation counts for them;
//   - a figure in a part or a field the mapping does not know is never dropped: the file is held and the fields are named.

import { isIsoDate, type IsoDate } from "@/core/model/dates";
import { D, ZERO, sum, type Dec } from "@/core/model/decimal";
import { t } from "@/strings";
import { list, money } from "@/strings/format";
import type { ParseInput } from "../importers/bespoke/types";
import { parseXml, xmlRootOf } from "./itrXml";
import { fyOfAssessmentYear, type TaxDoc, type TaxDocEntry, type TaxDocReader, type TaxFiling, type TaxTopic } from "./types";

// -- The file as a tree -----------------------------------------------------------------------------------------------------

type Json = unknown;
type Rec = Record<string, Json>;
const isRec = (v: Json): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const FIGURE_RE = /^-?\d+(?:\.\d+)?$/;

/** A number as the file writes it: a JSON number, or digits in text (all an XML has). Anything else is no figure. */
function figure(v: Json): Dec | null {
  if (typeof v === "number") return Number.isFinite(v) ? D(v) : null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  return FIGURE_RE.test(s) ? D(s) : null;
}

/**
 * What the mapping has read, by path (a row table's rows share one path), and what it has left out on purpose, by the part
 * itself: a row left out says nothing of the row beside it.
 */
class Seen {
  readonly fields = new Set<string>();
  readonly trees = new Set<object>();

  leaveOut(node: Json, path: string): void {
    if (typeof node === "object" && node !== null) this.trees.add(node);
    else this.fields.add(path);
  }
}

/** One object of the file with its path from the form's root. Reading a field through it records that the field was read. */
export class Part {
  constructor(
    private readonly node: Json,
    readonly path: string,
    private readonly seen: Seen,
  ) {}

  private at(rel: string): Json {
    let n = this.node;
    for (const key of rel.split(".")) {
      if (!isRec(n)) return undefined;
      n = n[key];
    }
    return n;
  }

  private full(rel: string): string {
    return this.path ? `${this.path}.${rel}` : rel;
  }

  keys(): string[] {
    return isRec(this.node) ? Object.keys(this.node) : [];
  }

  /** The field's figure; null when it is missing, empty or no number. */
  num(rel: string): Dec | null {
    this.seen.fields.add(this.full(rel));
    return figure(this.at(rel));
  }

  /** The first of several places a figure stands in. */
  first(...rels: string[]): Dec | null {
    for (const rel of rels) {
      const v = this.num(rel);
      if (v !== null) return v;
    }
    return null;
  }

  /** The field's text (a code, a day, a name); a number is given as its digits. */
  text(rel: string): string | null {
    this.seen.fields.add(this.full(rel));
    const v = this.at(rel);
    if (typeof v === "number") return String(v);
    return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  }

  part(rel: string): Part | null {
    const v = this.at(rel);
    return isRec(v) ? new Part(v, this.full(rel), this.seen) : null;
  }

  /** A row table's rows: an array in JSON, one object or several of one name in XML. */
  rows(rel: string): Part[] {
    const v = this.at(rel);
    const all = Array.isArray(v) ? v : [v];
    return all.filter(isRec).map((row) => new Part(row, this.full(rel), this.seen));
  }

  /** The field's figure, without a record that it was read. */
  peek(rel: string): Dec | null {
    return figure(this.at(rel));
  }

  /** Whether anything at or under the field was read. */
  touched(rel: string): boolean {
    const at = this.full(rel);
    return [...this.seen.fields].some((f) => f === at || f.startsWith(`${at}.`));
  }

  /** Whether the field is a single figure (not an object or a table) the mapping has not read yet. */
  unread(rel: string): boolean {
    return !this.seen.fields.has(this.full(rel)) && figure(this.at(rel)) !== null;
  }

  /** Everything under here (or under a field of it) is known and not kept. */
  leaveOut(rel?: string): void {
    if (rel === undefined) this.seen.leaveOut(this.node, this.path);
    else this.seen.leaveOut(this.at(rel), this.full(rel));
  }
}

/** The fields that hold a figure other than zero which the mapping neither read nor left out on purpose. */
function unplacedFields(node: Json, path: string, seen: Seen, out: Set<string>): void {
  if (typeof node === "object" && node !== null && seen.trees.has(node)) return;
  if (Array.isArray(node)) {
    for (const row of node) unplacedFields(row, path, seen, out);
  } else if (isRec(node)) {
    for (const [key, v] of Object.entries(node)) unplacedFields(v, path ? `${path}.${key}` : key, seen, out);
  } else {
    const v = figure(node);
    if (v !== null && !v.isZero() && !seen.fields.has(path)) out.add(path);
  }
}

// -- What a read gives ------------------------------------------------------------------------------------------------------

/** One check of the return against itself: which, and whether it held. */
export interface ItrCheck {
  id: string;
  ok: boolean;
}

export interface ItrRead {
  doc: TaxDoc;
  /** Every check made, for a report of which a file passes; one that fails is also a holding note of the document. */
  checks: ItrCheck[];
}

type Level = "total" | "item";

export interface Ctx {
  fy: number;
  entries: TaxDocEntry[];
  problems: string[];
  checks: ItrCheck[];
}

const leafOf = (path: string): string => path.slice(path.lastIndexOf(".") + 1);

export function put(c: Ctx, topic: TaxTopic, code: string, label: string, amount: Dec, level: Level, more: Partial<Pick<TaxDocEntry, "party" | "date" | "tax" | "detail">> = {}): void {
  const detail = more.detail && Object.keys(more.detail).length > 0 ? more.detail : undefined;
  c.entries.push({
    topic,
    code,
    label,
    ...(more.party ? { party: more.party } : {}),
    ...(more.date ? { date: more.date } : {}),
    amount,
    ...(more.tax ? { tax: more.tax } : {}),
    basis: "filed",
    level,
    ...(detail ? { detail } : {}),
  });
}

/** One field of a part: where it stands (several places when it moved), its topic, its code, its level. */
export interface Spec {
  from: readonly string[];
  topic: TaxTopic;
  code: string;
  level: Level;
  /** A figure of the computation: kept when it is zero too. */
  always: boolean;
  detail?: Record<string, string>;
}

export function spec(from: string | readonly string[], topic: TaxTopic, code: string, level: Level = "item", always = false, detail?: Record<string, string>): Spec {
  return { from: typeof from === "string" ? [from] : from, topic, code, level, always, ...(detail ? { detail } : {}) };
}

/** Read the fields a table of specs names; a field that is not there is passed over. */
export function take(c: Ctx, part: Part | null, specs: readonly Spec[]): void {
  if (!part) return;
  for (const s of specs) {
    for (const rel of s.from) {
      const amount = part.num(rel);
      if (amount === null) continue;
      if (!amount.isZero() || s.always) put(c, s.topic, s.code, leafOf(rel), amount, s.level, s.detail ? { detail: { ...s.detail } } : {});
      break;
    }
  }
}

/** A field whose name says it is no amount: a flag, a code, a kind. */
const NOT_AN_AMOUNT = /(Flag|Flg|Type|Code|Category|Status)$/;

/** A field the forms name as a sum of others ("TotDeductions", "TotalExemptInc"). */
const A_SUM = /^Tot(al)?(?![a-z])/;

/**
 * Every figure standing directly in a part that no spec has read, under its field's name: a line of the head, or a total
 * where the field's name says it is one. A zero is not kept.
 */
function lines(c: Ctx, part: Part | null, topic: TaxTopic, codeBase: string, detail?: Record<string, string>, level?: Level): void {
  if (!part) return;
  for (const key of part.keys()) {
    if (!part.unread(key) || NOT_AN_AMOUNT.test(key)) continue;
    const amount = part.num(key);
    if (amount !== null && !amount.isZero()) put(c, topic, `${codeBase}.${key}`, key, amount, level ?? (A_SUM.test(key) ? "total" : "item"), detail ? { detail: { ...detail } } : {});
  }
}

function check(c: Ctx, id: string, ok: boolean, problem: () => string): void {
  c.checks.push({ id, ok });
  if (!ok) c.problems.push(problem());
}

const near = (a: Dec, b: Dec, within: number): boolean => a.minus(b).abs().lte(within);
export const orZero = (v: Dec | null): Dec => v ?? ZERO;

/** Total income, the tax payable and the refund are rounded to the nearest ten rupees (sections 288A and 288B). */
const ROUNDING = 5;
/** A row may carry paise where its total is in whole rupees. */
const ROWS = 1;

// A schedule's name as a note says it: the form's own name for it.
const SCHEDULE = {
  tds1: () => t("imports.taxDocs.itr.schedule.tds1"),
  tds2: () => t("imports.taxDocs.itr.schedule.tds2"),
  tds3: () => t("imports.taxDocs.itr.schedule.tds3"),
  tcs: () => t("imports.taxDocs.itr.schedule.tcs"),
  it: () => t("imports.taxDocs.itr.schedule.it"),
  updated: () => t("imports.taxDocs.itr.schedule.updated"),
  s112A: () => t("imports.taxDocs.itr.schedule.s112A"),
  s115AD: () => t("imports.taxDocs.itr.schedule.s115AD"),
  business: () => t("imports.taxDocs.itr.schedule.business"),
  gains: () => t("imports.taxDocs.itr.schedule.gains"),
  otherSources: () => t("imports.taxDocs.itr.schedule.otherSources"),
  si: () => t("imports.taxDocs.itr.schedule.si"),
  hp: () => t("imports.taxDocs.itr.schedule.hp"),
  osInterest: () => t("imports.taxDocs.itr.schedule.osInterest"),
  cgShort: () => t("imports.taxDocs.itr.schedule.cgShort"),
  cgLong: () => t("imports.taxDocs.itr.schedule.cgLong"),
} as const;

export function rowsAddUp(c: Ctx, id: string, schedule: () => string, rows: Dec, total: Dec | null): void {
  check(c, id, near(rows, orZero(total), ROWS), () => t("imports.taxDocs.itr.rowsDiffer", { schedule: schedule(), sum: money(rows), total: money(orZero(total)) }));
}

function partsAddUp(c: Ctx, id: string, schedule: () => string, parts: Dec, total: Dec | null): void {
  check(c, id, near(parts, orZero(total), ROWS), () => t("imports.taxDocs.itr.partsDiffer", { schedule: schedule(), sum: money(parts), total: money(orZero(total)) }));
}

// -- Sections and periods as the file codes them ----------------------------------------------------------------------------

/**
 * The section of the Act a section code of the return names: the utility writes section 111A as "1A", 112A as "2A", 112 as
 * "21" or "22" (its proviso), and a section 115… as "5" and the rest ("5AD1biip", "5BB"). A part sold before 23 Jul 2024
 * carries "_BE" after its code. Null for a code that names no one section (income taxed under a treaty).
 */
export function sectionOfCode(code: string): string | null {
  const c = code.trim().replace(/_(BE|AE)$/, "");
  if (c === "1A") return "111A";
  if (c === "2A") return "112A";
  if (/^2[12](?![0-9A-Z])/.test(c)) return "112";
  const m = /^5([A-Z]+)/.exec(c);
  return m ? `115${m[1]}` : null;
}

/** The five periods advance tax is counted by, as a quarter-wise table names them: up to 15 Jun, then to 15 Sep, 15 Dec, 15 Mar, 31 Mar. */
const PERIODS: Record<string, string> = { Upto15Of6: "1", Upto15Of9: "2", Up16Of6To15Of9: "2", Up16Of9To15Of12: "3", Up16Of12To15Of3: "4", Up16Of3To31Of3: "5" };

/** The rate a field's name carries: "ShortTerm15Per" is 15%, "LongTerm12_5Per" 12.5%, "…AppRate" the slab rate, "…DTAARate" a treaty's. */
function rateOf(name: string): string | null {
  const m = /(\d+(?:_\d+)?)Per/.exec(name);
  if (m) return `${m[1]!.replace("_", ".")}%`;
  if (/AppRate/.test(name)) return "slab";
  if (/DTAA/.test(name)) return "treaty";
  return null;
}

/** A quarter-wise table (`DateRange` with a field a period) as one item a period. */
function byPeriod(c: Ctx, table: Part | null, topic: TaxTopic, code: string, label: string, detail: Record<string, string> = {}): void {
  const range = table?.part("DateRange");
  if (!range) return;
  for (const key of range.keys()) {
    const period = PERIODS[key];
    if (!period) continue; // a period under a name not seen: its figure, if it has one, holds the file
    const amount = range.num(key);
    if (amount !== null && !amount.isZero()) put(c, topic, code, label, amount, "item", { detail: { ...detail, period } });
  }
}

// -- Which return, which filing, which regime --------------------------------------------------------------------------------

/** The section a return is filed under (`ReturnFileSec`): 11 on time, 12 belated, 17 revised, 21 updated; 13 to 20 answer a notice or an order. */
function filingOf(status: Part | null): TaxFiling | undefined {
  const sec = status?.text("ReturnFileSec");
  if (sec === "11") return "original";
  if (sec === "12") return "belated";
  if (sec === "17") return "revised";
  if (sec === "21") return "updated";
  if (sec) return "other";
  const type = status?.text("ReturnType");
  return type === "O" ? "original" : type === "R" ? "revised" : undefined;
}

const yes = (v: string | null): boolean | null => (v === null ? null : /^y(es)?$/i.test(v) ? true : /^no?$/i.test(v) ? false : null);

/**
 * The regime the return is filed under, from what its filing status says:
 *   - `NewTaxRegime` (assessment years 2021-22 to 2023-24, when the new regime was a choice): Y is the new regime;
 *   - from 2024-25 the new regime is the rule and the return says whether it is opted out of: `OptOutNewTaxRegime`, then
 *     `No_OptOutNewTaxReg` beside `OptOutNewTaxRegime_Form10IEA_AY24_25` (whether it was opted out of the year before), then
 *     `F10IEACurrAYOldRegime` beside `Form10IEAEarlierAYOldRegime`. Y for this year is the old regime, N the new; where the
 *     return says the old regime was chosen in an earlier year, whether that goes on stands under a name not seen, and the
 *     regime is left unsaid;
 *   - a return with none of these for a year before 2020-21, when there was one regime only, is under the old one.
 */
function regimeOf(status: Part | null, fy: number): "new" | "old" | undefined {
  const optedIn = yes(status?.text("NewTaxRegime") ?? null);
  if (optedIn !== null) return optedIn ? "new" : "old";
  const earlier = yes(status?.text("OptOutNewTaxRegime_Form10IEA_AY24_25") ?? status?.text("Form10IEAEarlierAYOldRegime") ?? null);
  const optedOut = yes(status?.text("OptOutNewTaxRegime") ?? status?.text("No_OptOutNewTaxReg") ?? status?.text("F10IEACurrAYOldRegime") ?? null);
  if (earlier === true) return undefined;
  if (optedOut !== null) return optedOut ? "old" : "new";
  return fy < 2020 ? "old" : undefined;
}

/** The day the return was filed: the verification's day, else the day the file was made (the portal makes it on filing). */
function filedOn(form: Part): IsoDate | null {
  for (const rel of ["Verification.Date", "CreationInfo.JSONCreationDate", "CreationInfo.XMLCreationDate"]) {
    const day = form.text(rel);
    if (day && isIsoDate(day)) return day;
  }
  return null;
}

// -- The computation: Part B-TI and Part B-TTI -------------------------------------------------------------------------------

const TI = "PartB-TI";
const TTI = "PartB-TTI";

/** The fields of Part B-TI, in the order they are kept. */
export const PART_B_TI: readonly Spec[] = [
  spec("Salaries", "salary", `${TI}.Salaries`, "total", true),
  spec("IncomeFromHP", "houseProperty", `${TI}.IncomeFromHP`, "total", true),
  spec("ProfBusGain.ProfGainNoSpecBus", "business", `${TI}.ProfGainNoSpecBus`),
  spec("ProfBusGain.ProfGainSpecBus", "business", `${TI}.ProfGainSpecBus`),
  spec("ProfBusGain.ProfGainSpecifiedBus", "business", `${TI}.ProfGainSpecifiedBus`),
  spec("ProfBusGain.ProfIncome115BBF", "business", `${TI}.ProfIncome115BBF`),
  spec("ProfBusGain.TotProfBusGain", "business", `${TI}.TotProfBusGain`, "total", true),
  ...["ShortTerm15Per", "ShortTerm20Per", "ShortTerm30Per", "ShortTermAppRate", "ShortTermSplRateDTAA"].map((k) => spec(`CapGain.ShortTerm.${k}`, "gains.shortTerm", `${TI}.${k}`, "item", false, { rate: rateOf(k)! })),
  spec("CapGain.ShortTerm.TotalShortTerm", "gains.shortTerm", `${TI}.TotalShortTerm`, "total", true),
  ...["LongTerm10Per", "LongTerm12_5Per", "LongTerm20Per", "LongTermSplRateDTAA"].map((k) => spec(`CapGain.LongTerm.${k}`, "gains.longTerm", `${TI}.${k}`, "item", false, { rate: rateOf(k)! })),
  spec("CapGain.LongTerm.TotalLongTerm", "gains.longTerm", `${TI}.TotalLongTerm`, "total", true),
  spec("CapGain.ShortTermLongTermTotal", "gains.total", `${TI}.ShortTermLongTermTotal`, "total"),
  spec("CapGain.TotalCapGains", "gains.total", `${TI}.TotalCapGains`, "total", true),
  spec("IncFromOS.OtherSrcThanOwnRaceHorse", "otherSources", `${TI}.OtherSrcThanOwnRaceHorse`),
  spec("IncFromOS.IncChargblSplRate", "otherSources", `${TI}.IncChargblSplRate`),
  spec("IncFromOS.FromOwnRaceHorse", "otherSources", `${TI}.FromOwnRaceHorse`),
  spec("IncFromOS.TotIncFromOS", "otherSources", `${TI}.TotIncFromOS`, "total", true),
  spec("TotalTI", "other", `${TI}.TotalTI`, "total", true),
  spec("CurrentYearLoss", "losses.setOff", `${TI}.CurrentYearLoss`, "total", true),
  spec("BalanceAfterSetoffLosses", "other", `${TI}.BalanceAfterSetoffLosses`, "total"),
  spec("BroughtFwdLossesSetoff", "losses.setOff", `${TI}.BroughtFwdLossesSetoff`, "total", true),
  spec("GrossTotalIncome", "income.gross", `${TI}.GrossTotalIncome`, "total", true),
  spec("IncChargeTaxSplRate111A112", "income.special", `${TI}.IncChargeTaxSplRate111A112`, "total"),
  spec("DeductionsUndSchVIADtl.PartBchapterVIA", "deductions", `${TI}.PartBchapterVIA`),
  spec("DeductionsUndSchVIADtl.PartCchapterVIA", "deductions", `${TI}.PartCchapterVIA`),
  spec(["DeductionsUndSchVIADtl.TotDeductUndSchVIA", "DeductionsUnderScheduleVIA"], "deductions", `${TI}.TotDeductUndSchVIA`, "total", true),
  spec("DeductionsUnder10Aor10AA", "deductions", `${TI}.DeductionsUnder10Aor10AA`),
  spec("TotalIncome", "income.total", `${TI}.TotalIncome`, "total", true),
  spec("IncChargeableTaxSplRates", "income.special", `${TI}.IncChargeableTaxSplRates`, "total", true),
  spec("NetAgricultureIncomeOrOtherIncomeForRate", "exempt", `${TI}.NetAgricultureIncomeOrOtherIncomeForRate`),
  spec("AggregateIncome", "income.slab", `${TI}.AggregateIncome`, "total", true),
  spec("LossesOfCurrentYearCarriedFwd", "losses.carried", `${TI}.LossesOfCurrentYearCarriedFwd`, "total", true),
  spec("DeemedIncomeUs115JC", "other", `${TI}.DeemedIncomeUs115JC`, "total"),
];

/** A field of the tax computation, which some years nest under `TaxPayableOnTI` and some do not. */
const onTI = (name: string): string[] => [`ComputationOfTaxLiability.TaxPayableOnTI.${name}`, `ComputationOfTaxLiability.${name}`];
const LIABILITY = "ComputationOfTaxLiability";

const PART_B_TTI: readonly Spec[] = [
  spec([`${LIABILITY}.TaxPayableOnDeemedTI.TaxDeemedTISec115JC`, "TaxPayDeemedTotIncUs115JC"], "other", `${TTI}.TaxPayableOnDeemedTI.TaxDeemedTISec115JC`, "total"),
  spec([`${LIABILITY}.TaxPayableOnDeemedTI.SurchargeOnAboveCrore`, "Surcharge"], "other", `${TTI}.TaxPayableOnDeemedTI.SurchargeOnAboveCrore`, "total"),
  spec([`${LIABILITY}.TaxPayableOnDeemedTI.EducationCess`, "HealthEduCess"], "other", `${TTI}.TaxPayableOnDeemedTI.EducationCess`, "total"),
  spec([`${LIABILITY}.TaxPayableOnDeemedTI.TotalTax`, "TotalTaxPayablDeemedTotInc"], "other", `${TTI}.TaxPayableOnDeemedTI.TotalTax`, "total"),
  spec(onTI("TaxAtNormalRatesOnAggrInc"), "tax.onIncome", `${TTI}.TaxAtNormalRatesOnAggrInc`),
  spec(onTI("TaxAtSpecialRates"), "tax.onIncome", `${TTI}.TaxAtSpecialRates`),
  spec(onTI("RebateOnAgriInc"), "tax.onIncome", `${TTI}.RebateOnAgriInc`),
  spec(onTI("TaxPayableOnTotInc"), "tax.onIncome", `${TTI}.TaxPayableOnTotInc`, "total", true),
  spec(onTI("Rebate87A"), "tax.rebate", `${TTI}.Rebate87A`, "total", true),
  spec(onTI("TaxPayableOnRebate"), "other", `${TTI}.TaxPayableOnRebate`, "total"),
  spec(onTI("Surcharge25ofSI"), "tax.surcharge", `${TTI}.Surcharge25ofSI`),
  spec(onTI("Surcharge25ofSIBeforeMarginal"), "tax.surcharge", `${TTI}.Surcharge25ofSIBeforeMarginal`),
  spec(onTI("SurchargeOnAboveCrore"), "tax.surcharge", `${TTI}.SurchargeOnAboveCrore`),
  spec(onTI("SurchargeOnAboveCroreBeforeMarginal"), "tax.surcharge", `${TTI}.SurchargeOnAboveCroreBeforeMarginal`),
  spec(onTI("TotalSurcharge"), "tax.surcharge", `${TTI}.TotalSurcharge`, "total", true),
  spec(onTI("EducationCess"), "tax.cess", `${TTI}.EducationCess`, "total", true),
  spec(onTI("GrossTaxLiability"), "other", `${TTI}.GrossTaxLiability`, "total"),
  spec(`${LIABILITY}.GrossTaxPayable`, "other", `${TTI}.GrossTaxPayable`, "total"),
  spec(`${LIABILITY}.GrossTaxPay.TaxInc17`, "other", `${TTI}.GrossTaxPay.TaxInc17`, "total"),
  spec(`${LIABILITY}.GrossTaxPay.TaxDeferred17`, "other", `${TTI}.GrossTaxPay.TaxDeferred17`, "total"),
  spec(`${LIABILITY}.GrossTaxPay.TaxDeferredPayableCY`, "other", `${TTI}.GrossTaxPay.TaxDeferredPayableCY`, "total"),
  spec(`${LIABILITY}.CreditUS115JD`, "other", `${TTI}.CreditUS115JD`, "total"),
  spec(`${LIABILITY}.TaxPayAfterCreditUs115JD`, "other", `${TTI}.TaxPayAfterCreditUs115JD`, "total"),
  spec(`${LIABILITY}.TaxRelief.Section89`, "tax.relief", `${TTI}.TaxRelief.Section89`, "item", false, { section: "89" }),
  spec(`${LIABILITY}.TaxRelief.Section90`, "tax.relief", `${TTI}.TaxRelief.Section90`, "item", false, { section: "90" }),
  spec(`${LIABILITY}.TaxRelief.Section91`, "tax.relief", `${TTI}.TaxRelief.Section91`, "item", false, { section: "91" }),
  spec(`${LIABILITY}.TaxRelief.TotTaxRelief`, "tax.relief", `${TTI}.TotTaxRelief`, "total", true),
  spec(`${LIABILITY}.NetTaxLiability`, "tax.liability", `${TTI}.NetTaxLiability`, "total", true),
  ...interestSpecs(`${LIABILITY}.IntrstPay`),
  spec(`${LIABILITY}.IntrstPay.TotalIntrstPay`, "tax.interest", `${TTI}.TotalIntrstPay`, "total", true),
  spec(`${LIABILITY}.AggregateTaxInterestLiability`, "other", `${TTI}.AggregateTaxInterestLiability`, "total", true),
];

/** Interest and fees by section, under whichever part holds them. */
function interestSpecs(at: string): Spec[] {
  return [
    spec(`${at}.IntrstPayUs234A`, "tax.interest", `${TTI}.IntrstPayUs234A`, "item", false, { section: "234A" }),
    spec(`${at}.IntrstPayUs234B`, "tax.interest", `${TTI}.IntrstPayUs234B`, "item", false, { section: "234B" }),
    spec(`${at}.IntrstPayUs234C`, "tax.interest", `${TTI}.IntrstPayUs234C`, "item", false, { section: "234C" }),
    spec(`${at}.LateFilingFee234F`, "tax.interest", `${TTI}.LateFilingFee234F`, "item", false, { section: "234F" }),
    spec(`${at}.FeeFurnish234I`, "tax.interest", `${TTI}.FeeFurnish234I`, "item", false, { section: "234I" }),
  ];
}

/** Taxes paid, the balance and the refund: the same three parts in both layouts, under Part B-TTI or at the form's root. */
const TAXES_PAID: readonly Spec[] = [
  spec("TaxPaid.TaxesPaid.AdvanceTax", "tax.advance", `${TTI}.AdvanceTax`, "total", true),
  spec("TaxPaid.TaxesPaid.TDS", "tax.tds", `${TTI}.TDS`, "total", true),
  spec("TaxPaid.TaxesPaid.TCS", "tax.tcs", `${TTI}.TCS`, "total", true),
  spec("TaxPaid.TaxesPaid.SelfAssessmentTax", "tax.selfAssessment", `${TTI}.SelfAssessmentTax`, "total", true),
  spec("TaxPaid.TaxesPaid.TotalTaxesPaid", "tax.paid", `${TTI}.TotalTaxesPaid`, "total", true),
  spec("TaxPaid.BalTaxPayable", "tax.demand", `${TTI}.BalTaxPayable`, "total", true),
  spec("Refund.RefundDue", "tax.refund", `${TTI}.RefundDue`, "total", true),
];

/** A return whose taxes paid are not where every return seen has them is not read whole: the file is held. */
function noTaxesPaid(c: Ctx): { tds: null; tcs: null; challans: null } {
  check(c, "taxes paid add up", false, () => t("imports.taxDocs.itr.noTaxesPaid"));
  return { tds: null, tcs: null, challans: null };
}

/** The taxes paid add up, and what is payable or refundable follows from the liability and the taxes paid. */
function taxesPaid(c: Ctx, holder: Part, liability: Dec | null): { tds: Dec | null; tcs: Dec | null; challans: Dec | null } {
  take(c, holder, TAXES_PAID);
  holder.leaveOut("Refund.BankAccountDtls");
  const paid = holder.part("TaxPaid.TaxesPaid");
  if (!paid) return noTaxesPaid(c);
  const advance = paid.num("AdvanceTax");
  const tds = paid.num("TDS");
  const tcs = paid.num("TCS");
  const self = paid.num("SelfAssessmentTax");
  const total = paid.num("TotalTaxesPaid");
  const parts = sum([advance, tds, tcs, self].map(orZero));
  check(c, "taxes paid add up", near(parts, orZero(total), ROWS), () => t("imports.taxDocs.itr.paidDiffers", { sum: money(parts), total: money(orZero(total)) }));
  if (liability !== null) {
    const payable = orZero(holder.num("TaxPaid.BalTaxPayable"));
    const refund = orZero(holder.num("Refund.RefundDue"));
    const left = liability.minus(orZero(total));
    check(c, "payable or refund follows", near(left, payable.minus(refund), ROUNDING), () =>
      t("imports.taxDocs.itr.balanceDiffers", { liability: money(liability), paid: money(orZero(total)), sum: money(left), payable: money(payable), refund: money(refund) }),
    );
  }
  return { tds, tcs, challans: advance === null && self === null ? null : orZero(advance).plus(orZero(self)) };
}

/** A head with parts of its own: its key in Part B-TI, its name, the parts the mapping reads (or the form's own sum of them) and the head's total. */
interface Head {
  key: string;
  name: () => string;
  parts: readonly string[];
  sumOfParts?: string;
  total: string;
}
const HEADS: readonly Head[] = [
  { key: "ProfBusGain", name: SCHEDULE.business, parts: ["ProfGainNoSpecBus", "ProfGainSpecBus", "ProfGainSpecifiedBus", "ProfIncome115BBF"], total: "TotProfBusGain" },
  { key: "CapGain", name: SCHEDULE.gains, parts: ["ShortTerm.TotalShortTerm", "LongTerm.TotalLongTerm"], sumOfParts: "ShortTermLongTermTotal", total: "TotalCapGains" },
  { key: "IncFromOS", name: SCHEDULE.otherSources, parts: ["OtherSrcThanOwnRaceHorse", "IncChargblSplRate", "FromOwnRaceHorse"], total: "TotIncFromOS" },
];

/**
 * The rows of a head the mapping has no name for: each as "other" under the form's own name. With
 * the parts it reads they must come to the head's total, or the file is held.
 */
function otherRows(c: Ctx, under: Part | null, code: string, head: Head): void {
  if (!under) return;
  const before = c.entries.length;
  lines(c, under, "other", code, { head: head.key }, "total");
  const rows = c.entries.slice(before);
  if (rows.length === 0) return;
  const read = (head.sumOfParts ? under.num(head.sumOfParts) : null) ?? sum(head.parts.map((k) => orZero(under.num(k))));
  partsAddUp(c, `parts: ${code}, ${head.key}`, head.name, sum(rows.map((e) => e.amount)).plus(read), under.num(head.total));
}

function partBTI(c: Ctx, form: Part): void {
  const ti = form.part("PartB-TI") ?? form.part("PartB_TI");
  if (!ti) return;
  take(c, ti, PART_B_TI);
  for (const head of HEADS) otherRows(c, ti.part(head.key), TI, head);
  const heads = sum(["Salaries", "IncomeFromHP", "ProfBusGain.TotProfBusGain", "CapGain.TotalCapGains", "IncFromOS.TotIncFromOS"].map((k) => orZero(ti.num(k))));
  const totalOfHeads = ti.num("TotalTI");
  const gross = orZero(ti.num("GrossTotalIncome"));
  if (totalOfHeads !== null) {
    check(c, "heads add up", near(heads, totalOfHeads, ROWS), () => t("imports.taxDocs.itr.headsDiffer", { sum: money(heads), total: money(totalOfHeads) }));
    const afterLosses = totalOfHeads.minus(orZero(ti.num("CurrentYearLoss"))).minus(orZero(ti.num("BroughtFwdLossesSetoff")));
    check(c, "heads less losses are the gross total income", near(afterLosses, gross, ROWS), () => t("imports.taxDocs.itr.grossDiffers", { sum: money(afterLosses), total: money(gross) }));
  } else {
    check(c, "heads add up", near(heads, gross, ROWS), () => t("imports.taxDocs.itr.headsDiffer", { sum: money(heads), total: money(gross) }));
  }
  const deductions = orZero(ti.first("DeductionsUndSchVIADtl.TotDeductUndSchVIA", "DeductionsUnderScheduleVIA")).plus(orZero(ti.num("DeductionsUnder10Aor10AA")));
  totalIncomeFollows(c, gross, deductions, orZero(ti.num("TotalIncome")));
}

function totalIncomeFollows(c: Ctx, gross: Dec, deductions: Dec, total: Dec): void {
  const left = gross.minus(deductions);
  check(c, "gross total income less deductions is the total income", near(left, total, ROUNDING), () => t("imports.taxDocs.itr.totalIncomeDiffers", { sum: money(left), total: money(total) }));
}

function partBTTI(c: Ctx, form: Part): ReturnType<typeof taxesPaid> {
  const tti = form.part("PartB_TTI") ?? form.part("PartB-TTI");
  if (!tti) return noTaxesPaid(c);
  take(c, tti, PART_B_TTI);
  return taxesPaid(c, tti, tti.num(`${LIABILITY}.AggregateTaxInterestLiability`));
}

/** An updated return's own part: the income added, the tax on it, and what was paid with it. */
const ATI = "PartB-ATI";
const PART_B_ATI: readonly Spec[] = [
  spec("HeadOfInc.Salaries", "salary", `${ATI}.HeadOfInc.Salaries`),
  spec("HeadOfInc.IncomeFromHP", "houseProperty", `${ATI}.HeadOfInc.IncomeFromHP`),
  spec("HeadOfInc.IncomeFromBP", "business", `${ATI}.HeadOfInc.IncomeFromBP`),
  spec("HeadOfInc.IncomeFromCG", "gains.total", `${ATI}.HeadOfInc.IncomeFromCG`),
  spec("HeadOfInc.IncomeFromOS", "otherSources", `${ATI}.HeadOfInc.IncomeFromOS`),
  spec("HeadOfInc.Total", "other", `${ATI}.HeadOfInc.Total`, "total"),
  spec("LatestTotInc", "income.total", `${ATI}.LatestTotInc`, "total"),
  spec("UpdatedTotInc", "income.total", `${ATI}.UpdatedTotInc`, "total"),
  spec("FeeIncUS234F", "tax.interest", `${ATI}.FeeIncUS234F`, "item", false, { section: "234F" }),
  spec("ReleifUS89", "tax.relief", `${ATI}.ReleifUS89`, "item", false, { section: "89" }),
];

function partBATI(c: Ctx, form: Part): void {
  const ati = form.part("PartB-ATI") ?? form.part("PartB_ATI");
  if (!ati) return;
  take(c, ati, PART_B_ATI);
  const paid = ati.part("ScheduleIT1");
  let rows = ZERO;
  for (const row of paid?.part("TaxPayment1")?.rows("TaxPayments") ?? []) {
    const amount = row.num("Amt");
    const day = row.text("DateDep");
    row.leaveOut();
    if (amount === null) continue;
    rows = rows.plus(amount);
    put(c, "tax.selfAssessment", `${ATI}.ScheduleIT1.TaxPayment`, "Amt", amount, "item", day && isIsoDate(day) ? { date: day } : {});
  }
  if (paid) {
    const total = paid.num("Total");
    if (total !== null) put(c, "tax.selfAssessment", `${ATI}.ScheduleIT1.Total`, "Total", total, "total");
    rowsAddUp(c, "rows: tax paid with the updated return", SCHEDULE.updated, rows, total);
  }
  // every other step of the updated return's computation, under its own name
  lines(c, ati, "other", ATI, undefined, "total");
}

// -- Schedules of the heads -------------------------------------------------------------------------------------------------

const SALARY: readonly Spec[] = [
  spec("TotIncUnderHeadSalaries", "salary", "ScheduleS.TotIncUnderHeadSalaries", "total", true),
  ...["TotalGrossSalary", "AllwncExtentExemptUs10", "NetSalary", "DeductionUS16", "DeductionUnderSection16ia", "EntertainmntalwncUs16ii", "ProfessionalTaxUs16iii", "Increliefus89A"].map((k) => spec(k, "salary", `ScheduleS.${k}`)),
];

function scheduleS(c: Ctx, form: Part): void {
  const s = form.part("ScheduleS");
  if (!s) return;
  take(c, s, SALARY);
  for (const row of s.rows("Salaries")) {
    const gross = row.num("Salarys.GrossSalary");
    if (gross === null) continue; // an employer's row in a shape not seen: its figures hold the file
    const employer = row.text("NameOfEmployer");
    row.leaveOut(); // the employer's address and TAN and the break-up of the pay are not kept
    if (!gross.isZero()) put(c, "salary", "ScheduleS.Salaries.GrossSalary", "GrossSalary", gross, "item", employer ? { party: employer } : {});
  }
}

function scheduleHP(c: Ctx, form: Part): void {
  const hp = form.part("ScheduleHP");
  if (!hp) return;
  let rows = ZERO;
  let n = 0;
  for (const row of hp.rows("PropertyDetails")) {
    const income = row.num("Rentdetails.IncomeOfHP");
    if (income === null) continue; // a property in a shape not seen: its figures hold the file
    n += 1;
    rows = rows.plus(income);
    const letOut = row.text("ifLetOut");
    const detail: Record<string, string> = { property: String(n) };
    if (letOut) detail.letOut = letOut;
    for (const [name, rel] of [
      ["share", "AsseseeShareProperty"],
      ["annualValue", "Rentdetails.AnnualLetableValue"],
      ["localTaxes", "Rentdetails.LocalTaxes"],
      ["interest", "Rentdetails.IntOnBorwCap"],
    ] as const) {
      const v = row.num(rel);
      if (v !== null && !v.isZero()) detail[name] = v.toFixed();
    }
    put(c, "houseProperty", "ScheduleHP.IncomeOfHP", "IncomeOfHP", income, "item", { detail });
    const rent = row.num("Rentdetails.AnnualLetableValue");
    // what a let-out property brought in; a deemed let-out or self-occupied one has an annual value and no rent
    if (rent !== null && !rent.isZero() && letOut !== null && /^[YL]$/i.test(letOut)) put(c, "rent", "ScheduleHP.AnnualLetableValue", "AnnualLetableValue", rent, "item", { detail: { property: String(n) } });
    row.leaveOut(); // the address, the owners, the tenants and the working of the income are not kept
  }
  take(c, hp, [spec("PassThroghIncome", "houseProperty", "ScheduleHP.PassThroghIncome"), spec("TotalIncomeChargeableUnHP", "houseProperty", "ScheduleHP.TotalIncomeChargeableUnHP", "total", true)]);
  partsAddUp(c, "rows: Schedule HP", SCHEDULE.hp, rows.plus(orZero(hp.num("PassThroghIncome"))), hp.num("TotalIncomeChargeableUnHP"));
}

/** Gross receipts and income under a presumptive section (44AD, 44ADA, 44AE): ITR-3 keeps them in the profit and loss part, ITR-4 in Schedule BP. */
function presumptive(c: Ctx, holder: Part | null): void {
  if (!holder) return;
  for (const key of holder.keys()) {
    if (!/^PersumptiveInc44/.test(key)) continue;
    const block = holder.part(key);
    // ITR-4 states the head's income, all presumptive sections together, inside the last of these blocks
    take(c, block, [spec("IncChargeableUnderBus", "business", "ScheduleBP.IncChargeableUnderBus", "total")]);
    lines(c, block, "business", `ScheduleBP.${key}`, { section: key.replace("PersumptiveInc", "") });
    block?.leaveOut(); // a goods carriage's rows (44AE) are not kept
  }
}

const BUSINESS: readonly Spec[] = [
  spec("IncChrgUnHdProftGain", "business", "ScheduleBP.IncChrgUnHdProftGain", "total", true),
  spec("BusinessIncOthThanSpec.NetPLAftAdjBusOthThanSpec", "business", "ScheduleBP.NetPLAftAdjBusOthThanSpec"),
  spec("SpecBusinessInc.AdjustedPLFrmSpecuBus", "business", "ScheduleBP.AdjustedPLFrmSpecuBus"),
  spec("SpecifiedBusinessInc.PLFrmSpecifiedBus", "business", "ScheduleBP.PLFrmSpecifiedBus"),
];

/** Trading done without books (futures and options, intraday): its turnover and what it made, from the profit and loss part. */
const TRADING: readonly Spec[] = ["TurnverFrmSpecActivity", "GrossProfit", "Expenditure", "NetIncomeFrmSpecActivity"].map((k) => spec(k, "business", `PartA-PL.${k}`));

function business(c: Ctx, form: Part): void {
  const bp = form.part("ITR3ScheduleBP");
  take(c, bp, BUSINESS);
  bp?.leaveOut(); // the working of the head from the profit and loss account
  const pl = form.part("PARTA_PL");
  presumptive(c, pl);
  take(c, pl, TRADING);
  pl?.leaveOut();
}

// Schedule CG. A block of sales is an object (or a table of them, one a section) whose gain stands under one of a few
// names; from assessment year 2025-26 a block holds a part for sales before 23 Jul 2024 and one for sales after, with the
// total of both beside them, and the total is what is read.
const CG_TOTAL_GAIN = ["TotalCapGainonassets", "TotalCapgainonAssets", "CapgainonAssets_TOTSlump", "TotalLTCGImmblPrprty", "CapgainonAssets", "STCGonImmvblPrprty", "LTCGonImmvblPrprty"] as const;
/** Blocks whose gain stands under names of their own. */
const CG_OWN_GAIN: Record<string, readonly string[]> = {
  NRIProvisoSec48: ["BalanceCG"],
  NRISaleofForeignAsset: ["BalonSpeciAsset", "BalOtherthanSpecAsset"],
  NRITransacSec48Dtl: ["NRItaxSTTPaid", "NRItaxSTTNotPaid"],
};
/** The section a block's gains are taxed under, where the block is of one section; a table of blocks says it by a code a row. */
const CG_SECTION: Record<string, string> = {
  SlumpSaleInStcg: "50B",
  SlumpSaleInLtcg: "50B",
  SlumpSaleInLtcgDtls: "50B",
  NRISecur115AD: "115AD",
  NRITransacSec48Dtl: "48",
  SaleofBondsDebntr: "112",
  Proviso112Applicable: "112",
  Proviso112Applicable_115ACA: "115ACA",
  SaleOfEquityShareUs112A: "112A",
  NRISaleOfEquityShareUs112A: "112A",
  NRIProvisoSec48: "112",
  NRISaleofForeignAsset: "115F",
  SaleofAssetNA: "112",
  SaleofAssetNADtls: "112",
};
type Term = "ShortTerm" | "LongTerm";

/** The sale value and what was taken off it, where a block states them once (not once for each side of 23 Jul 2024). */
function saleOf(block: Part): Record<string, string> {
  const holders = [block, ...block.keys().flatMap((k) => block.part(k) ?? [])].filter((p) => p.num("FullConsideration") !== null);
  if (holders.length !== 1) return {};
  const out: Record<string, string> = {};
  const sale = holders[0]!.num("FullConsideration");
  const off = holders[0]!.num("DeductSec48.TotalDedn");
  if (sale !== null && !sale.isZero()) out.saleValue = sale.toFixed();
  if (off !== null && !off.isZero()) out.deductions = off.toFixed();
  return out;
}

/** A block's gains as items, into `gains`; false when no gain was found in it (its figures then hold the file). */
function gainsOf(c: Ctx, block: Part, name: string, term: Term, inherited: string | null, gains: Dec[]): boolean {
  const topic: TaxTopic = term === "ShortTerm" ? "gains.shortTerm" : "gains.longTerm";
  const sectionCode = block.text("MFSectionCode") ?? block.text("Proviso112SectionCode") ?? block.text("SectionCode") ?? inherited;
  const section = (sectionCode ? sectionOfCode(sectionCode) : null) ?? CG_SECTION[name] ?? (term === "LongTerm" && name === "SaleofLandBuild" ? "112" : null);
  const detail = (): Record<string, string> => ({ part: name, ...(section ? { section } : {}), ...(sectionCode ? { sectionCode } : {}) });
  const own = CG_OWN_GAIN[name];
  if (own) {
    for (const key of own) {
      const gain = block.num(key);
      if (gain === null) continue;
      gains.push(gain);
      if (!gain.isZero()) put(c, topic, `ScheduleCG.${term}.${name}.${key}`, key, gain, "item", { detail: detail() });
    }
    block.leaveOut();
    return true;
  }
  const key = CG_TOTAL_GAIN.find((k) => block.num(k) !== null);
  if (key) {
    const gain = block.num(key)!;
    gains.push(gain);
    if (!gain.isZero()) put(c, topic, `ScheduleCG.${term}.${name}`, key, gain, "item", { detail: { ...detail(), ...saleOf(block) } });
    block.leaveOut();
    return true;
  }
  let any = false;
  for (const child of block.keys()) for (const row of block.rows(child)) any = gainsOf(c, row, name, term, sectionCode, gains) || any;
  return any;
}

function cgTerm(c: Ctx, cg: Part, term: Term): void {
  const short = term === "ShortTerm";
  const part = cg.part(short ? "ShortTermCapGainFor23" : "LongTermCapGain23");
  if (!part) return;
  const topic: TaxTopic = short ? "gains.shortTerm" : "gains.longTerm";
  const gains: Dec[] = [];
  for (const key of part.keys()) for (const block of part.rows(key)) gainsOf(c, block, key, term, null, gains);
  const totalKey = short ? "TotalSTCG" : "TotalLTCG";
  const total = part.num(totalKey);
  if (total !== null) put(c, topic, `ScheduleCG.${totalKey}`, totalKey, total, "total");
  // beside the blocks: amounts deemed to be gains, gains passed through by a trust or fund, less what a treaty keeps out of tax
  const deemed = orZero(part.num(short ? "TotalAmtDeemedStcg" : "TotalAmtDeemedLtcg"));
  const passedThrough = orZero(part.num(short ? "PassThrIncNatureSTCG" : "PassThrIncNatureLTCG"));
  const notTaxed = orZero(part.num(short ? "TotalAmtNotTaxUsDTAAStcg" : "TotalAmtNotTaxUsDTAALtcg"));
  for (const [key, amount] of [
    [short ? "TotalAmtDeemedStcg" : "TotalAmtDeemedLtcg", deemed],
    [short ? "PassThrIncNatureSTCG" : "PassThrIncNatureLTCG", passedThrough],
    [short ? "TotalAmtNotTaxUsDTAAStcg" : "TotalAmtNotTaxUsDTAALtcg", notTaxed],
  ] as const) {
    if (!amount.isZero()) put(c, topic, `ScheduleCG.${term}.${key}`, key, amount, "item");
  }
  lines(c, part, topic, `ScheduleCG.${term}`); // what the amounts above are made of, each under its own name
  if (total !== null) partsAddUp(c, short ? "parts: Schedule CG, short-term" : "parts: Schedule CG, long-term", short ? SCHEDULE.cgShort : SCHEDULE.cgLong, sum(gains).plus(deemed).plus(passedThrough).minus(notTaxed), total);
}

/** Schedule CG's own totals, in the order they are kept; and what the rows of its quarter-wise table are, by their names. */
export const SCHEDULE_CG: readonly Spec[] = [
  spec("SumOfCGIncm", "gains.total", "ScheduleCG.SumOfCGIncm", "total"),
  spec("TotScheduleCGFor23", "gains.total", "ScheduleCG.TotScheduleCGFor23", "total", true),
  spec("DeducClaimInfo.TotDeductClaim", "gains.total", "ScheduleCG.DeducClaimInfo.TotDeductClaim", "total"),
];
export const GAIN_PERIODS: readonly (readonly [RegExp, TaxTopic])[] = [
  [/^LongTerm/, "gains.longTerm"],
  [/^ShortTerm/, "gains.shortTerm"],
];

function scheduleCG(c: Ctx, form: Part): void {
  const cg = form.part("ScheduleCGFor23");
  if (!cg) return;
  cgTerm(c, cg, "ShortTerm");
  cgTerm(c, cg, "LongTerm");
  take(c, cg, SCHEDULE_CG);
  otherRows(c, cg, "ScheduleCG", { key: "CapGain", name: SCHEDULE.gains, parts: ["ShortTermCapGainFor23.TotalSTCG", "LongTermCapGain23.TotalLTCG"], sumOfParts: "SumOfCGIncm", total: "TotScheduleCGFor23" });
  cg.leaveOut("DeducClaimInfo"); // the dates and accounts of what was reinvested
  // the losses of the head set off against its gains: a row a kind of gain, a column a kind of loss
  const setOff = cg.part("CurrYrLosses");
  for (const row of setOff?.keys() ?? []) {
    const cells = setOff!.part(row);
    if (!cells) continue;
    const kind = /^In(Stcg|Ltcg)/.exec(row);
    if (kind) {
      const after = cells.num("CurrYrCapGain");
      const before = cells.num("CurrYearIncome");
      const rate = rateOf(row);
      if (after !== null && !(after.isZero() && orZero(before).isZero())) {
        put(c, kind[1] === "Stcg" ? "gains.shortTerm" : "gains.longTerm", `ScheduleCG.CurrYrLosses.${row}`, "CurrYrCapGain", after, "item", { detail: { ...(rate ? { rate } : {}), ...(before ? { beforeSetOff: before.toFixed() } : {}) } });
      }
    } else if (row === "TotLossSetOff" || row === "LossRemainSetOff") {
      for (const key of cells.keys()) {
        const amount = cells.num(key);
        const rate = rateOf(key);
        if (amount !== null && !amount.isZero()) put(c, row === "TotLossSetOff" ? "losses.setOff" : "losses.carried", `ScheduleCG.CurrYrLosses.${row}.${key}`, key, amount, "item", rate ? { detail: { rate } } : {});
      }
    }
  }
  setOff?.leaveOut();
  // the gains by the period they arose in, as advance tax counts them
  const accrual = cg.part("AccruOrRecOfCG");
  for (const key of accrual?.keys() ?? []) {
    const topic = GAIN_PERIODS.find(([re]) => re.test(key))?.[1] ?? "other";
    const rate = rateOf(key);
    byPeriod(c, accrual!.part(key), topic, `ScheduleCG.AccruOrRecOfCG.${key}`, key, rate ? { rate } : {});
  }
}

/** Schedule 112A, and Schedule 115AD(1)(b)(iii) which has its shape: one row a sale, and the table's totals. */
function scheduleOfSales(c: Ctx, form: Part, name: "Schedule112A" | "Schedule115AD", section: string, schedule: () => string): void {
  const s = form.part(name);
  if (!s) return;
  const end = name.replace("Schedule", "");
  const rowsKey = s.keys().find((k) => s.rows(k).length > 0);
  let gainOfRows = ZERO;
  let saleOfRows = ZERO;
  for (const row of rowsKey ? s.rows(rowsKey) : []) {
    const gain = row.num("Balance");
    if (gain === null) continue; // a row in a shape not seen: its figures hold the file
    gainOfRows = gainOfRows.plus(gain);
    saleOfRows = saleOfRows.plus(orZero(row.num("TotSaleValue")));
    const detail: Record<string, string> = { section };
    for (const [as, rel] of [
      ["isin", "ISINCode"],
      ["security", "ShareUnitName"],
      ["acquired", "ShareOnOrBefore"], // BE: on or before 31 Jan 2018; AE: after
      ["transferred", "ShareTransferredOnOrBefore"], // BE: before 23 Jul 2024; AE: on or after
    ] as const) {
      const v = row.text(rel);
      if (v) detail[as] = v;
    }
    for (const [as, rel] of [
      ["quantity", "NumSharesUnits"],
      ["salePrice", "SalePricePerShareUnit"],
      ["saleValue", "TotSaleValue"],
      ["cost", "CostAcqWithoutIndx"],
      ["costTaken", "AcquisitionCost"], // the cost the schedule takes: the higher of the cost and the lower of the 31 Jan 2018 value and the sale value
      ["lowerOfFmvAndSale", "LTCGBeforelower6and11"],
      ["fmvPerUnit", "FairMktValuePerShareunit"],
      ["fmv31Jan2018", "TotFairMktValueCapAst"],
      ["expenses", "ExpExclCnctTransfer"],
      ["deductions", "TotalDeductions"],
    ] as const) {
      const v = row.num(rel);
      if (v !== null && !v.isZero()) detail[as] = v.toFixed();
    }
    put(c, "gains.longTerm", `${name}.Balance`, "Balance", gain, "item", { detail });
    row.leaveOut();
  }
  const total = s.num(`Balance${end}`);
  const detail: Record<string, string> = { section };
  for (const [as, rel] of [
    ["saleValue", `SaleValue${end}`],
    ["cost", `CostAcqWithoutIndx${end}`],
    ["costTaken", `AcquisitionCost${end}`],
    ["lowerOfFmvAndSale", `LTCGBeforelowerB1B2${end}`],
    ["fmv31Jan2018", `FairMktValueCapAst${end}`],
    ["expenses", `ExpExclCnctTransfer${end}`],
    ["deductions", `Deductions${end}`],
    ["gainBefore23Jul2024", `Balance${end}BE`],
    ["gainAfter23Jul2024", `Balance${end}AE`],
    ["gainOfBoth", `TotalBalance${end}`],
  ] as const) {
    const v = s.num(rel);
    if (v !== null && !v.isZero()) detail[as] = v.toFixed();
  }
  if (total !== null) put(c, "gains.longTerm", `${name}.Balance${end}`, `Balance${end}`, total, "total", { detail });
  // a schedule with a total and no row at all has missed its rows
  rowsAddUp(c, `rows: ${name}, gain`, schedule, gainOfRows, total);
  rowsAddUp(c, `rows: ${name}, sale value`, schedule, saleOfRows, s.num(`SaleValue${end}`));
}

/**
 * A schedule the mapping has no name for: kept as "other" under the form's own names when it is one
 * table of rows with totals beside it and a column of the rows adds up to them. The rows' other figures go with each row; a
 * text is not kept. One that does not add up so is left unread, and holds the file.
 */
function unnamedSchedules(c: Ctx, form: Part): void {
  for (const key of form.keys()) {
    if (!/^Schedule/.test(key) || LEFT_OUT.test(key) || form.touched(key)) continue;
    const s = form.part(key);
    if (!s) continue;
    const tables = s.keys().filter((k) => s.rows(k).length > 0);
    const totals = s.keys().filter((k) => A_SUM.test(k) && s.peek(k) !== null);
    if (tables.length !== 1 || totals.length === 0) continue;
    const rows = s.rows(tables[0]!);
    const stated = sum(totals.map((k) => orZero(s.peek(k))));
    const columns = [...new Set(rows.flatMap((row) => row.keys()))].filter((k) => rows.every((row) => row.peek(k) !== null));
    // where more than one adds up (a cost of nothing), the last is what the others lead to
    const column = columns.filter((k) => near(sum(rows.map((row) => orZero(row.peek(k)))), stated, ROWS)).at(-1);
    if (column === undefined) continue;
    for (const row of rows) {
      const amount = orZero(row.peek(column));
      const detail = Object.fromEntries(row.keys().flatMap((k) => (k !== column && row.peek(k)?.isZero() === false ? [[k, row.peek(k)!.toFixed()] as const] : [])));
      if (!amount.isZero()) put(c, "other", `${key}.${column}`, column, amount, "item", { detail });
    }
    for (const k of totals) put(c, "other", `${key}.${k}`, k, orZero(s.peek(k)), "total");
    form.leaveOut(key);
    c.checks.push({ id: `rows: ${key}`, ok: true });
  }
}

/** The kinds of interest Schedule OS asks for, which add up to its "interest, gross". */
const OS_INTEREST: readonly (readonly [string, TaxTopic])[] = [
  ["IntrstFrmSavingBank", "interest.savings"],
  ["IntrstFrmTermDeposit", "interest.deposit"],
  ["IntrstFrmIncmTaxRefund", "interest.refund"],
  ["NatofPassThrghIncome", "interest.other"],
  ["IntrstFrmOthers", "interest.other"],
  ["IntrstSec10XIFirstProviso", "interest.other"],
  ["IntrstSec10XISecondProviso", "interest.other"],
  ["IntrstSec10XIIFirstProviso", "interest.other"],
  ["IntrstSec10XIISecondProviso", "interest.other"],
];

function scheduleOS(c: Ctx, form: Part): void {
  const os = form.part("ScheduleOS");
  if (!os) return;
  const inner = os.part("IncOthThanOwnRaceHorse");
  if (inner) {
    take(c, inner, [
      spec("DividendGross", "dividend", "ScheduleOS.DividendGross", "total", true),
      spec("DividendOthThan22e", "dividend", "ScheduleOS.DividendOthThan22e"),
      spec("Dividend22e", "dividend", "ScheduleOS.Dividend22e"),
      spec("Dividend22f", "dividend", "ScheduleOS.Dividend22f"),
      spec("InterestGross", "otherSources", "ScheduleOS.InterestGross"),
      spec("GrossIncChrgblTaxAtAppRate", "otherSources", "ScheduleOS.GrossIncChrgblTaxAtAppRate", "total"),
      spec("BalanceNoRaceHorse", "otherSources", "ScheduleOS.BalanceNoRaceHorse", "total"),
      ...OS_INTEREST.map(([key, topic]) => spec(key, topic, `ScheduleOS.${key}`)),
    ]);
    const gross = inner.num("InterestGross");
    if (gross !== null) partsAddUp(c, "parts: Schedule OS, interest", SCHEDULE.osInterest, sum(OS_INTEREST.map(([key]) => orZero(inner.num(key)))), gross);
    // every other line of the head, under its own name
    lines(c, inner, "otherSources", "ScheduleOS");
    for (const sub of ["Deductions", "TaxAccumulatedBalRecPF", "IncChargblSplRateOS"]) lines(c, inner.part(sub), "otherSources", `ScheduleOS.${sub}`);
    inner.leaveOut("Deductions.UsrIntExp57"); // what was typed, beside the figure the schedule took
    for (const row of inner.part("OthersInc")?.rows("OthersIncDtls") ?? []) {
      // the nature of the income is free text and is not kept
      const amount = row.num("OthAmount");
      row.leaveOut();
      if (amount !== null && !amount.isZero()) put(c, "otherSources", "ScheduleOS.OthersInc.OthAmount", "OthAmount", amount, "item");
    }
  }
  lines(c, os.part("IncFromOwnHorse"), "otherSources", "ScheduleOS.IncFromOwnHorse");
  take(c, os, [spec("TotOthSrcNoRaceHorse", "otherSources", "ScheduleOS.TotOthSrcNoRaceHorse", "total"), spec("IncChargeable", "otherSources", "ScheduleOS.IncChargeable", "total", true)]);
  // the quarter-wise tables: dividends and the other income taxed at rates of its own
  for (const key of os.keys()) if (os.part(key)?.part("DateRange")) byPeriod(c, os.part(key), /^Dividend/.test(key) ? "dividend" : "otherSources", `ScheduleOS.${key}`, key);
}

/** A field of Chapter VI-A that is one section's deduction: "Section80C", "Section80CCD1B", "AnyOthSec80CCH". */
const VIA_SECTION = /^(?:Section|AnyOthSec)(80\w+)$/;
const VIA_SUBTOTALS = ["TotPartBchapterVIA", "TotPartCchapterVIA", "TotPartCAandDchapterVIA"] as const;

/**
 * Deductions under Chapter VI-A: `DeductUndChapVIA` holds what the return allows and `UsrDeductUndChapVIA` what was typed.
 * The allowed figure is the one kept; where a section stands only among the typed ones (the latest years list the sections
 * there alone) that figure is kept and marked as claimed.
 */
function chapterVIA(c: Ctx, holder: Part | null, totalCode: string): void {
  if (!holder) return;
  const allowed = holder.part("DeductUndChapVIA");
  const typed = holder.part("UsrDeductUndChapVIA");
  const names = [...new Set([...(allowed?.keys() ?? []), ...(typed?.keys() ?? [])])];
  for (const name of names) {
    const m = VIA_SECTION.exec(name);
    if (!m || NOT_AN_AMOUNT.test(name)) continue;
    const a = allowed?.num(name) ?? null;
    const u = typed?.num(name) ?? null;
    const amount = a ?? u;
    if (amount === null || (amount.isZero() && orZero(u).isZero())) continue;
    const detail: Record<string, string> = { section: m[1]! };
    if (a === null) detail.figure = "claimed";
    else if (u !== null && !u.eq(a)) detail.claimed = u.toFixed();
    put(c, "deductions", `ScheduleVIA.${name}`, name, amount, "item", { detail });
  }
  for (const key of VIA_SUBTOTALS) {
    const amount = allowed?.num(key) ?? typed?.num(key) ?? null;
    if (amount !== null && !amount.isZero()) put(c, "deductions", `ScheduleVIA.${key}`, key, amount, "total");
  }
  const total = allowed?.num("TotalChapVIADeductions") ?? typed?.num("TotalChapVIADeductions") ?? null;
  if (total !== null) put(c, "deductions", totalCode, "TotalChapVIADeductions", total, "total");
  typed?.leaveOut();
}

function scheduleSI(c: Ctx, form: Part): void {
  const s = form.part("ScheduleSI");
  if (!s) return;
  let income = ZERO;
  let tax = ZERO;
  for (const row of s.rows("SplCodeRateTax")) {
    const inc = orZero(row.num("SplRateInc"));
    const on = orZero(row.num("SplRateIncTax"));
    income = income.plus(inc);
    tax = tax.plus(on);
    const code = row.text("SecCode");
    const rate = row.text("SplRatePercent");
    const section = code ? sectionOfCode(code) : null;
    if (!inc.isZero() || !on.isZero()) {
      put(c, "income.special", "ScheduleSI.SplRateInc", "SplRateInc", inc, "item", {
        detail: { ...(section ? { section } : {}), ...(code ? { sectionCode: code } : {}), ...(rate ? { rate: `${rate}%` } : {}), ...(on.isZero() ? {} : { taxOnIt: on.toFixed() }) },
      });
    }
    row.leaveOut();
  }
  take(c, s, [spec("TotSplRateInc", "income.special", "ScheduleSI.TotSplRateInc", "total", true), spec("TotSplRateIncTax", "tax.onIncome", "ScheduleSI.TotSplRateIncTax", "total", true)]);
  rowsAddUp(c, "rows: Schedule SI, income", SCHEDULE.si, income, s.num("TotSplRateInc"));
  rowsAddUp(c, "rows: Schedule SI, tax", SCHEDULE.si, tax, s.num("TotSplRateIncTax"));
}

function scheduleEI(c: Ctx, form: Part): void {
  const s = form.part("ScheduleEI");
  if (s) {
    take(c, s, [spec("TotalExemptInc", "exempt", "ScheduleEI.TotalExemptInc", "total", true)]);
    lines(c, s, "exempt", "ScheduleEI");
    // rows of other exempt income: the nature is free text and is not kept
    for (const key of s.keys()) {
      for (const row of s.part(key)?.rows("OthersIncDtls") ?? s.rows(key)) {
        const amount = row.num("OthAmount");
        if (amount === null) continue;
        row.leaveOut();
        if (!amount.isZero()) put(c, "exempt", "ScheduleEI.OthersInc.OthAmount", "OthAmount", amount, "item");
      }
    }
  }
  // ITR-1 and ITR-4 state exempt interest as one figure of its own
  take(c, form, [spec("TaxExmpIntInc", "exempt", "ScheduleEI.InterestInc")]);
}

// -- Losses -----------------------------------------------------------------------------------------------------------------

/** Schedule CYLA and Schedule BFLA: a row a head of income, a column a loss set off against it; then the columns' totals. */
function setOffSchedule(c: Ctx, form: Part, name: "ScheduleCYLA" | "ScheduleBFLA"): void {
  const s = form.part(name);
  if (!s) return;
  const inner = name === "ScheduleCYLA" ? "IncCYLA" : "IncBFLA";
  for (const head of s.keys()) {
    const cells = s.part(head)?.part(inner);
    if (!cells) continue;
    for (const key of cells.keys()) {
      if (!/Setoff$/.test(key)) continue; // the head's income before and after is in its own schedule
      const amount = cells.num(key);
      if (amount !== null && !amount.isZero()) put(c, "losses.setOff", `${name}.${head}.${key}`, key, amount, "item", { detail: { against: head } });
    }
  }
  for (const [group, topic] of [
    ["TotalLossSetOff", "losses.setOff"],
    ["TotalBFLossSetOff", "losses.setOff"],
    ["LossRemAftSetOff", "losses.carried"],
    ["TotalCurYr", "other"],
  ] as const) {
    const totals = s.part(group);
    for (const key of totals?.keys() ?? []) {
      const amount = totals!.num(key);
      if (amount !== null && !amount.isZero()) put(c, topic, `${name}.${group}.${key}`, key, amount, "total");
    }
  }
  take(c, s, [spec("IncomeOfCurrYrAftCYLABFLA", "other", `${name}.IncomeOfCurrYrAftCYLABFLA`, "total")]);
  s.leaveOut();
}

/** Schedule CFL: losses brought forward a year a row, what of them was set off, this year's loss, and what is carried forward. */
function scheduleCFL(c: Ctx, form: Part): void {
  const s = form.part("ScheduleCFL");
  if (!s) return;
  for (const row of s.keys()) {
    const summary = s.part(row)?.part("LossSummaryDetail");
    const year = s.part(row)?.part("CarryFwdLossDetail");
    const cells = summary ?? year;
    if (!cells) continue;
    const filed = cells.text("DateOfFiling");
    for (const key of cells.keys()) {
      if (key === "DateOfFiling") continue;
      const amount = cells.num(key);
      if (amount === null || amount.isZero()) continue;
      put(c, row === "AdjTotBFLossInBFLA" ? "losses.setOff" : "losses.carried", `ScheduleCFL.${row}.${key}`, key, amount, summary ? "total" : "item", { detail: { row, ...(filed && isIsoDate(filed) ? { filedOn: filed } : {}) } });
    }
  }
  s.leaveOut();
}

// -- Tax paid abroad, assets abroad -----------------------------------------------------------------------------------------

function scheduleTR(c: Ctx, form: Part): void {
  const s = form.part("ScheduleTR1");
  if (!s) return;
  take(c, s, [
    spec("TotalTaxPaidOutsideIndia", "other", "ScheduleTR1.TotalTaxPaidOutsideIndia", "total"),
    spec("TotalTaxReliefOutsideIndia", "tax.relief", "ScheduleTR1.TotalTaxReliefOutsideIndia", "total", true),
    spec("TaxReliefOutsideIndiaDTAA", "tax.relief", "ScheduleTR1.TaxReliefOutsideIndiaDTAA", "item", false, { section: "90" }),
    spec("TaxReliefOutsideIndiaNotDTAA", "tax.relief", "ScheduleTR1.TaxReliefOutsideIndiaNotDTAA", "item", false, { section: "91" }),
  ]);
  for (const key of s.keys()) {
    for (const row of s.rows(key)) {
      const relief = row.num("TaxReliefOutsideIndia");
      if (relief === null) continue;
      const paid = row.num("TaxPaidOutsideIndia");
      const country = row.text("CountryName");
      row.leaveOut(); // the person's tax number abroad is not kept
      if (!relief.isZero() || (paid !== null && !paid.isZero())) {
        put(c, "tax.relief", "ScheduleTR1.TaxReliefOutsideIndia", "TaxReliefOutsideIndia", relief, "item", { detail: { ...(country ? { country } : {}), ...(paid ? { taxPaid: paid.toFixed() } : {}) } });
      }
    }
  }
}

/**
 * The value figures of Schedule FA's tables, by the names the return gives them. Nothing else of a row is kept: a row
 * names an account, an institution, an address and a number.
 */
const FA_VALUES = new Set([
  "PeakBalanceDuringYear",
  "PeakBalanceDuringPeriod",
  "ClosingBalance",
  "IntrstAccured",
  "GrossAmtPaidCredited",
  "InitialValOfInvstmnt",
  "TotGrossAmtPaidCredited",
  "TotGrossProceeds",
  "CashValOrSurrenderVal",
  "TotalInvestment",
  "IncFromInterest",
  "IncDrvProperty",
  "IncDrvAsset",
  "IncTaxAmt",
  "PeakBalanceOrInvestment",
  "IncAccuredInAcc",
  "IncOfferedAmt",
  "IncDrvFromTrust",
  "IncDerived",
]);

function scheduleFA(c: Ctx, form: Part): void {
  const s = form.part("ScheduleFA");
  if (!s) return;
  for (const table of s.keys()) {
    const rows = s.rows(table);
    rows.forEach((row, i) => {
      for (const key of row.keys()) {
        if (!FA_VALUES.has(key)) continue;
        const amount = row.num(key);
        if (amount !== null && !amount.isZero()) put(c, "other", `ScheduleFA.${table}.${key}`, key, amount, "item", { detail: { schedule: "FA", table, row: String(i + 1), rows: String(rows.length) } });
      }
    });
  }
  s.leaveOut();
}

// -- Tax deducted, collected and paid ---------------------------------------------------------------------------------------

/** Where a row of a TDS or TCS table states the income, the tax taken, and the tax claimed this year: every name seen. */
const WITHHELD_INCOME = ["GrossAmount", "IncChrgSal", "RcptDtls26AS"] as const;
const WITHHELD_TAX = ["TaxDeductCreditDtls.TaxDeductedOwnHands", "TotalTDSSal", "TotTDSOnAmtPaid", "TCSCurrFYDtls.TCSAmtCollOwnHand", "TotalTCS"] as const;
const WITHHELD_CLAIMED = ["TaxDeductCreditDtls.TaxClaimedOwnHands", "TaxDeductCreditDtls.TaxCreditedOwnHands", "ClaimOutOfTotTDSOnAmtPaid", "TCSClaimedThisYearDtls.TCSAmtCollOwnHand", "AmtTCSClaimedThisYear", "TotalTDSSal"] as const;

/**
 * A TDS or TCS table: a row a deductor. The deductor's name is kept where the table has one (the tables of ITR-1 and ITR-4
 * and the salary table); the table of ITR-2 and ITR-3 for other income names a deductor by its TAN alone, which is not
 * kept. The table's total is the tax claimed this year, and its rows must add up to it.
 */
function withheld(c: Ctx, s: Part | null, o: { topic: "tax.tds" | "tax.tcs"; rows: string; rowCode: string; total: string; totalCode: string; id: string; schedule: () => string }): Dec | null {
  if (!s) return null;
  let claimedOfRows = ZERO;
  for (const row of s.rows(o.rows)) {
    const income = row.first(...WITHHELD_INCOME);
    const tax = row.first(...WITHHELD_TAX);
    const claimed = row.first(...WITHHELD_CLAIMED);
    claimedOfRows = claimedOfRows.plus(orZero(claimed));
    const detail: Record<string, string> = {};
    if (claimed !== null) detail.claimed = claimed.toFixed();
    for (const [as, rel] of [
      ["head", "HeadOfIncome"],
      ["section", "TDSSection"],
      ["deductedIn", "DeductedYr"],
    ] as const) {
      const v = row.text(rel);
      if (v) detail[as] = v;
    }
    for (const [as, rel] of [
      ["broughtForward", "BroughtFwdTDSAmt"],
      ["carriedForward", "AmtCarriedFwd"],
    ] as const) {
      const v = row.num(rel);
      if (v !== null && !v.isZero()) detail[as] = v.toFixed();
    }
    const party = row.text("EmployerOrDeductorOrCollectDetl.EmployerOrDeductorOrCollecterName");
    row.leaveOut(); // the TAN, whose credit it is, and a tenant's or buyer's PAN are not kept
    if (orZero(income).isZero() && orZero(tax).isZero() && orZero(claimed).isZero()) continue;
    put(c, o.topic, o.rowCode, leafOf(o.rowCode), orZero(income), "item", { ...(party ? { party } : {}), ...(tax ? { tax } : {}), detail });
  }
  const total = s.num(o.total);
  if (total !== null) put(c, o.topic, o.totalCode, o.total, total, "total");
  rowsAddUp(c, o.id, o.schedule, claimedOfRows, total);
  return total;
}

/** Advance tax and self-assessment tax paid by challan: a row a payment. A payment up to 31 Mar of the year is advance tax. */
function taxPayments(c: Ctx, s: Part | null): Dec | null {
  if (!s) return null;
  const yearEnd = `${c.fy + 1}-03-31`;
  let rows = ZERO;
  for (const row of s.rows("TaxPayment")) {
    const amount = row.num("Amt");
    const day = row.text("DateDep");
    row.leaveOut(); // the bank's code and the challan's number are not kept
    if (amount === null) continue;
    rows = rows.plus(amount);
    const dated = day !== null && isIsoDate(day);
    put(c, !dated ? "tax.paid" : day <= yearEnd ? "tax.advance" : "tax.selfAssessment", "ScheduleIT.TaxPayment", "Amt", amount, "item", dated ? { date: day } : {});
  }
  const total = s.num("TotalTaxPayments");
  if (total !== null) put(c, "tax.paid", "ScheduleIT.TotalTaxPayments", "TotalTaxPayments", total, "total");
  rowsAddUp(c, "rows: tax payments", SCHEDULE.it, rows, total);
  return total;
}

const TDS1 = { topic: "tax.tds", rows: "TDSonSalary", rowCode: "ScheduleTDS1.TDSonSalary", total: "TotalTDSonSalaries", totalCode: "ScheduleTDS1.TotalTDSonSalaries", id: "rows: TDS on salary", schedule: SCHEDULE.tds1 } as const;
const TDS2 = { topic: "tax.tds", rowCode: "ScheduleTDS2.TDSOthThanSalaryDtls", total: "TotalTDSonOthThanSals", totalCode: "ScheduleTDS2.TotalTDSonOthThanSals", id: "rows: TDS on other income", schedule: SCHEDULE.tds2 } as const;
const TCS = { topic: "tax.tcs", rows: "TCS", rowCode: "ScheduleTCS.TCS", total: "TotalSchTCS", totalCode: "ScheduleTCS.TotalSchTCS", id: "rows: TCS", schedule: SCHEDULE.tcs } as const;

/** The tables come to what the computation counts for them among the taxes paid. */
function carried(c: Ctx, id: string, tables: (Dec | null)[], stated: Dec | null, problem: (total: string, stated: string) => string): void {
  if (stated === null || tables.every((v) => v === null)) return;
  const total = sum(tables.map(orZero));
  check(c, id, near(total, stated, ROWS), () => problem(money(total), money(stated)));
}

function allCarried(c: Ctx, paid: ReturnType<typeof taxesPaid>, tds: (Dec | null)[], tcs: Dec | null, challans: Dec | null): void {
  carried(c, "TDS tables are the TDS counted", tds, paid.tds, (total, stated) => t("imports.taxDocs.itr.tdsCarried", { total, stated }));
  carried(c, "TCS table is the TCS counted", [tcs], paid.tcs, (total, stated) => t("imports.taxDocs.itr.tcsCarried", { total, stated }));
  carried(c, "tax payments are the advance and self-assessment tax counted", [challans], paid.challans, (total, stated) => t("imports.taxDocs.itr.paymentsCarried", { total, stated }));
}

// -- The two layouts --------------------------------------------------------------------------------------------------------

/** Parts of a return that are known and of which nothing is kept: who the person is, the accounts, and workings. */
const LEFT_OUT = /^(CreationInfo|Form_ITR\w*|PersonalInfo|FilingStatus|Verification|PartA_GEN\d*|PartA_139_8A|PARTA_BS|PARTA_OI|ManufacturingAccount|TradingAccount|ScheduleDPM|ScheduleDOA|ScheduleDEP|ScheduleDCG|ScheduleESR|ITR3ScheduleUD|ScheduleICDS|ScheduleAMT|ScheduleAMTC|ScheduleDI|ScheduleIF|ScheduleTPSA|Schedule80\w+|NatOfBus|TotalHeavyVehcl)$/;

/** The schedules of income ITR-2 and ITR-3 hold, in the order they are read. */
export const INCOME_SCHEDULES: readonly { id: string; read: (c: Ctx, form: Part) => void }[] = [
  { id: "S", read: scheduleS },
  { id: "HP", read: scheduleHP },
  { id: "BP", read: business },
  { id: "CG", read: scheduleCG },
  { id: "112A", read: (c, form) => scheduleOfSales(c, form, "Schedule112A", "112A", SCHEDULE.s112A) },
  { id: "115AD", read: (c, form) => scheduleOfSales(c, form, "Schedule115AD", "115AD", SCHEDULE.s115AD) },
  { id: "OS", read: scheduleOS },
];

/** ITR-2 and ITR-3. */
function scheduleLayout(c: Ctx, form: Part): void {
  partBTI(c, form);
  const paid = partBTTI(c, form);
  partBATI(c, form);
  for (const s of INCOME_SCHEDULES) s.read(c, form);
  setOffSchedule(c, form, "ScheduleCYLA");
  setOffSchedule(c, form, "ScheduleBFLA");
  scheduleCFL(c, form);
  chapterVIA(c, form.part("ScheduleVIA"), "ScheduleVIA.TotalChapVIADeductions");
  scheduleSI(c, form);
  scheduleEI(c, form);
  scheduleTR(c, form);
  scheduleFA(c, form);
  const tds1 = withheld(c, form.part("ScheduleTDS1"), TDS1);
  const tds2 = withheld(c, form.part("ScheduleTDS2"), { ...TDS2, rows: "TDSOthThanSalaryDtls" });
  const s3 = form.part("ScheduleTDS3");
  const rows3 = s3?.keys().find((k) => s3.rows(k).length > 0) ?? "TDS3Details";
  const tds3 = withheld(c, s3, { topic: "tax.tds", rows: rows3, rowCode: "ScheduleTDS3.TDS3Details", total: "TotalTDS3OnOthThanSal", totalCode: "ScheduleTDS3.TotalTDS3OnOthThanSal", id: "rows: TDS on property", schedule: SCHEDULE.tds3 });
  const tcs = withheld(c, form.part("ScheduleTCS"), TCS);
  const challans = taxPayments(c, form.part("ScheduleIT"));
  allCarried(c, paid, [tds1, tds2, tds3], tcs, challans);
  unnamedSchedules(c, form);
}

const FLAT_INCOME: readonly Spec[] = [
  spec("IncomeFromSal", "salary", `${TI}.Salaries`, "total", true),
  ...["Salary", "AlwnsNotExempt", "PerquisitesValue", "ProfitsInSalary", "DeductionUs16"].map((k) => spec(k, "salary", `ScheduleS.${k}`)),
  spec("TotalIncomeOfHP", "houseProperty", `${TI}.IncomeFromHP`, "total", true),
  spec("GrossRentReceived", "rent", "ScheduleHP.GrossRentReceived"),
  ...["TaxPaidlocalAuth", "AnnualValue", "AnnualValue30Percent", "InterestPayable"].map((k) => spec(k, "houseProperty", `ScheduleHP.${k}`)),
  spec("IncomeFromBusinessProf", "business", `${TI}.TotProfBusGain`, "total", true),
  spec("IncomeOthSrc", "otherSources", `${TI}.TotIncFromOS`, "total", true),
  spec("GrossTotIncome", "income.gross", `${TI}.GrossTotalIncome`, "total", true),
  spec("TotalIncome", "income.total", `${TI}.TotalIncome`, "total", true),
];

const FLAT_TAX: readonly Spec[] = [
  spec("TotalTaxPayable", "tax.onIncome", `${TTI}.TaxPayableOnTotInc`, "total", true),
  spec("Rebate87A", "tax.rebate", `${TTI}.Rebate87A`, "total", true),
  spec("TaxPayableOnRebate", "other", `${TTI}.TaxPayableOnRebate`, "total"),
  spec("SurchargeOnAboveCrore", "tax.surcharge", `${TTI}.TotalSurcharge`, "total", true),
  spec("EducationCess", "tax.cess", `${TTI}.EducationCess`, "total", true),
  spec("GrossTaxLiability", "other", `${TTI}.GrossTaxLiability`, "total"),
  spec("Section89", "tax.relief", `${TTI}.TotTaxRelief`, "total", true, { section: "89" }),
  spec("NetTaxLiability", "tax.liability", `${TTI}.NetTaxLiability`, "total", true),
  ...interestSpecs("IntrstPay"),
  spec("TotalIntrstPay", "tax.interest", `${TTI}.TotalIntrstPay`, "total", true),
  spec("TotTaxPlusIntrstPay", "other", `${TTI}.AggregateTaxInterestLiability`, "total", true),
];

/** ITR-1 and ITR-4. */
function flatLayout(c: Ctx, form: Part): void {
  const income = form.part("ITR1_IncomeDeductions") ?? form.part("IncomeDeductions");
  if (income) {
    take(c, income, FLAT_INCOME);
    chapterVIA(c, income, `${TI}.TotDeductUndSchVIA`);
    const heads = sum(["IncomeFromSal", "TotalIncomeOfHP", "IncomeFromBusinessProf", "IncomeOthSrc"].map((k) => orZero(income.num(k))));
    const gross = orZero(income.num("GrossTotIncome"));
    check(c, "heads add up", near(heads, gross, ROWS), () => t("imports.taxDocs.itr.headsDiffer", { sum: money(heads), total: money(gross) }));
    totalIncomeFollows(c, gross, orZero(income.part("DeductUndChapVIA")?.num("TotalChapVIADeductions") ?? null), orZero(income.num("TotalIncome")));
  }
  const tax = form.part("ITR1_TaxComputation") ?? form.part("TaxComputation");
  take(c, tax, FLAT_TAX);
  const paid = taxesPaid(c, form, tax?.num("TotTaxPlusIntrstPay") ?? null);
  const bp = form.part("ScheduleBP");
  presumptive(c, bp);
  take(c, bp, [spec("TotalTurnoverGrsRcptGSTIN", "business", "ScheduleBP.TotalTurnoverGrsRcptGSTIN")]);
  bp?.leaveOut(); // what the business owes and owns
  scheduleEI(c, form);
  const tds1 = withheld(c, form.part("TDSonSalaries"), TDS1);
  const tds2 = withheld(c, form.part("TDSonOthThanSals"), { ...TDS2, rows: "TDSonOthThanSal" });
  const tcs = withheld(c, form.part("ScheduleTCS"), TCS);
  const challans = taxPayments(c, form.part("TaxPayments") ?? form.part("ScheduleIT"));
  allCarried(c, paid, [tds1, tds2], tcs, challans);
}

// -- The file ---------------------------------------------------------------------------------------------------------------

const FORM_KEY = /^ITR(\d)[A-Z]?$/;
const READ_FORMS = new Set(["1", "2", "3", "4"]);
/** How many unknown fields a note names before it says there are more. */
const NAMED = 6;

/** The form's key and its content, from a file's `ITR` root; null when the tree is no return. */
function formOf(tree: Json): { key: string; form: Rec } | null {
  if (!isRec(tree)) return null;
  const root = tree.ITR;
  if (!isRec(root)) return null;
  for (const [key, form] of Object.entries(root)) if (FORM_KEY.test(key) && isRec(form) && Object.keys(form).some((k) => /^(Form_ITR|CreationInfo$|PartA_GEN|PersonalInfo$|FilingStatus$)/.test(k))) return { key, form };
  return null;
}

/** Read a return from its tree: a parsed JSON file, or an XML file read into the same shape (`{ ITR: … }`). */
export function readItrTree(tree: Json): ItrRead {
  const found = formOf(tree);
  if (!found) throw new Error(t("imports.taxDocs.itr.notReturn"));
  const seen = new Seen();
  const form = new Part(found.form, "", seen);
  const about = Object.keys(found.form).find((k) => /^Form_ITR/.test(k));
  const fy = fyOfAssessmentYear(about ? (form.text(`${about}.AssessmentYear`) ?? "") : "");
  if (fy === null) throw new Error(t("imports.taxDocs.itr.noYear"));
  const number = FORM_KEY.exec(found.key)![1]!;
  const name = `ITR-${found.key.slice(3)}`;
  const status = form.part("PartA_GEN1.FilingStatus") ?? form.part("FilingStatus");
  const filing = filingOf(status);
  const regime = regimeOf(status, fy);
  const c: Ctx = { fy, entries: [], problems: [], checks: [] };
  const warnings: string[] = [];
  if (!READ_FORMS.has(number) || found.key !== `ITR${number}`) {
    warnings.push(t("imports.taxDocs.itr.formNotRead", { form: name }));
  } else if (form.part("PartB-TI") ?? form.part("PartB_TI")) {
    scheduleLayout(c, form);
  } else if (form.part("ITR1_IncomeDeductions") ?? form.part("IncomeDeductions")) {
    flatLayout(c, form);
  } else {
    warnings.push(t("imports.taxDocs.itr.layoutNotRead", { form: name }));
  }
  if (warnings.length === 0) {
    for (const [key, part] of Object.entries(found.form)) if (LEFT_OUT.test(key)) seen.leaveOut(part, key);
    const unplaced = new Set<string>();
    unplacedFields(found.form, "", seen, unplaced);
    c.checks.push({ id: "every figure has a place", ok: unplaced.size === 0 });
    if (unplaced.size > 0) {
      const fields = [...unplaced].sort();
      warnings.push(
        fields.length > NAMED ? t("imports.taxDocs.itr.unplacedMany", { count: fields.length, fields: list(fields.slice(0, NAMED)) }) : t("imports.taxDocs.itr.unplaced", { count: fields.length, fields: list(fields) }),
      );
    }
  }
  warnings.push(...c.problems);
  const doc: TaxDoc = { kind: "itr", fy, asOf: filedOn(form), form: name, ...(filing ? { filing } : {}), ...(regime ? { regime } : {}), entries: c.entries, warnings };
  return { doc, checks: c.checks };
}

// -- Recognising the file ---------------------------------------------------------------------------------------------------

const ITR_NAMESPACE = /^https?:\/\/incometaxindiaefiling\.gov\.in\/main\/?$/i;
/** A return is a few hundred kilobytes; nothing near this size is one. */
const MAX_BYTES = 32 * 1024 * 1024;
const HEAD = 4096;

function textOf(bytes: Uint8Array, upTo?: number): string {
  return new TextDecoder("utf-8").decode(upTo === undefined ? bytes : bytes.subarray(0, upTo)).replace(/^\uFEFF/, "");
}

/** The first character of the file that is not space. */
function opensWith(input: ParseInput): string {
  return textOf(input.bytes, 64).trimStart().charAt(0);
}

/** A JSON file's tree when it is a return's: an object whose `ITR` holds a form's key. Null for any other file. */
function jsonReturn(input: ParseInput): Json | null {
  if (input.bytes.length > MAX_BYTES || opensWith(input) !== "{") return null;
  try {
    const tree: Json = JSON.parse(textOf(input.bytes));
    return formOf(tree) ? tree : null;
  } catch {
    return null;
  }
}

/** Whether an XML file's root is `ITR` in the department's namespace for a return. */
function isXmlReturn(input: ParseInput): boolean {
  if (input.bytes.length > MAX_BYTES || opensWith(input) !== "<") return false;
  const root = xmlRootOf(textOf(input.bytes, HEAD));
  return root !== null && root.name === "ITR" && root.namespace !== null && ITR_NAMESPACE.test(root.namespace.trim());
}

export const itrJson: TaxDocReader = {
  id: "itr_json",
  kind: "itr",
  label: "Filed income-tax return (JSON)",

  async detect(input: ParseInput): Promise<number> {
    // cheap first: a return's JSON names its root in its first characters, and no other JSON is parsed
    if (opensWith(input) !== "{" || !/"ITR"\s*:\s*\{/.test(textOf(input.bytes, HEAD))) return 0;
    return jsonReturn(input) ? 0.95 : 0;
  },

  async read(input: ParseInput): Promise<TaxDoc> {
    const tree = jsonReturn(input);
    if (tree === null) throw new Error(t("imports.taxDocs.itr.notReturn"));
    return readItrTree(tree).doc;
  },
};

/** An XML return's tree in the JSON's shape; null when the file is not well formed. */
export function xmlReturnTree(input: ParseInput): Json | null {
  const root = parseXml(textOf(input.bytes));
  return root && root.name === "ITR" ? { ITR: root.value } : null;
}

export const itrXml: TaxDocReader = {
  id: "itr_xml",
  kind: "itr",
  label: "Filed income-tax return (XML)",

  async detect(input: ParseInput): Promise<number> {
    return isXmlReturn(input) ? 0.95 : 0;
  },

  async read(input: ParseInput): Promise<TaxDoc> {
    const tree = isXmlReturn(input) ? xmlReturnTree(input) : null;
    if (tree === null) throw new Error(t("imports.taxDocs.itr.notReturn"));
    return readItrTree(tree).doc;
  },
};
