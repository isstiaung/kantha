// Every word the app shows, in one place. The catalog for a language is the JSON files in its folder, one a part of the
// app; a text is asked for by its key ("cashflow.payers.title") and filled with what it names ({payer}, {count}). English is
// the catalog every key is in; another language holds what it has translated and the rest falls back to English.
//
// A text whose wording depends on how many is an object of the forms the language has ({ "one": …, "other": … }), chosen by
// the value given as `count` with the language's own plural rules. Nothing here knows the DOM or Tauri, so `src/core` can ask
// for a text as well.

import accounts from "./en/accounts.json";
import allocation from "./en/allocation.json";
import app from "./en/app.json";
import cards from "./en/cards.json";
import cashflow from "./en/cashflow.json";
import core from "./en/core.json";
import dashboard from "./en/dashboard.json";
import demoTexts from "./en/demo.json";
import fixedincome from "./en/fixedincome.json";
import goals from "./en/goals.json";
import imports from "./en/imports.json";
import instruments from "./en/instruments.json";
import market from "./en/market.json";
import reconcile from "./en/reconcile.json";
import returns from "./en/returns.json";
import settings from "./en/settings.json";
import sources from "./en/sources.json";
import spending from "./en/spending.json";
import tax from "./en/tax.json";
import terms from "./en/terms.json";
import transactions from "./en/transactions.json";
import transfers from "./en/transfers.json";

/** What only the online demo says: left out of the desktop app. */
const demo = import.meta.env.MODE === "production" ? ({} as typeof demoTexts) : demoTexts;

export const en = { terms, app, accounts, allocation, cards, cashflow, core, dashboard, demo, fixedincome, goals, imports, instruments, market, reconcile, returns, settings, sources, spending, tax, transactions, transfers };

/** A text, or its forms by number. */
type Forms = { readonly other: string; readonly zero?: string; readonly one?: string; readonly two?: string; readonly few?: string; readonly many?: string };
type Leaf = string | Forms;
type FormName = keyof Forms;
/** Forms are an object of nothing but form names, `other` among them; a group that merely has a text called "other" is a group. */
type IsForms<T> = T extends { other: string } ? ([Exclude<keyof T, FormName>] extends [never] ? true : false) : false;
/** The keys of a catalog: an add-on names its own words by it (AddOnWords). */
export type Keys<T, P extends string = ""> = T extends string ? P : IsForms<T> extends true ? P : { [K in keyof T & string]: Keys<T[K], P extends "" ? K : `${P}.${K}`> }[keyof T & string];

/** Keys an add-on brings (src/addons): it declares them on this. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface AddOnWords {}

/** Every key of the English catalog, and of an add-on's words. */
export type StringKey = Keys<typeof en> | (keyof AddOnWords & string);
/** A value shown exactly as written: a date the reader is to type, a file's name that happens to be a date. */
export class AsWritten {
  constructor(readonly text: string) {}
  toString(): string {
    return this.text;
  }
}
export const asWritten = (text: string): AsWritten => new AsWritten(text);
export type StringValues = Readonly<Record<string, string | number | AsWritten>>;
/** A catalog of another language: the same shape, any part of it. */
export type Catalog = { readonly [k: string]: Leaf | Catalog };

export const DEFAULT_LOCALE = "en";
const catalogs = new Map<string, Catalog>([[DEFAULT_LOCALE, en as unknown as Catalog]]);
/** Add-ons' words, read before the English catalog: a text of theirs, or another wording of one of ours. */
const added: Catalog[] = [];
let locale = DEFAULT_LOCALE;
let plural = new Intl.PluralRules(DEFAULT_LOCALE);

/** Adds a language (BCP 47 code) or replaces its catalog. */
export function addCatalog(code: string, catalog: Catalog): void {
  catalogs.set(code, catalog);
}

/** Lays an add-on's words over the English catalog; what comes back takes them off again. */
export function addWords(words: Catalog): () => void {
  added.unshift(words);
  return () => void added.splice(added.indexOf(words), 1);
}

export const locales = (): string[] => [...catalogs.keys()];
export const currentLocale = (): string => locale;

/** The language texts are given in from now on; one with no catalog is English. */
export function setLocale(code: string): void {
  locale = catalogs.has(code) ? code : DEFAULT_LOCALE;
  plural = new Intl.PluralRules(locale);
}

const FORM_NAMES: ReadonlySet<string> = new Set(["zero", "one", "two", "few", "many", "other"]);
/** Whether a part of a catalog is one text's forms by number: nothing but form names, `other` among them, each a text. */
export const isForms = (x: unknown): x is Forms =>
  typeof x === "object" && x !== null && typeof (x as { other?: unknown }).other === "string" && Object.entries(x).every(([name, text]) => FORM_NAMES.has(name) && typeof text === "string");

function find(catalog: Catalog | undefined, key: string): Leaf | undefined {
  let at: Leaf | Catalog | undefined = catalog;
  for (const part of key.split(".")) {
    if (at === undefined || typeof at === "string" || isForms(at)) return undefined;
    at = at[part];
  }
  return typeof at === "string" || isForms(at) ? at : undefined;
}

/** A key's text in the current language, else as an add-on words it, else in English. */
function textOf(key: string): Leaf | undefined {
  const own = locale === DEFAULT_LOCALE ? undefined : find(catalogs.get(locale), key);
  if (own !== undefined) return own;
  for (const words of added) {
    const text = find(words, key);
    if (text !== undefined) return text;
  }
  return find(catalogs.get(DEFAULT_LOCALE), key);
}

/** The names a text is filled with: `{name}`. */
export const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);

/** The text for `key` in the current language, filled with `values`; `values.count` picks among a text's forms by number. */
export function t(key: StringKey, values: StringValues = {}): string {
  const found = textOf(key);
  if (found === undefined) return key;
  let text: string;
  if (typeof found === "string") text = found;
  else {
    const n = Number(values.count);
    text = (n === 0 ? found.zero : undefined) ?? found[plural.select(n)] ?? found.other;
  }
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = values[name];
    if (value === undefined) return whole;
    // a day is kept as 2026-12-24 everywhere in the app and never shown so: a text given one shows it as its language writes a day
    return typeof value === "string" && ISO_DAY.test(value) ? showDay(value) : String(value);
  });
}

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_KEYS = ["m01", "m02", "m03", "m04", "m05", "m06", "m07", "m08", "m09", "m10", "m11", "m12"] as const;

/** The short name of month 1 to 12 ("Dec"). */
export function monthName(month: number): string {
  const key = MONTH_KEYS[month - 1];
  return key ? t(`terms.months.${key}`) : String(month);
}

/** A day kept as "2026-12-24", as the language writes it ("24 Dec 2026"); anything else comes back as it is. */
export function showDay(iso: string): string {
  const m = ISO_DAY.exec(iso);
  if (!m) return iso;
  return t("terms.format.date", { day: Number(m[3]), month: monthName(Number(m[2])), year: asWritten(m[1]!) });
}
