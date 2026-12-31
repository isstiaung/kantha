// The thread that packs a backup, when it fails without saying why: a stand-in for it, which does nothing but fail as told.
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "@/strings";
import { zipFilesAway } from "./zip";

type Thread = { onmessage: ((e: { data: unknown }) => void) | null; onerror: ((e: { message?: string }) => void) | null; onmessageerror: (() => void) | null };

/** A thread that comes up, and on being handed work does `then` to itself. */
function threadThat(then: (thread: Thread) => void) {
  return class {
    onmessage: Thread["onmessage"] = null;
    onerror: Thread["onerror"] = null;
    onmessageerror: Thread["onmessageerror"] = null;
    constructor() {
      setTimeout(() => this.onmessage?.({ data: { ready: true } }));
    }
    postMessage() {
      setTimeout(() => then(this));
    }
    terminate() {}
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("packing on a thread of its own", () => {
  const stopped = () => t("settings.backup.errors.packingStopped");

  it("an error with no message is still said in words", async () => {
    vi.stubGlobal("Worker", threadThat((w) => w.onerror?.({})));
    await expect(zipFilesAway({ a: Uint8Array.of(1) })).rejects.toThrow(stopped());
  });

  it("an error with a message says it", async () => {
    vi.stubGlobal("Worker", threadThat((w) => w.onerror?.({ message: "made-up failure" })));
    await expect(zipFilesAway({ a: Uint8Array.of(1) })).rejects.toThrow("made-up failure");
  });

  it("an answer that cannot be read ends the work, and does not leave it waiting for ever", async () => {
    vi.stubGlobal("Worker", threadThat((w) => w.onmessageerror?.()));
    await expect(zipFilesAway({ a: Uint8Array.of(1) })).rejects.toThrow(stopped());
  });
});
