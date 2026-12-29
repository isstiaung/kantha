import { describe, expect, it } from "vitest";
import { codesNotOf } from "./kinds";

describe("a holding whose kind is changed", () => {
  it("keeps no code of another kind: a fund that becomes a share is not priced at the fund's NAV", () => {
    expect(codesNotOf("equity")).toContain("amfi");
    expect(codesNotOf("mf")).not.toContain("amfi");
  });
});
