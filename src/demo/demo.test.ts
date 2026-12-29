import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetched = vi.fn();
beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("window", { fetch: fetched });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fetched.mockReset();
});

describe("the online demo", () => {
  it("asks the network for nothing and says why, where the app would look up a price", async () => {
    vi.stubEnv("MODE", "demo");
    const { httpGet } = await import("@/platform/http");
    await expect(httpGet("https://example.com/")).rejects.toThrow(/does not look up real ones/);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("keeps nothing in the browser, not even whether figures are hidden", async () => {
    vi.stubEnv("MODE", "demo");
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { setItem, getItem: () => "1", removeItem: vi.fn() });
    const classes = new Set<string>();
    vi.stubGlobal("document", { documentElement: { classList: { contains: (c: string) => classes.has(c), toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)) } } });
    const { figuresHidden, toggleFiguresHidden } = await import("@/app/hideFigures");
    expect([figuresHidden(), toggleFiguresHidden(), figuresHidden(), toggleFiguresHidden(), figuresHidden()]).toEqual([false, true, true, false, false]);
    expect(setItem).not.toHaveBeenCalled();
  });

  it("a file is given the name it is downloaded under", async () => {
    vi.stubEnv("MODE", "demo");
    const { pickSavePath } = await import("@/platform/dialog");
    expect(await pickSavePath({ defaultName: "holdings-20261229.xlsx" })).toBe("holdings-20261229.xlsx");
  });

  it("is not what any other build is", async () => {
    const { DEMO } = await import("./demo");
    expect(DEMO).toBe(false);
  });
});
