import { describe, expect, it } from "vitest";
import { lastError, rowAction, type Tried } from "./rowAction";

const never: Tried<string> = { isPending: false, error: null, variables: undefined, submittedAt: 0 };
const failed = (variables: string, submittedAt: number, error = new Error(variables)): Tried<string> => ({ isPending: false, error, variables, submittedAt });
const running = (variables: string, submittedAt: number): Tried<string> => ({ isPending: true, error: null, variables, submittedAt });
const done = (variables: string, submittedAt: number): Tried<string> => ({ ...running(variables, submittedAt), isPending: false });
const isA = (v: string) => v === "a";

describe("a row's actions", () => {
  it("says nothing before anything is tried", () => {
    expect(rowAction(isA, [never, never])).toEqual({ busy: false, error: null });
    expect(lastError([never, never])).toBeNull();
  });
  it("shows an error only on its own row", () => {
    const f = failed("a", 1);
    expect(rowAction(isA, [never, f]).error).toBe(f.error);
    expect(rowAction((v) => v === "b", [never, f]).error).toBeNull();
  });
  it("waits while any of the actions runs, on any row", () => {
    expect(rowAction(isA, [running("b", 1), never])).toEqual({ busy: true, error: null });
  });
  it("forgets an old error once something newer was tried, whichever action it was", () => {
    expect(rowAction(isA, [failed("a", 1), done("a", 2)]).error).toBeNull();
    expect(lastError([failed("a", 1), running("b", 2)])).toBeNull();
    const newer = failed("b", 3);
    expect(lastError([failed("a", 1), newer])).toBe(newer.error);
  });
});
