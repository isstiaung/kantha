import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpGet } from "@/core/market/http";
import { LATEST_RELEASE_URL, versionOfTag } from "@/core/updates/latest";

const app = vi.hoisted(() => ({ desktop: true }));
vi.mock("@/platform/env", () => ({ isTauri: () => app.desktop }));

const HOUR = 3_600_000;
const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const boxes = (html: string) => html.match(/<input[^>]*>/g) ?? [];
const read = (path: string) => readFileSync(path, "utf8");

let kept: Map<string, string>;
/** The app opened anew: nothing in memory, what the window kept still there. */
async function open() {
  vi.resetModules();
  const store = await import("./newVersion");
  const { NewVersionNotice } = await import("./NewVersionNotice");
  const { NewVersionCard } = await import("@/features/settings/NewVersionCard");
  return { ...store, notice: () => renderToStaticMarkup(createElement(NewVersionNotice)), card: () => renderToStaticMarkup(createElement(NewVersionCard)) };
}
const release = (tag: string) => vi.fn<HttpGet>(async () => ({ status: 200, text: async () => JSON.stringify({ tag_name: tag }) }));
const offline = () => vi.fn<HttpGet>(async () => Promise.reject(new Error("error sending request")));

beforeEach(() => {
  app.desktop = true;
  kept = new Map();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
  vi.stubGlobal("navigator", { onLine: true });
  vi.useFakeTimers({ now: new Date("2026-12-24T09:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the version in use", () => {
  it("is one number everywhere it is written, and a tag can be made of it", async () => {
    const { APP_VERSION } = await open();
    const lock = JSON.parse(read("package-lock.json")) as { version: string; packages: Record<string, { version: string }> };
    expect({
      app: APP_VERSION,
      package: (JSON.parse(read("package.json")) as { version: string }).version,
      packageLock: lock.version,
      packageLockRoot: lock.packages[""]!.version,
      cargo: /^\[package\][^[]*?^version = "([^"]+)"/m.exec(read("src-tauri/Cargo.toml"))?.[1],
      cargoLock: /^name = "kantha"\nversion = "([^"]+)"/m.exec(read("src-tauri/Cargo.lock"))?.[1],
    }).toEqual({ app: APP_VERSION, package: APP_VERSION, packageLock: APP_VERSION, packageLockRoot: APP_VERSION, cargo: APP_VERSION, cargoLock: APP_VERSION });
    expect(versionOfTag(`v${APP_VERSION}`)).toBe(APP_VERSION);
  });
});

describe("what the app may ask GitHub", () => {
  it("is this one address", () => {
    const { permissions } = JSON.parse(read("src-tauri/capabilities/default.json")) as { permissions: (string | { identifier: string; allow: { url?: string }[] })[] };
    const urls = permissions.flatMap((p) => (typeof p === "object" && p.identifier === "http:default" ? p.allow.map((a) => a.url!) : []));
    expect(urls.filter((u) => u.includes("github"))).toEqual([LATEST_RELEASE_URL]);
  });
});

describe("the daily check", () => {
  it("is off until switched on, and the choice is kept with the window", async () => {
    let a = await open();
    expect(a.checksOn()).toBe(false);
    const heard = vi.fn();
    a.subscribeNewVersion(heard);
    a.setChecksOn(true);
    expect([a.checksOn(), heard.mock.calls.length]).toEqual([true, 1]);
    a = await open();
    expect(a.checksOn()).toBe(true);
    a.setChecksOn(false);
    expect([a.checksOn(), kept.size]).toEqual([false, 0]);
  });

  it("asks nothing while the switch is off", async () => {
    const a = await open();
    const http = release("v99.0.0");
    a.startDailyCheck(http);
    await vi.advanceTimersByTimeAsync(48 * HOUR);
    expect(http).not.toHaveBeenCalled();
  });

  it("waits until the app has been open a little, then asks once in 24 hours, however often the app is opened", async () => {
    let a = await open();
    a.setChecksOn(true);
    const http = release("v0.0.1");
    let stop = a.startDailyCheck(http);
    await vi.advanceTimersByTimeAsync(1000);
    expect(http).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(http).toHaveBeenCalledTimes(1);
    stop();
    a = await open();
    stop = a.startDailyCheck(http);
    await vi.advanceTimersByTimeAsync(20 * HOUR);
    expect(http).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(http).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(72 * HOUR);
    expect(http).toHaveBeenCalledTimes(2);
  });

  it("is silent when it fails, and does not ask again before the next day", async () => {
    const a = await open();
    a.setChecksOn(true);
    const http = offline();
    a.startDailyCheck(http);
    await vi.advanceTimersByTimeAsync(12 * HOUR);
    expect(http).toHaveBeenCalledTimes(1);
    expect(a.notice()).toBe("");
  });

  it("offline, asks nothing and does not use up the day", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const a = await open();
    a.setChecksOn(true);
    const http = release("v0.0.1");
    a.startDailyCheck(http);
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(http).not.toHaveBeenCalled();
    vi.stubGlobal("navigator", { onLine: true });
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it("asks at most once a day where the window can keep nothing, and a clock put back does not stop it", async () => {
    kept.set("newVersionChecks", "1");
    kept.set("newVersionAskedAt", "2031-01-01T00:00:00.000Z");
    const a = await open();
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: () => { throw new Error("full"); }, removeItem: () => undefined });
    const http = release("v0.0.1");
    a.startDailyCheck(http);
    await vi.advanceTimersByTimeAsync(12 * HOUR);
    expect(http).toHaveBeenCalledTimes(1);
  });
});

