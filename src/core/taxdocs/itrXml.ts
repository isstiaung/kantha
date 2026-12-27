// The XML of a filed return, as the e-filing portal gave it up to assessment year 2020-21, read into the same shape as the
// JSON of later years: an element with elements inside is an object keyed by their names, a name that repeats is an array, an
// element with only text is that text (empty when it has none). Namespace prefixes are dropped ("ITRForm:PartB-TI" and
// "PartB-TI" are one name: some years write the form's elements with a prefix and some in a default namespace), attributes
// are not kept (a return's XML has none but the root's namespace declarations), and the root's own namespace is given so a
// reader can tell the department's document from any other XML. No dependency: a return's XML is plain elements and text.

export type XmlValue = string | XmlValue[] | { [name: string]: XmlValue };

export interface XmlRoot {
  /** The root element's name without its prefix. */
  name: string;
  /** The namespace the root element is in, by its prefix or the default one; null when it declares none. */
  namespace: string | null;
  value: XmlValue;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

const ATTRS = String.raw`(?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*`;
const PROLOG = String.raw`(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>\[]*(?:\[[\s\S]*?\])?[^>]*>|\s+)*`;
const ROOT_RE = new RegExp(String.raw`^\uFEFF?${PROLOG}<([A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)(${ATTRS})\s*\/?>`);
const TOKEN_RE = new RegExp(String.raw`<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[^>\[]*(?:\[[\s\S]*?\])?[^>]*>|<(\/?)([A-Za-z_][\w:.-]*)${ATTRS}\s*(\/?)>|([^<]+)`, "g");

/**
 * The root element's name and namespace, from the head of the text alone: cheap enough to ask of any file. Null when the
 * text does not open with an XML element.
 */
export function xmlRootOf(head: string): { name: string; namespace: string | null } | null {
  const m = ROOT_RE.exec(head);
  if (!m) return null;
  const prefix = (m[1] ?? "").slice(0, -1);
  const wanted = prefix ? `xmlns:${prefix}` : "xmlns";
  let namespace: string | null = null;
  for (const a of (m[3] ?? "").matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) if (a[1] === wanted) namespace = decode(a[2] ?? a[3] ?? "");
  return { name: m[2]!, namespace };
}

interface Open {
  name: string;
  children: [string, XmlValue][];
  text: string;
}

function valueOf(el: Open): XmlValue {
  if (el.children.length === 0) return decode(el.text).trim();
  const out: { [name: string]: XmlValue } = {};
  for (const [name, value] of el.children) {
    const had = out[name];
    if (had === undefined) out[name] = value;
    else if (Array.isArray(had)) had.push(value);
    else out[name] = [had, value];
  }
  return out;
}

/** The whole document. Null when it is not well formed: a tag left open, closed out of turn, or text where a tag must stand. */
export function parseXml(text: string): XmlRoot | null {
  const root = xmlRootOf(text.slice(0, 8192));
  if (!root) return null;
  const top: Open = { name: "", children: [], text: "" };
  const stack: Open[] = [top];
  TOKEN_RE.lastIndex = 0;
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let m = TOKEN_RE.exec(text); m; m = TOKEN_RE.exec(text)) {
    if (m.index !== at) return null; // a "<" that opens nothing the pattern knows
    at = TOKEN_RE.lastIndex;
    const open = stack[stack.length - 1]!;
    if (m[1] !== undefined) open.text += m[1];
    else if (m[3] !== undefined) {
      const name = m[3].slice(m[3].indexOf(":") + 1);
      if (m[2]) {
        if (stack.length < 2 || open.name !== name) return null;
        stack.pop();
        stack[stack.length - 1]!.children.push([name, valueOf(open)]);
      } else if (m[4]) open.children.push([name, ""]);
      else stack.push({ name, children: [], text: "" });
    } else if (m[5] !== undefined) open.text += m[5];
  }
  if (at !== text.length || stack.length !== 1 || top.children.length !== 1) return null;
  return { name: root.name, namespace: root.namespace, value: top.children[0]![1] };
}
