// How the app's one refresh stands, as any page reads it (RefreshRunner.status).
import { describe, expect, it } from "vitest";
import type { RefreshOptions, RefreshReport } from "./refresh";
import { RefreshDropped, RefreshRunner, refreshUnderWay } from "./autofetch";

const report = (name: string) => ({ name }) as unknown as RefreshReport;
const settledTurn = () => new Promise((r) => setTimeout(r, 0));

/** A runner whose refreshes end when told to. */
function held() {
  const runs: { opts: RefreshOptions; end: (r: RefreshReport) => void; fail: (e: Error) => void }[] = [];
  const runner = new RefreshRunner(
    (opts) => new Promise((end, fail) => void runs.push({ opts, end, fail })),
    async (ids) => ids,
  );
  const seen: string[] = [];
  runner.subscribe(() => seen.push(runner.status().state));
  return { runner, runs, seen };
}

describe("how the refresh stands", () => {
  it("runs, says how far it is and settles with its report, which stays to be read later", async () => {
    const { runner, runs } = held();
    expect(runner.status()).toEqual({ state: "idle" });
    const said: string[] = [];
    const done = runner.refresh({ onProgress: (m) => said.push(m) });
    // at once, not only when its turn comes: a second click finds it under way
    expect(refreshUnderWay(runner.status())).toBe(true);
    await settledTurn();
    runs[0]!.opts.onProgress!("Fetching Sample Ltd");
    expect(runner.status()).toEqual({ state: "running", progress: "Fetching Sample Ltd" });
    // how many are done stays beside what is said next
    runs[0]!.opts.onStep!(1, 4);
    runs[0]!.opts.onProgress!("Fetching Sample Fund");
    expect(runner.status()).toEqual({ state: "running", progress: "Fetching Sample Fund", at: { done: 1, total: 4 } });
    expect(runner.status()).toBe(runner.status());
    expect(said).toEqual(["Fetching Sample Ltd", "Fetching Sample Fund"]);
    runs[0]!.end(report("a"));
    await done;
    expect(runner.status()).toEqual({ state: "settled", report: report("a"), error: null });
  });

  it("a word said after its end does not bring it back to running", async () => {
    const { runner, runs } = held();
    const done = runner.refresh({});
    await settledTurn();
    runs[0]!.end(report("a"));
    await done;
    runs[0]!.opts.onProgress!("late");
    runs[0]!.opts.onStep!(1, 1);
    expect(runner.status().state).toBe("settled");
  });

  it("settles with the error of one that failed, and the next one clears it", async () => {
    const { runner, runs } = held();
    const first = runner.refresh({});
    await settledTurn();
    const error = new Error("offline");
    runs[0]!.fail(error);
    await expect(first).rejects.toBe(error);
    expect(runner.status()).toEqual({ state: "settled", report: null, error });
    void runner.refresh({});
    expect(runner.status()).toMatchObject({ state: "running" });
  });

  it("is queued behind prices fetched in the background, which it does not speak for", async () => {
    const { runner, runs, seen } = held();
    const missing = runner.fetchMissing(["i"]);
    await settledTurn();
    expect(runner.status()).toEqual({ state: "idle" });
    const asked = runner.refresh({});
    expect(runner.status()).toEqual({ state: "queued" });
    runs[0]!.end(report("missing"));
    await missing;
    await settledTurn();
    expect(runner.status()).toMatchObject({ state: "running" });
    runs[1]!.end(report("asked"));
    await asked;
    expect(seen).toEqual(["queued", "running", "settled"]);
  });

  it("two asked for run one after the other, and what stands at the end is the second's", async () => {
    const { runner, runs, seen } = held();
    const both = [runner.refresh({}), runner.refresh({})];
    await settledTurn();
    expect(runs).toHaveLength(1);
    runs[0]!.end(report("a"));
    await settledTurn();
    expect(runs).toHaveLength(2);
    runs[1]!.end(report("b"));
    await Promise.all(both);
    expect(runner.status()).toMatchObject({ state: "settled", report: report("b") });
    expect(seen).toEqual(["running", "running", "queued", "running", "settled"]);
  });

  it("one dropped because the data was replaced never ran, and nothing is said of the replaced data after", async () => {
    const { runner, runs } = held();
    const first = runner.refresh({});
    const dropped = runner.refresh({});
    const refused = expect(dropped).rejects.toBeInstanceOf(RefreshDropped);
    await settledTurn();
    const alone = runner.runAlone(async () => runner.status());
    runs[0]!.end(report("a"));
    await first;
    await refused;
    expect(await alone).toEqual({ state: "idle" });
    expect(runs).toHaveLength(1);
    expect(runner.status()).toEqual({ state: "idle" });
  });

  it("stops telling whoever stopped listening", async () => {
    const { runner } = held();
    let told = 0;
    const stop = runner.subscribe(() => told++);
    stop();
    void runner.refresh({});
    expect(told).toBe(0);
  });
});
