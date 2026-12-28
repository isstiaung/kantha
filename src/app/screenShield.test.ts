import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screenShield, setScreenShielded, startScreenShield, subscribeScreenShielded } from "./screenShield";

describe("out of screen sharing", () => {
  let kept: Map<string, string>;
  beforeEach(() => {
    kept = new Map();
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is off until switched on; switching tells the window, keeps the choice and tells whoever listens", async () => {
    const protect = vi.fn(async () => undefined);
    const heard = vi.fn();
    const stop = subscribeScreenShielded(heard);
    expect(screenShield()).toEqual({ on: false, refused: null });
    await setScreenShielded(true, protect);
    expect([screenShield().on, protect.mock.calls, heard.mock.calls.length]).toEqual([true, [[true]], 1]);
    await setScreenShielded(false, protect);
    expect([screenShield().on, protect.mock.calls, kept.size]).toEqual([false, [[true], [false]], 0]);
    stop();
  });

  it("does not keep a choice the system refused, says why, and stays as the window is", async () => {
    const refuse = async () => Promise.reject(new Error("not allowed"));
    await setScreenShielded(true, refuse);
    expect([screenShield(), kept.size]).toEqual([{ on: false, refused: "not allowed" }, 0]);
    await setScreenShielded(true, async () => undefined);
    expect(screenShield()).toEqual({ on: true, refused: null });
    await setScreenShielded(false, refuse);
    expect([screenShield(), kept.get("screenShield")]).toEqual([{ on: true, refused: "not allowed" }, "1"]);
    await setScreenShielded(false, async () => undefined);
  });

  it("puts a kept choice back on the window as it loads, and only a kept one", async () => {
    const protect = vi.fn(async () => undefined);
    await startScreenShield(protect);
    expect(protect).not.toHaveBeenCalled();
    kept.set("screenShield", "1");
    await startScreenShield(protect);
    expect(protect.mock.calls).toEqual([[true]]);
    expect(screenShield()).toEqual({ on: true, refused: null });
  });

  it("is shown as off when the system refuses a kept choice as the window loads; the choice stays for the next start", async () => {
    kept.set("screenShield", "1");
    await startScreenShield(async () => Promise.reject(new Error("not allowed")));
    expect([screenShield(), kept.get("screenShield")]).toEqual([{ on: false, refused: "not allowed" }, "1"]);
  });
});
