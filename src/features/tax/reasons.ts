import { INCOME_ASSUMPTIONS, INCOME_REASONS, REASON_CODES, TAX_ASSUMPTIONS } from "@/core/tax";
import type { Fmv2018FetchError, Fmv2018MissCode, Fmv2018ValueReason, IncomeAssumption, IncomeReason, NeedKind, ReasonCode, Schedule112ALayoutCode, Schedule112AReason, TaxAssumption } from "@/core/tax";
import { t, type StringKey } from "@/strings";

/** Every code the tax module gives that the page words: a text for each is in the catalog under `tax.reasons`. */
export type TaxCode =
  | ReasonCode
  | NeedKind
  | TaxAssumption
  | IncomeReason
  | IncomeAssumption
  | Fmv2018ValueReason
  | Fmv2018MissCode
  | Fmv2018FetchError["code"]
  | Schedule112AReason
  | Schedule112ALayoutCode;

/** A code with no text in the English catalog does not compile: `tax.reasons.<code>` must be a key. */
const keyOf = (code: TaxCode): StringKey => `tax.reasons.${code}`;

// The codes the module gives only as types, listed so that leaving one out does not compile.
const NEED_KINDS: Record<NeedKind, true> = { fmv_2018: true, fmv_2018_restructured: true, cost_inflation_index: true, exchange_rate: true };
const FMV_VALUE_REASONS: Record<Fmv2018ValueReason, true> = { exchanges_differ: true, other_exchange_not_read: true };
const FMV_MISS_CODES: Record<Fmv2018MissCode, true> = { owner_only: true, no_isin: true, not_in_exchange_files: true, no_nav_on_day: true, source_failed: true };
const FMV_FETCH_ERRORS: Record<Fmv2018FetchError["code"], true> = { network: true, http: true, no_bytes: true, not_a_zip: true, layout: true };
const SCHEDULE_REASONS: Record<Schedule112AReason, true> = { after2018_scripwise_not_in_help: true, isin_split_into_rows: true, negative_expense_dropped: true, no_rows: true };
const SCHEDULE_LAYOUTS: Record<Schedule112ALayoutCode, true> = { ok: true, form_not_published: true, extra_field_not_confirmed: true, layout_not_checked: true, before_section_112a: true };
const names = <K extends string>(o: Record<K, true>): K[] => Object.keys(o) as K[];

/** Every code that has a text but the module's own reasons, which an add-on may add to: once. */
const OTHER_CODES: readonly TaxCode[] = [
  ...new Set<TaxCode>([
    ...names(NEED_KINDS),
    ...TAX_ASSUMPTIONS,
    ...INCOME_REASONS,
    ...INCOME_ASSUMPTIONS,
    ...names(FMV_VALUE_REASONS),
    ...names(FMV_MISS_CODES),
    ...names(FMV_FETCH_ERRORS),
    ...names(SCHEDULE_REASONS),
    ...names(SCHEDULE_LAYOUTS),
  ]),
];

/** Every code that has a text, once. */
export const taxCodes = (): TaxCode[] => [...new Set<TaxCode>([...REASON_CODES, ...OTHER_CODES])];

/**
 * The page's words for a code the tax module gives (a line's or a year's reason, a need, an assumption, an income reason, a
 * 31 Jan 2018 miss or fetch error, a Schedule 112A reason or layout code). One place, so every panel says the same thing.
 * A code with no text yet is shown as it is.
 */
export function reasonText(code: string): string {
  return taxCodes().some((c) => c === code) ? t(keyOf(code as TaxCode)) : code;
}
