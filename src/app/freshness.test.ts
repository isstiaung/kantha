import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { noteWrite } from "@/core/db/once";
import { staleTime, watchReadings } from "./freshness";

function client() {
  const c = new QueryClient({ defaultOptions: { queries: { staleTime, retry: false } } });
  watchReadings(c);
  let reads = 0;
  const visit = (read: () => Promise<unknown> = async () => ++reads) => c.fetchQuery({ queryKey: ["page"], queryFn: read });
  return { visit, reads: () => reads };
}

describe("how long a page's answer stays good", () => {
  afterEach(() => void vi.useRealTimers());

  it("until something is written", async () => {
    const { visit, reads } = client();
    await visit();
    await visit();
    expect(reads()).toBe(1);
    noteWrite();
    await visit();
    await visit();
    expect(reads()).toBe(2);
  });

  it("an answer that was being read while something was written is read again", async () => {
    const { visit, reads } = client();
    let finish!: (v: string) => void;
    const slow = visit(() => new Promise((r) => (finish = r)));
    await Promise.resolve();
    noteWrite();
    finish("from before the write");
    expect(await slow).toBe("from before the write");
    expect(await visit()).toBe(1);
    expect(reads()).toBe(1);
  });

  it("and no longer than the day its reading started on", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2031-06-10T23:59:00"));
    const { visit, reads } = client();
    await visit();
    vi.setSystemTime(new Date("2031-06-11T00:01:00"));
    await visit();
    await visit();
    expect(reads()).toBe(2);
  });
});
