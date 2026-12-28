import { expect, it } from "vitest";
import { newestOnly } from "./newestOnly";

it("only the newest run speaks, whichever ends last", () => {
  const start = newestOnly();
  const first = start();
  expect(first()).toBe(true);
  const second = start();
  expect(second()).toBe(true);
  expect(first()).toBe(false);
});
