import { describe, it, expect } from "vitest";
import { HttpError, getJson, getText, withRetry } from "./http";
import { fakeHttp, response } from "./testutil";

describe("withRetry", () => {
  it("retries 429 and 5xx with exponential backoff, then succeeds", async () => {
    const statuses = [429, 503, 200];
    const raw = fakeHttp([{ match: "x", respond: () => response(statuses.shift() ?? 200, "ok") }]);
    const slept: number[] = [];
    const http = withRetry(raw, { baseDelayMs: 100, sleep: async (ms) => void slept.push(ms) });
    expect(await getText(http, "https://x.test/a")).toBe("ok");
    expect(raw.calls).toHaveLength(3);
    expect(slept).toEqual([100, 200]);
  });
  it("gives up after maxRetries and surfaces the last status", async () => {
    const raw = fakeHttp([{ match: "x", respond: () => response(429, "slow down") }]);
    const http = withRetry(raw, { maxRetries: 3, sleep: async () => undefined });
    await expect(getText(http, "https://x.test/a")).rejects.toMatchObject({ status: 429 });
    expect(raw.calls).toHaveLength(4);
  });
  it("does not retry 4xx other than 429", async () => {
    const raw = fakeHttp([{ match: "x", respond: () => response(404, "nope") }]);
    const http = withRetry(raw, { sleep: async () => undefined });
    const err = await getText(http, "https://x.test/a").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).message).toBe("HTTP 404 from x.test: nope");
    // what the server said is kept on its own, for a reader of a feed's own error codes: never read out of the message
    expect((err as HttpError).said).toBe("nope");
    expect(raw.calls).toHaveLength(1);
  });
  it("getJson rejects non-JSON bodies with a readable error", async () => {
    const http = fakeHttp([{ match: "x", respond: () => response(200, "<html>maintenance</html>") }]);
    await expect(getJson(http, "https://x.test/a")).rejects.toThrow(/^the answer from x\.test was not in the form expected: /);
  });
});

describe("getText: a connection dropped while the body is read", () => {
  it("requests again, up to three times, but never after a status error", async () => {
    const { getText, HttpError } = await import("./http");
    let n = 0;
    const flaky: import("./http").HttpGet = async () => ({ status: 200, text: async () => (++n < 3 ? Promise.reject(new Error("terminated")) : "ok") });
    const slept: number[] = [];
    expect(await getText(flaky, "https://x.test/a", undefined, { sleep: async (ms) => void slept.push(ms) })).toBe("ok");
    expect(n).toBe(3);
    expect(slept).toEqual([250, 500]);
    let m = 0;
    const dead: import("./http").HttpGet = async () => ({ status: 200, text: async () => { m++; throw new Error("terminated"); } });
    await expect(getText(dead, "https://x.test/b", undefined, { sleep: async () => undefined })).rejects.toThrow(/terminated/);
    expect(m).toBe(3);
    let k = 0;
    const notFound: import("./http").HttpGet = async () => ({ status: 404, text: async () => (k++, "no") });
    await expect(getText(notFound, "https://x.test/c", undefined, { sleep: async () => undefined })).rejects.toBeInstanceOf(HttpError);
    expect(k).toBe(1);
  });
});
