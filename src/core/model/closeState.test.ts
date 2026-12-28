import { describe, expect, it } from "vitest";
import { closeState, withClosingDate, withStatus } from "./closeState";

const TODAY = "2026-06-30";

describe("closeState", () => {
  it("reads the status and the closing date together", () => {
    expect(closeState("active", null, TODAY)).toEqual({ k: "open" });
    expect(closeState(undefined, undefined, TODAY)).toEqual({ k: "open" });
    expect(closeState("dormant", null, TODAY)).toEqual({ k: "dormant" });
    expect(closeState("active", "2026-07-01", TODAY)).toEqual({ k: "closing", on: "2026-07-01" });
    expect(closeState("active", TODAY, TODAY)).toEqual({ k: "closed", on: TODAY });
    expect(closeState("dormant", "2026-01-01", TODAY)).toEqual({ k: "closed", on: "2026-01-01" });
    expect(closeState("closed", "2026-01-01", TODAY)).toEqual({ k: "closed", on: "2026-01-01" });
    expect(closeState("closed", null, TODAY)).toEqual({ k: "closed_undated" });
  });
  it("in the form: Active clears the date, a date that has come sets Closed, one half typed sets nothing", () => {
    expect(withStatus({ status: "closed", closedAt: "2026-01-01" }, "active")).toEqual({ status: "active", closedAt: null });
    expect(withStatus({ status: "active", closedAt: "2026-07-01" }, "closed")).toEqual({ status: "closed", closedAt: "2026-07-01" });
    expect(withClosingDate({ status: "active", closedAt: null }, "2026-01-01", TODAY).status).toBe("closed");
    expect(withClosingDate({ status: "active", closedAt: null }, "0202-01-01", TODAY).status).toBe("active");
    expect(withClosingDate({ status: "active", closedAt: null }, "2026-07-01", TODAY).status).toBe("active");
  });
});
