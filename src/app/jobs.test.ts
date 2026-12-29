// One job at a time: a rebuild, a restore, deleting all data, a backup, an import.
import { afterEach, describe, expect, it } from "vitest";
import { lockHeld } from "@/platform/lockHold";
import { jobStep, noteJob, runJob, runningJobs, watchJobs } from "./jobs";

afterEach(() => {
  for (const id of runningJobs().keys()) noteJob(id, null);
});

describe("a job", () => {
  it("refuses another while it runs, with nothing of the other done, and says which is running", async () => {
    let finish = () => {};
    const rebuild = runJob("The rebuild", () => new Promise<void>((r) => (finish = r)));
    let restored = false;
    await expect(runJob("The restore", async () => void (restored = true))).rejects.toThrow("Wait for this to finish first: The rebuild.");
    expect(restored).toBe(false);
    finish();
    await rebuild;
    await runJob("The restore", async () => void (restored = true));
    expect(restored).toBe(true);
  });

  it("is refused while a page's own run is on (an import)", async () => {
    noteJob("page", "The import");
    await expect(runJob("The backup", async () => 1)).rejects.toThrow("The import");
    noteJob("page", null);
    expect(await runJob("The backup", async () => 1)).toBe(1);
  });

  it("keeps the app from locking itself, and lets go however it ends", async () => {
    await expect(
      runJob("The rebuild", async () => {
        expect(lockHeld()).toBe(true);
        throw new Error("stopped");
      }),
    ).rejects.toThrow("stopped");
    expect(lockHeld()).toBe(false);
    expect(runningJobs().size).toBe(0);
  });

  it("tells who watches when one starts and ends, with a new list each time", async () => {
    const seen: string[][] = [];
    const stop = watchJobs(() => seen.push([...runningJobs().values()]));
    await runJob("The backup", async () => undefined);
    stop();
    await runJob("The restore", async () => undefined);
    expect(seen).toEqual([["The backup"], []]);
  });

  it("shows what it says it is at, until it ends or has nothing to say", async () => {
    let late = (_text: string) => {};
    await runJob(
      "The backup",
      async (say) => {
        expect(jobStep()).toBeNull();
        say("Copying");
        expect(jobStep()).toEqual({ title: "Saving a backup", text: "Copying" });
        say("Reading", 2, 5);
        expect(jobStep()).toEqual({ title: "Saving a backup", text: "Reading", done: 2, total: 5 });
        say(null);
        expect(jobStep()).toBeNull();
        say("Writing");
        late = say;
      },
      "Saving a backup",
    );
    expect(jobStep()).toBeNull();
    late("Said too late");
    expect(jobStep()).toBeNull();
  });
});
