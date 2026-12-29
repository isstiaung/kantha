import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import propertyWords from "@/addons/property/strings/en.json";
import { addCatalog, currentLocale, DEFAULT_LOCALE, en, isForms, placeholders, setLocale, t, type Catalog, type StringKey } from "./index";

const k = (s: string) => s as StringKey;
afterEach(() => setLocale(DEFAULT_LOCALE));

/** Every text of a catalog, by its key; a text with forms once a form. */
function leaves(c: Catalog, at = ""): [string, string][] {
  return Object.entries(c).flatMap(([name, v]): [string, string][] => {
    const key = at ? `${at}.${name}` : name;
    if (typeof v === "string") return [[key, v]];
    if (isForms(v)) return Object.entries(v as Record<string, string>).map(([form, text]) => [`${key}#${form}`, text]);
    return leaves(v as Catalog, key);
  });
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "strings" || name === "dev" ? [] : sources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("t", () => {
  it("fills a text with what it names, picks its form by number, and falls back to English", () => {
    addCatalog("xx", { test: { hello: "Bonjour {who}", rows: { one: "{count} ligne", other: "{count} lignes" } } });
    addCatalog(DEFAULT_LOCALE, { ...(en as unknown as Catalog), test: { hello: "Hello {who}", only: "Only here", rows: { zero: "No rows", one: "{count} row", other: "{count} rows" } } });
    expect(t(k("test.hello"), { who: "A" })).toBe("Hello A");
    expect([0, 1, 2].map((count) => t(k("test.rows"), { count }))).toEqual(["No rows", "1 row", "2 rows"]);
    setLocale("xx");
    expect(currentLocale()).toBe("xx");
    expect([t(k("test.hello"), { who: "A" }), t(k("test.rows"), { count: 1 }), t(k("test.only"))]).toEqual(["Bonjour A", "1 ligne", "Only here"]);
    // a name nobody gave stays as written, a key nobody wrote is shown as it is, and a language nobody added is English
    expect([t(k("test.hello")), t(k("test.nothing"))]).toEqual(["Bonjour {who}", "test.nothing"]);
    setLocale("zz");
    expect(currentLocale()).toBe(DEFAULT_LOCALE);
    addCatalog(DEFAULT_LOCALE, en as unknown as Catalog);
  });
});

describe("the English catalog", () => {
  // and the texts of the add-on that ships with the app
  const all = [...leaves(en as unknown as Catalog), ...leaves(propertyWords)];
  const byKey = new Map(all.map(([key, text]) => [key.split("#")[0]!, text]));

  it("has no empty text, and the forms of one text name the same things", () => {
    expect(all.filter(([, text]) => text.trim() === "").map(([key]) => key)).toEqual([]);
    const names = new Map<string, Set<string>>();
    const uneven: string[] = [];
    for (const [key, text] of all) {
      if (!key.includes("#")) continue;
      const base = key.split("#")[0]!;
      const mine = new Set(placeholders(text).filter((p) => p !== "count"));
      const first = names.get(base);
      if (!first) names.set(base, mine);
      else if ([...mine].sort().join() !== [...first].sort().join()) uneven.push(base);
    }
    expect(uneven).toEqual([]);
  });

  it("every text asked for in the source exists, and is given every name it is filled with", () => {
    const wrong: string[] = [];
    for (const file of sources(join(__dirname, ".."))) {
      const code = readFileSync(file, "utf8");
      for (const m of code.matchAll(/(?<![\w.])t\(\s*"([\w.]+)"\s*([,)])/g)) {
        const key = m[1]!;
        // an add-on in this clone has words of its own, laid over the catalog
        if (!byKey.has(key) && t(key as StringKey) === key) {
          wrong.push(`${file}: no text for ${key}`);
          continue;
        }
        // the values given: up to the bracket that closes the call
        let depth = 1;
        let end = m.index + m[0].length;
        if (m[2] === ")") depth = 0;
        for (; depth > 0 && end < code.length; end++) depth += code[end] === "(" ? 1 : code[end] === ")" ? -1 : 0;
        const given = code.slice(m.index + m[0].length, end);
        const forms = all.filter(([k2]) => k2.split("#")[0] === key).flatMap(([, x]) => placeholders(x));
        for (const name of new Set(forms)) if (!new RegExp(`(?<![\\w.])${name}\\b`).test(given) && !/\.\.\./.test(given)) wrong.push(`${file}: ${key} is not given {${name}}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});
