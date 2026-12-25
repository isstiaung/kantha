// Masking for a dump of a data file (a filed return's JSON or XML): the structure and the figures stay, so a reader can be
// built from it, and what says who the person is goes. Used by src/dev/casDump.test.ts; no file is read here.

/**
 * A key that names a personal detail whatever its value looks like (a number too: a PIN code, a phone). Two lists, since a
 * return's keys are written in camel case: words that are safe to match anywhere, and short ones matched by their capitals,
 * so "StandardDeduction" is not a TAN and "IncomeFromAbroad" is not a road.
 */
const PERSONAL_ANYWHERE =
  /aadhaa?r|name|addr|locality|street|premises|district|residence|mobile|phone|e?mail|acc(?:oun)?t_?(?:no|num|id)|ifsc|swift|iban|folio|passport|identif|membership|father|dob|birth|licen[cs]e|regn|registration|receipt_?(?:no|num)|ack(?:nowledge?ment)?_?(?:no|num)|pincode|zip/i;
const PERSONAL_BY_CAPITALS = /PAN|Pan(?![a-z])|TAN|Tan(?![a-z])|Road|Flat(?![a-z])|City|Town|Area(?![a-z])|Pin(?![a-z])|PIN|STD|ISD|Place|TIN|UID|UDIN|BIC(?![a-z])|Ack(?![a-z])/;
const personalKey = (key: string): boolean => PERSONAL_ANYWHERE.test(key) || PERSONAL_BY_CAPITALS.test(key);

/** A day, as returns write one. */
const DAY = /^(?:\d{4}-\d{2}-\d{2}|\d{2}[/-]\d{2}[/-]\d{4})(?:[T ][\d:.+Z-]*)?$/;
/** A figure written as text. */
const FIGURE = /^-?\d{1,3}(?:,?\d{2,3})*(?:\.\d+)?$|^-?\d+(?:\.\d+)?$/;
/** A security's ISIN: not personal, and a reader of Schedule 112A needs it. */
const ISIN = /^IN[A-Z0-9]{10}$/;
/** A short code ("Y", "RES", "112A", "10(38)", "OS"): what a reader branches on. */
const CODE = /^[A-Za-z0-9_()./-]{1,6}$/;
const PAN = /[A-Za-z]{5}\d{4}[A-Za-z]/;
const TAN = /[A-Za-z]{4}\d{5}[A-Za-z]/;

/** Text with each letter as "a" or "A" and each digit as "9": its length and make-up, never what it says. */
export const shape = (s: string): string => s.replace(/[A-Z]/g, "A").replace(/[a-z]/g, "a").replace(/\d/g, "9").replace(/[^\x00-\x7f]/g, "a");

/** One text value under a key, masked: a day, a figure, an ISIN or a short code stays; the rest keeps only its shape. */
export function maskString(key: string, value: string): string {
  const s = value.trim();
  if (s === "") return value;
  if (personalKey(key)) return shape(s);
  if (PAN.test(s) || TAN.test(s) || /@/.test(s)) return shape(s);
  if (DAY.test(s)) return s;
  // a figure stays unless it is a long run of digits with nothing to say it is money (an id written as text)
  if (FIGURE.test(s)) return /^\d{9,}$/.test(s) ? shape(s) : s;
  if (ISIN.test(s)) return s;
  if (CODE.test(s) && !/\d{6,}/.test(s)) return s;
  return shape(s);
}

/** One number under a key, masked: an amount stays; a number under a personal key (a PIN code), or one of ten digits or more (a phone, an acknowledgement number), does not. */
export const maskNumber = (key: string, value: number): number | string => (personalKey(key) || (Number.isInteger(value) && Math.abs(value) >= 1e9) ? shape(String(value)) : value);

/** A parsed JSON value with every leaf masked by the key it sits under (an array's items take the array's key). */
export function maskJson(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => maskJson(v, key));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [PAN.test(k) || TAN.test(k) || /@|\d{9,}/.test(k) ? shape(k) : k, maskJson(v, k)]));
  if (typeof value === "string") return maskString(key, value);
  if (typeof value === "number") return maskNumber(key, value);
  return value;
}

/** An XML text with every element's own text, and every attribute but a namespace, masked by the element's or attribute's name. */
export function maskXml(text: string): string {
  let tag = "";
  return text.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<([^<>]*)>|([^<]+)/g, (whole, inside: string | undefined, body: string | undefined) => {
    if (body !== undefined) return body.trim() === "" ? body : maskString(tag, body);
    if (inside === undefined) return whole.startsWith("<!--") ? "<!-- -->" : "<![CDATA[]]>";
    if (inside.startsWith("?") || inside.startsWith("!")) return whole;
    if (inside.startsWith("/")) {
      tag = "";
      return whole;
    }
    const name = /^[^\s/]+/.exec(inside)?.[0] ?? "";
    tag = inside.endsWith("/") ? "" : name.replace(/^.*:/, "");
    const attrs = inside.slice(name.length).replace(/([\w:.-]+)(\s*=\s*)(["'])([\s\S]*?)\3/g, (_a, k: string, eq: string, q: string, v: string) => `${k}${eq}${q}${/^xmlns(?::|$)|^xsi:/.test(k) ? v : maskString(k.replace(/^.*:/, ""), v)}${q}`);
    return `<${name}${attrs}>`;
  });
}

/**
 * A file's name (without its extension) with a PAN, a TAN, an e-mail address and any run of ten digits or more taken out: a
 * return is named by its acknowledgement number, a tax statement by a PAN, a card statement by the card. A date stays.
 */
export const maskFileName = (stem: string): string =>
  stem
    .replace(/[^\s/@]+@[^\s/@]+\.[A-Za-z]{2,}/g, "#@#")
    .replace(/[A-Za-z]{5}\d{4}[A-Za-z]/g, "PAN#")
    .replace(/[A-Za-z]{4}\d{5}[A-Za-z]/g, "TAN#")
    .replace(/\d{10,}/g, "#");
