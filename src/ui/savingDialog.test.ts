import { describe, expect, it } from "vitest";
import { nextSavingDialog, type SavingDialogEvent, type SavingDialogState } from "./savingDialog";

const after = (...events: SavingDialogEvent<string>[]): SavingDialogState<string> => events.reduce<SavingDialogState<string>>(nextSavingDialog, { step: "closed", openings: 0 });
const open = (target: string) => ({ type: "open", target }) as const;
const save = { type: "save" } as const;
const close = { type: "close" } as const;
const failed = (opening: number) => ({ type: "failed", opening, error: new Error("no") }) as const;

describe("a dialog that saves", () => {
  it("opens, saves and closes", () => {
    expect(after(open("a"))).toMatchObject({ step: "open", target: "a" });
    expect(after(open("a"), save)).toMatchObject({ step: "saving", target: "a" });
    expect(after(open("a"), save, { type: "saved", opening: 1 })).toMatchObject({ step: "closed" });
  });
  it("cannot be closed, or opened on something else, while it saves", () => {
    const saving = after(open("a"), save);
    expect(nextSavingDialog(saving, close)).toBe(saving);
    expect(nextSavingDialog(saving, open("b"))).toBe(saving);
  });
  it("does not save twice, nor with nothing open", () => {
    const saving = after(open("a"), save);
    expect(nextSavingDialog(saving, save)).toBe(saving);
    expect(after(save)).toMatchObject({ step: "closed" });
  });
  it("stays on what it was open on when the save fails, and may be tried again or closed", () => {
    const f = after(open("a"), save, failed(1));
    expect(f).toMatchObject({ step: "failed", target: "a" });
    expect(nextSavingDialog(f, save)).toMatchObject({ step: "saving", target: "a" });
    expect(nextSavingDialog(f, close)).toMatchObject({ step: "closed" });
  });
  it("drops the old error on a new try and on a new opening", () => {
    expect(after(open("a"), save, failed(1), save)).not.toHaveProperty("error");
    expect(after(open("a"), save, failed(1), close, open("b"))).toEqual({ step: "open", target: "b", openings: 2 });
    expect(after(open("a"), save, failed(1), open("b"))).not.toHaveProperty("error");
  });
  it("is closed only by the save made in this opening, also of the same thing", () => {
    const second = after(open("a"), save, failed(1), close, open("a"), save);
    expect(nextSavingDialog(second, { type: "saved", opening: 1 })).toBe(second);
    expect(nextSavingDialog(second, failed(1))).toBe(second);
    expect(nextSavingDialog(second, { type: "saved", opening: 2 })).toMatchObject({ step: "closed" });
    const idle = after(open("a"));
    expect(nextSavingDialog(idle, { type: "saved", opening: 1 })).toBe(idle);
  });
});
