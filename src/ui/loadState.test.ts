import { describe, expect, it } from "vitest";
import { loadState } from "./loadState";

const loading = { isPending: true, error: null };
const ready = { isPending: false, error: null };
const error = new Error("no such table");

describe("what a page can show", () => {
  it("waits for every query", () => {
    expect(loadState([ready, loading])).toEqual({ step: "loading" });
    expect(loadState([ready, ready])).toEqual({ step: "ready" });
  });
  it("says a failure before anything else: while others load, and when an earlier answer is still at hand", () => {
    expect(loadState([loading, { isPending: true, error }])).toEqual({ step: "failed", error });
    expect(loadState([ready, { isPending: false, error }])).toEqual({ step: "failed", error });
  });
});
