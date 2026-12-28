// The guides are worded for anyone: no amounts, no one's dates, no institution but the guide's own. Your own notes can be kept in
// catalogue.private.ts, whose text stands in field by field (privateText.ts). This test never imports that file, so it passes
// whether or not it is there.
import { describe, expect, it } from "vitest";
import { DOCUMENT_GUIDES, generalGuides, guideById } from "./catalogue";
import { loadPrivateGuideText, withPrivateText } from "./privateText";

describe("the guides' general wording is for anyone", () => {
  // Every year the general wording may print: public facts and an example date, whole phrases, nothing else.
  const PUBLIC = ["sold from Jul 2021", "before the Dec 2022 merger", "A date like 03/04/2021"];
  // An amount, a year or financial year, a card, account or folio number, and what an account's own history reads like.
  const OWN = [/₹\s*\d/, /\bRs\.?\s*\d/i, /\d,\d{2},\d{3}|\d{2,3},\d{3}/, /(?:19|20)\d\d/, /\bFY\s?\d/, /\b\d{2}-\d{2}\b/, /\d{5,}|[•Xx*]{2,}\d{2,}/, /\b(?:dormant|since closed|no longer used)\b/i];
  const worded = (g: (typeof DOCUMENT_GUIDES)[number]) => PUBLIC.reduce((s, p) => s.replaceAll(p, ""), [g.title, g.steps, g.range, ...(g.notes ?? [])].join(" | "));

  it("no amounts, no years or dates but public ones, and no account's history", () => {
    const leaks = generalGuides().flatMap((g) => OWN.filter((re) => re.test(worded(g))).map((re) => `${g.id}: ${re.source}`));
    expect(leaks).toEqual([]);
    // the rule sees each of these
    for (const said of ["the ₹1,23,456 that left", "FY2015-16 first", "since 2015-16", "from 1 Jan 2015", "for March 2015", "the account is dormant"]) expect(OWN.some((re) => re.test(said)), said).toBe(true);
  });

  it("a file name's example is a recent period, and no id carries a month", () => {
    for (const g of generalGuides()) {
      expect((g.saveAs ?? "").match(/(?:19|20)\d\d/g)?.filter((y) => Number(y) < 2025) ?? [], g.id).toEqual([]);
      expect(g.id).not.toMatch(/\d{4}/);
    }
  });

  it("a guide names no institution but its own", () => {
    // every institution a guide is for, by the catalogue's own list ("CDSL / NSDL" is two, a bracket says more about one)
    const namesOf = (g: (typeof DOCUMENT_GUIDES)[number]) => (g.institution ?? "").replace(/\([^)]*\)/g, "").split(/\s*[/,]\s*/).map((s) => s.trim().replace(/ Bank$/, "")).filter(Boolean);
    const guides = generalGuides();
    // the depositories and registrars keep everyone's records, whatever the institution; "You" is no institution
    const shared = new Set([...guides.filter((g) => g.id === "depository-cas" || g.id === "cams-cas").flatMap(namesOf), "You"]);
    const names = [...new Set(guides.filter((g) => g.account).flatMap(namesOf))].filter((n) => !shared.has(n));
    expect(names.length).toBeGreaterThan(20);
    const leaks = guides.flatMap((g) => names.filter((n) => !namesOf(g).includes(n) && new RegExp(`\\b${n}\\b`).test(worded(g))).map((n) => `${g.id}: ${n}`));
    expect(leaks).toEqual([]);
  });

  it("every guide still says something under each heading without the private text", () => {
    const general = withPrivateText(generalGuides(), {});
    expect(general).toEqual([...generalGuides()]);
    for (const g of general) {
      expect(g.steps.length, g.id).toBeGreaterThan(0);
      expect(g.range.length, g.id).toBeGreaterThan(0);
    }
  });
});

describe("your own text over the general one", () => {
  it("replaces the fields it gives, for the guide it names, and nothing else", () => {
    const over = withPrivateText(generalGuides(), {
      "zerodha-funds-statement": { range: "My range", notes: ["My note"] },
      "no-such-guide": { title: "ignored" },
    });
    const g = over.find((x) => x.id === "zerodha-funds-statement")!;
    const before = generalGuides().find((x) => x.id === "zerodha-funds-statement")!;
    expect([g.range, g.notes, g.title, g.steps, g.account]).toEqual(["My range", ["My note"], before.title, before.steps, before.account]);
    expect(over.length).toBe(generalGuides().length);
    expect(over.filter((x) => x !== generalGuides().find((y) => y.id === x.id)).map((x) => x.id)).toEqual(["zerodha-funds-statement"]);
  });

  it("the guides the app shows are the general ones with whatever private text is present", () => {
    // an add-on in this clone has guides of its own among them
    const general = new Set(generalGuides().map((g) => g.id));
    const shown = DOCUMENT_GUIDES.filter((g) => general.has(g.id));
    expect(shown).toEqual(withPrivateText(generalGuides(), loadPrivateGuideText()));
    // ids, accounts and cadences never come from the private text: the plan, folder import and To settle read the same either way
    expect(shown.map((g) => [g.id, g.account, g.accountType, g.cadence])).toEqual(generalGuides().map((g) => [g.id, g.account, g.accountType, g.cadence]));
    expect(guideById("axis-forex-statement").id).toBe("axis-forex-statement");
  });
});
