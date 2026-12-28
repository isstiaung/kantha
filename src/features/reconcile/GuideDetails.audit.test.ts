// AUDIT (UI): what GuideDetails prints under a To settle item and under a source on Sources comes straight from
// the document guides. Internal reference numbers mean nothing to the person reading the steps.
import { describe, expect, it } from "vitest";
import { DOCUMENT_GUIDES } from "@/core/settle/catalogue";

describe("AUDIT: document guides as shown on Sources and Reconcile", () => {
  it("no guide text carries a decision number", () => {
    const shown = DOCUMENT_GUIDES.flatMap((g) => [g.title, g.steps, g.format, g.range, g.account ?? "", ...(g.notes ?? []), g.cadence?.note ?? ""].map((text) => ({ id: g.id, text })));
    const leaked = shown.filter((s) => /\bD\d{2,3}\b/.test(s.text)).map((s) => `${s.id}: ${s.text.match(/\(?D\d{2,3}\)?/)![0]}`);
    expect(leaked).toEqual([]);
  });
});
