import { describe, expect, it } from "vitest";
import { INCOME_ASSUMPTIONS, INCOME_REASONS, REASON_CODES, TAX_ASSUMPTIONS, schedule112ALayout } from "@/core/tax";
import { en, placeholders } from "@/strings";
import { taxCodes, reasonText } from "./reasons";

describe("reasonText", () => {
  it("has plain words for every code the tax module can give", () => {
    const listed = [...REASON_CODES, ...TAX_ASSUMPTIONS, ...INCOME_REASONS, ...INCOME_ASSUMPTIONS];
    // every exported list is covered, and so is every layout code the module gives for a year
    const layouts = [2010, 2018, 2024, 2025, 2030].map((fy) => schedule112ALayout(fy).code);
    expect([...listed, ...layouts].filter((code) => !taxCodes().includes(code))).toEqual([]);
    const unworded = taxCodes().filter((code) => {
      const text = reasonText(code);
      // a sentence, not the code and not the key; nothing left to fill in
      return text === code || text.startsWith("tax.reasons.") || !/\s/.test(text) || !text.endsWith(".") || placeholders(text).length > 0;
    });
    expect(unworded).toEqual([]);
  });

  it("has no text for a code that no longer exists", () => {
    const known = new Set<string>(taxCodes());
    expect(Object.keys(en.tax.reasons).filter((code) => !known.has(code))).toEqual([]);
  });

  it("gives back a code it does not know", () => {
    expect(reasonText("not_a_code_the_module_gives")).toBe("not_a_code_the_module_gives");
    expect(reasonText("")).toBe("");
  });
});
