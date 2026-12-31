import { describe, expect, it } from "vitest";
import { isIsoDate } from "@/core/model/dates";
import { BRANDS } from "@/core/spending";
import { CARD_RULES, EARN_CLASSES, cardRuleOf, earnClassOf, earnRuleOn, ruleName, type Rate } from "./index";

const rates = (r: (typeof CARD_RULES)[number]): Rate[] => r.rules.flatMap((e) => [e.base, ...Object.values(e.classes ?? {}).filter((x): x is Rate => x !== null)]);

describe("the card rules the app ships", () => {
  it("each names its issuer, its programme, the card as statements print it, and the issuer's own document with the day it was read", () => {
    expect(CARD_RULES.length).toBeGreaterThan(0);
    for (const r of CARD_RULES) {
      expect(r.issuer.trim()).not.toBe("");
      expect(r.programme.trim()).not.toBe("");
      expect(r.names.length).toBeGreaterThan(0);
      for (const n of r.names) expect(ruleName(n)).not.toBe("");
      expect(r.source.title.trim()).not.toBe("");
      expect(r.source.url).toMatch(/^https:\/\//);
      expect(isIsoDate(r.source.checked)).toBe(true);
      expect(r.rules.length).toBeGreaterThan(0);
    }
  });
  it("no two are of the same card: a name leads to one rule", () => {
    const seen = new Map<string, number>();
    for (const r of CARD_RULES) for (const n of new Set(r.names.map(ruleName))) seen.set(`${ruleName(r.issuer)}|${n}`, (seen.get(`${ruleName(r.issuer)}|${n}`) ?? 0) + 1);
    expect([...seen].filter(([, n]) => n > 1)).toEqual([]);
  });
  it("a card's rules follow one another in days, none overlapping, so a purchase has at most one", () => {
    for (const r of CARD_RULES) {
      r.rules.forEach((e, i) => {
        if (e.from !== undefined) expect(isIsoDate(e.from)).toBe(true);
        if (e.to !== undefined) expect(isIsoDate(e.to)).toBe(true);
        if (e.from !== undefined && e.to !== undefined) expect(e.from <= e.to).toBe(true);
        const next = r.rules[i + 1];
        if (!next) return;
        // only the first may be open at its start, only the last at its end
        expect(e.to, `${r.names[0]}: a rule before another says its last day`).toBeDefined();
        expect(next.from, `${r.names[0]}: a rule after another says its first day`).toBeDefined();
        expect(e.to! < next.from!).toBe(true);
      });
    }
  });
  it("every rate is whole points for a whole number of rupees, a limit is more than nothing, and only known classes are named", () => {
    for (const r of CARD_RULES) {
      for (const rate of rates(r)) {
        expect(Number.isInteger(rate.points) && rate.points > 0).toBe(true);
        expect(Number.isInteger(rate.per) && rate.per > 0).toBe(true);
        if (rate.capAMonth !== undefined) expect(Number.isInteger(rate.capAMonth) && rate.capAMonth > 0).toBe(true);
      }
      for (const e of r.rules) {
        for (const k of Object.keys(e.classes ?? {})) expect(EARN_CLASSES as readonly string[]).toContain(k);
        if (e.overseasTimes !== undefined) expect(e.overseasTimes).toBeGreaterThan(1);
      }
    }
  });
});

describe("which rule is a card's", () => {
  const rules = [
    { issuer: "Card Co", names: ["Sample Gold Card", "Gold Card"], programme: "Sample Points", source: { title: "Terms", url: "https://example.invalid/terms", checked: "2025-01-01" }, rules: [{ to: "2024-12-31", base: { points: 1, per: 100 } }, { from: "2025-01-01", base: { points: 2, per: 100 } }] },
    { issuer: "Other Card", names: ["Sample Gold Card"], programme: "Other Points", source: { title: "Terms", url: "https://example.invalid/other", checked: "2025-01-01" }, rules: [{ from: "2025-03-01", base: { points: 1, per: 50 } }] },
  ] as const;
  it("is the one of its issuer with the whole name its statement prints, whatever its marks, capitals and spacing", () => {
    expect(cardRuleOf("Card Co", "Sample Gold Card", rules)?.programme).toBe("Sample Points");
    expect(cardRuleOf("card co", "SAMPLE  GOLD® Card", rules)?.programme).toBe("Sample Points");
    expect(cardRuleOf("Card Co", "Sample Gold℠ Card", rules)?.programme).toBe("Sample Points");
    expect(cardRuleOf("Other Card", "Sample Gold Card", rules)?.programme).toBe("Other Points");
  });
  it("a name that only holds a rule's name, a card of another issuer and a statement that prints no name have none", () => {
    expect(cardRuleOf("Card Co", "Sample Gold Card Plus", rules)).toBeNull();
    expect(cardRuleOf("Card Co", "Gold", rules)).toBeNull();
    expect(cardRuleOf("Third Card", "Sample Gold Card", rules)).toBeNull();
    expect(cardRuleOf("Card Co", null, rules)).toBeNull();
  });
  it("a purchase is under the rule whose days hold its day, and under none outside them all", () => {
    expect(earnRuleOn(rules[0], "2024-12-31")?.base.points).toBe(1);
    expect(earnRuleOn(rules[0], "2025-01-01")?.base.points).toBe(2);
    expect(earnRuleOn(rules[0], "1999-01-01")?.base.points).toBe(1);
    expect(earnRuleOn(rules[1], "2025-02-28")).toBeNull();
  });
});

describe("the class of a purchase", () => {
  it("insurance is what Spending files under Insurance, whoever was paid", () => {
    expect(earnClassOf("insurance", "SAMPLE GENERAL COVER")).toBe("insurance");
  });
  it("fuel is a payee that sells fuel among Spending's fuel, cabs and commute; a cab or a toll is of no class", () => {
    expect(earnClassOf("transport", "Sample Filling Station")).toBe("fuel");
    expect(earnClassOf("transport", "sample petroleum outlet")).toBe("fuel");
    expect(earnClassOf("transport", "SAMPLE CABS")).toBeNull();
    expect(earnClassOf("transport", "TOLL PLAZA")).toBeNull();
    // the same words under another category say nothing: the owner filed the payee elsewhere
    expect(earnClassOf("shopping", "Sample Filling Station")).toBeNull();
  });
  it("of Spending's bills and recharges, electricity, water and gas are utilities and the rest is telecom", () => {
    expect(earnClassOf("bills", "Electricity")).toBe("utilities");
    expect(earnClassOf("bills", "SAMPLE WATER BOARD")).toBe("utilities");
    expect(earnClassOf("bills", "Piped and bottled gas")).toBe("utilities");
    expect(earnClassOf("bills", "SAMPLE MOBILE RECHARGE")).toBe("telecom");
    expect(earnClassOf("bills", "SAMPLE BROADBAND")).toBe("telecom");
  });
  it("every company Spending knows under those categories falls in a class the same way each time: fuel companies are fuel, cab and toll companies none", () => {
    const of = (name: string) => earnClassOf(BRANDS.find((b) => b.name === name)!.category, name);
    for (const fuel of ["Indian Oil", "Bharat Petroleum", "Hindustan Petroleum", "Shell"]) expect(of(fuel), fuel).toBe("fuel");
    for (const none of ["Uber", "Ola", "Metro rail", "FASTag"]) expect(of(none), none).toBeNull();
    for (const utility of ["Electricity", "Piped and bottled gas"]) expect(of(utility), utility).toBe("utilities");
    for (const telecom of ["Airtel", "Jio", "Vi", "BSNL", "ACT Fibernet", "Tata Play"]) expect(of(telecom), telecom).toBe("telecom");
    for (const b of BRANDS) if (b.category === "insurance") expect(earnClassOf(b.category, b.name)).toBe("insurance");
  });
});
