import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { figuresHidden, isHideFiguresShortcut, setFiguresHidden, startHideFigures, subscribeFiguresHidden, toggleFiguresHidden } from "./hideFigures";

describe("hide figures", () => {
  let kept: Map<string, string>;
  let classes: Set<string>;
  let keydown: ((e: unknown) => void) | null;

  beforeEach(() => {
    kept = new Map();
    classes = new Set();
    keydown = null;
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
    vi.stubGlobal("document", { documentElement: { classList: { toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)) } } });
    vi.stubGlobal("window", { addEventListener: (_: string, f: (e: unknown) => void) => (keydown = f), removeEventListener: () => (keydown = null) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is off until switched on, keeps the choice with the window, and marks the page", () => {
    expect(figuresHidden()).toBe(false);
    setFiguresHidden(true);
    expect([figuresHidden(), classes.has("hide-figures"), kept.get("hideFigures")]).toEqual([true, true, "1"]);
    expect(toggleFiguresHidden()).toBe(false);
    expect([figuresHidden(), classes.has("hide-figures"), kept.has("hideFigures")]).toEqual([false, false, false]);
  });

  it("puts a kept choice back on the page as the window loads, and tells whoever listens of a change", () => {
    kept.set("hideFigures", "1");
    const stop = startHideFigures();
    expect(classes.has("hide-figures")).toBe(true);
    const heard = vi.fn();
    const unsubscribe = subscribeFiguresHidden(heard);
    setFiguresHidden(false);
    expect(heard).toHaveBeenCalledTimes(1);
    unsubscribe();
    setFiguresHidden(true);
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
  });

  it("switches on Cmd or Ctrl with Shift and H, and on nothing else", () => {
    const key = (over: Partial<{ key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }>) => ({ key: "h", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...over });
    expect(isHideFiguresShortcut(key({ metaKey: true, shiftKey: true, key: "H" }))).toBe(true);
    expect(isHideFiguresShortcut(key({ ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(isHideFiguresShortcut(key({ metaKey: true }))).toBe(false); // Cmd+H hides the app on a Mac: not ours
    expect(isHideFiguresShortcut(key({ metaKey: true, shiftKey: true, altKey: true }))).toBe(false);
    expect(isHideFiguresShortcut(key({ metaKey: true, shiftKey: true, key: "l" }))).toBe(false);
    startHideFigures();
    const prevented = vi.fn();
    keydown!({ ...key({ metaKey: true, shiftKey: true }), preventDefault: prevented });
    expect([figuresHidden(), prevented.mock.calls.length]).toEqual([true, 1]);
    keydown!({ ...key({ metaKey: true }), preventDefault: prevented });
    expect([figuresHidden(), prevented.mock.calls.length]).toEqual([true, 1]);
  });

  it("works where there is no window to keep a choice in", () => {
    vi.unstubAllGlobals();
    expect(figuresHidden()).toBe(false);
    expect(() => setFiguresHidden(true)).not.toThrow();
    expect(() => startHideFigures()()).not.toThrow();
  });

  it("the font it relies on has the ten digits and nothing else, and the page uses it only while the switch is on", () => {
    const font = readFileSync("src/assets/hidden-digits.ttf");
    // a TrueType file (version 1.0) of about a kilobyte
    expect([font.readUInt32BE(0), font.length < 4096]).toEqual([0x00010000, true]);
    const css = readFileSync("src/index.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/@font-face\s*\{[^}]*"Hidden Digits"[^}]*unicode-range:\s*U\+30-39/);
    // every rule that names the font is under the switch's class
    const uses = [...css.matchAll(/^([^{}@\n][^{}]*)\{[^}]*"Hidden Digits"[^}]*\}/gm)].map((m) => m[1]!.trim());
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.every((selector) => selector.startsWith("html.hide-figures"))).toBe(true);
  });
});
