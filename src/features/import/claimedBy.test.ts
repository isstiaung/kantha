import { describe, expect, it } from "vitest";
import type { Detection } from "@/core/importers";
import { claimedBy } from "./claimedBy";

const seen = (id: string, confidence: number) => ({ parser: { id, label: id }, confidence }) as unknown as Detection;

describe("a file read by its columns", () => {
  it("belongs to the reader that recognises it, unless the user turned that reader down for their own layout", () => {
    const file = [seen("tax_pnl", 0.95), seen("tradebook", 0.3)];
    expect(claimedBy(file, [], 0.5)?.id).toBe("tax_pnl");
    expect(claimedBy(file, ["tax_pnl"], 0.5)).toBeNull();
    // another reader's file in the same pick is still left out
    expect(claimedBy([seen("deposits", 0.9)], ["tax_pnl"], 0.5)?.id).toBe("deposits");
  });
  it("is free to map when no reader is sure of it", () => {
    expect(claimedBy([seen("tax_pnl", 0.4)], [], 0.5)).toBeNull();
    expect(claimedBy(undefined, [], 0.5)).toBeNull();
  });
});
