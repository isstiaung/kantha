import { describe, expect, it } from "vitest";
import { focusOf, focusOn, focusRowClass } from "./focusRow";

describe("the row a page is opened on", () => {
  it("is read back from what the link passed", () => {
    expect(focusOf(focusOn("acc-1"))).toBe("acc-1");
  });

  it("is none for another page's state, or no state", () => {
    expect(focusOf(null)).toBeNull();
    expect(focusOf(undefined)).toBeNull();
    expect(focusOf("acc-1")).toBeNull();
    expect(focusOf({ ids: ["t1"], label: "Groceries" })).toBeNull();
    expect(focusOf({ focus: "" })).toBeNull();
    expect(focusOf({ focus: 7 })).toBeNull();
  });

  it("is marked only while pointed out, and fades only once it has been", () => {
    expect(focusRowClass("hover:bg-neutral-50", false, false)).toBe("scroll-mt-28 hover:bg-neutral-50");
    expect(focusRowClass("", true, true)).toContain("bg-amber-50");
    expect(focusRowClass("", false, true)).not.toContain("bg-amber-50");
    expect(focusRowClass("", false, true)).toContain("transition-colors");
  });
});
