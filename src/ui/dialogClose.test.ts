import { describe, expect, it } from "vitest";
import { onDialogClosed } from "./dialogClose";

const own = { own: true, pendingCloses: 0, busy: false, open: true };

describe("a dialog told of a close", () => {
  it("does nothing for the close of a dialog inside it, whatever it is doing itself", () => {
    for (const busy of [false, true]) for (const pendingCloses of [0, 1]) expect(onDialogClosed({ own: false, pendingCloses, busy, open: true })).toBe("ignore");
  });
  it("closes when the user closed it", () => {
    expect(onDialogClosed(own)).toBe("close");
  });
  it("swallows a close the app asked for, also one that lands after it was opened again", () => {
    expect(onDialogClosed({ ...own, pendingCloses: 1, open: false })).toBe("swallow");
    expect(onDialogClosed({ ...own, pendingCloses: 1 })).toBe("swallow");
  });
  it("comes back while its work is under way", () => {
    expect(onDialogClosed({ ...own, busy: true })).toBe("reopen");
  });
});
