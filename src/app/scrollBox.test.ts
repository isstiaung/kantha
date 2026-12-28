import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// sr-only text is position: absolute. In a scrolling box that is not itself positioned it is laid out against the window, at
// its place far down the page, so the window grows past the app and everything scrolls away.
describe("the boxes a whole screen scrolls in", () => {
  it.each(["src/app/Layout.tsx", "src/app/LockScreen.tsx"])("%s: the scrolling box holds what is absolute inside it", (file) => {
    const boxes = [...readFileSync(file, "utf8").matchAll(/className="([^"]*\boverflow-auto\b[^"]*)"/g)].map((m) => m[1]!.split(/\s+/));
    expect(boxes.length).toBeGreaterThan(0);
    for (const box of boxes) expect(box).toContain("relative");
  });
});