describe("Check now", () => {
  it("works with the switch off, and says a newer version, none, or why it failed", async () => {
    const a = await open();
    expect(await a.checkNow(release("v99.1.0"))).toEqual({ kind: "newer", version: "99.1.0" });
    expect(await a.checkNow(release(`v${a.APP_VERSION}`))).toEqual({ kind: "none" });
    expect(await a.checkNow(release("v0.0.1"))).toEqual({ kind: "none" });
    expect(await a.checkNow(release("nightly"))).toEqual({ kind: "none" });
    expect(await a.checkNow(async () => ({ status: 404, text: async () => "" }))).toEqual({ kind: "none" });
    expect(await a.checkNow(offline())).toEqual({ kind: "failed", why: "connection" });
    expect(await a.checkNow(async () => ({ status: 403, text: async () => "{}" }))).toEqual({ kind: "failed", why: "answer" });
  });

  it("counts as the day's check, and one under way is not asked twice", async () => {
    const a = await open();
    a.setChecksOn(true);
    const http = release("v0.0.1");
    await Promise.all([a.checkNow(http), a.checkNow(http)]);
    a.startDailyCheck(http);
    await vi.advanceTimersByTimeAsync(12 * HOUR);
    expect(http).toHaveBeenCalledTimes(1);
  });
});

describe("the line about a newer version", () => {
  it("is there while the switch is on, from what was found last, also after the app is opened again", async () => {
    let a = await open();
    await a.checkNow(release("v99.1.0"));
    expect(a.notice()).toBe("");
    a.setChecksOn(true);
    a = await open();
    expect(words(a.notice())).toBe("Version 99.1.0 of the app is available. See what's new Hide until the next version");
    // a check that fails does not take back what is known; an answer with no newer version does
    await a.checkNow(offline());
    expect(a.notice()).not.toBe("");
    await a.checkNow(async () => ({ status: 404, text: async () => "" }));
    expect(a.notice()).toBe("");
  });

  it("once hidden stays hidden, until a later version comes", async () => {
    let a = await open();
    a.setChecksOn(true);
    await a.checkNow(release("v99.9.0"));
    a.hideNewVersion();
    expect(a.notice()).toBe("");
    a = await open();
    await a.checkNow(release("v99.9.0"));
    expect(a.notice()).toBe("");
    await a.checkNow(release("v99.10.0"));
    expect(a.notice()).toContain("99.10.0");
  });

  it("is never made from something kept that is not a version", async () => {
    kept.set("newVersionChecks", "1");
    kept.set("newVersionFound", "99.0.0/../../elsewhere");
    expect((await open()).notice()).toBe("");
  });
});

describe("the card in Settings", () => {
  it("shows the version in use, the switch as it is, and what it asks of whom", async () => {
    const a = await open();
    const html = a.card();
    expect(words(html)).toContain(`You have version ${a.APP_VERSION}.`);
    expect(words(html)).toContain("GitHub");
    expect(html).toContain(">Check now</button>");
    expect(boxes(html)).toHaveLength(1);
    expect(boxes(html)[0]).not.toContain("checked");
    a.setChecksOn(true);
    expect(boxes(a.card())[0]).toContain("checked");
  });

  it("names a newer version that is known, also one hidden from the pages", async () => {
    const a = await open();
    a.setChecksOn(true);
    await a.checkNow(release("v99.1.0"));
    a.hideNewVersion();
    expect(words(a.card())).toContain("Version 99.1.0 of the app is available. See what's new");
  });
});

describe("the browser preview", () => {
  it("asks nothing, offers nothing to press and shows no line, whatever is kept", async () => {
    app.desktop = false;
    kept.set("newVersionChecks", "1");
    kept.set("newVersionFound", "99.0.0");
    const a = await open();
    const http = release("v99.1.0");
    a.startDailyCheck(http);
    await vi.advanceTimersByTimeAsync(48 * HOUR);
    await a.checkNow(http);
    expect(http).not.toHaveBeenCalled();
    expect(a.notice()).toBe("");
    expect(a.card()).not.toMatch(/<button|<input/);
    expect(words(a.card())).toBe("New versions The browser preview does not look for new versions.");
  });
});

describe("a copy built with an add-on", () => {
  it("is told to build it again, since the download has none", async () => {
    const store = await open();
    const { installAddOn } = await import("@/addons/install");
    const { ADD_ON_INTERFACE } = await import("@/addons/types");
    store.setChecksOn(true);
    await store.checkNow(release("v99.0.0"));
    const own = "Update it by building it again.";
    const had = store.notice().includes(own); // a clone may have an add-on of its own
    const takeOut = installAddOn({ name: "sample", interface: ADD_ON_INTERFACE, install: () => {} });
    expect([store.notice(), store.card()].map((x) => x.includes(own))).toEqual([true, true]);
    takeOut();
    expect(store.notice().includes(own)).toBe(had);
  });
});
