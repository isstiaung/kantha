// "Tell me when there is a new version": a switch, off until the person turns it on. While it is on, the app asks once a day which
// version is the latest, and says so in a line on every page when it is later than the one in use. "Check now" in Settings asks at
// any time. The app opens the download page and nothing more: it downloads and installs nothing itself.
//
// It is about the app on this computer, not about the data: like Hide figures it is kept with the window (localStorage), so
// no backup, setup file or rebuild carries it and deleting all data leaves it as it is.
import type { HttpGet } from "@/core/market/http";
import { isNewer, latestVersion, UnexpectedAnswer, versionOfTag } from "@/core/updates/latest";
import { isTauri } from "@/platform/env";
import { httpGet } from "@/platform/http";
// the number the app is built with, and the one a release's tag is checked against
import { version } from "../../src-tauri/tauri.conf.json";

export const APP_VERSION: string = version;

const ON = "newVersionChecks";
const ASKED_AT = "newVersionAskedAt";
const FOUND = "newVersionFound";
const HIDDEN = "newVersionHidden";

/** The first look comes when the app has been open this long, so that opening it and reading the data go first. */
const FIRST_LOOK_MS = 10_000;
/** How often an app that stays open looks whether a day has passed. */
const LOOK_EVERY_MS = 3_600_000;
const DAY_MS = 24 * 3_600_000;

const listeners = new Set<() => void>();

function kept(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function keep(key: string, value: string | null): void {
  try {
    if (value === null) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, value);
  } catch {
    // a window that cannot keep it only forgets it
  }
}

const changed = (): void => {
  for (const l of [...listeners]) l();
};

/** For `useSyncExternalStore`. */
export function subscribeNewVersion(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const checksOn = (): boolean => isTauri() && kept(ON) === "1";

export function setChecksOn(on: boolean): void {
  keep(ON, on ? "1" : null);
  changed();
}

/** The version found last, while it is later than the one in use. */
export function newerVersion(): string | null {
  const found = kept(FOUND);
  return isTauri() && found !== null && isNewer(found, APP_VERSION) ? found : null;
}

/** The version the line on every page is about: none while the switch is off, or when that version, or a later one, was hidden. */
export function versionToTell(): string | null {
  const newer = newerVersion();
  if (newer === null || !checksOn()) return null;
  const hidden = kept(HIDDEN);
  return hidden === null || versionOfTag(`v${hidden}`) === null || isNewer(newer, hidden) ? newer : null;
}

/** Hides the line until a later version comes. */
export function hideNewVersion(): void {
  keep(HIDDEN, newerVersion());
  changed();
}

export type CheckOutcome = { kind: "newer"; version: string } | { kind: "none" } | { kind: "failed"; why: "connection" | "answer" };

let askedAt: number | null = null;
let asking: Promise<CheckOutcome> | null = null;

async function ask(http: HttpGet): Promise<CheckOutcome> {
  // noted before the answer: a check that fails has used up the day too
  askedAt = Date.now();
  keep(ASKED_AT, new Date(askedAt).toISOString());
  try {
    const latest = await latestVersion(http);
    const newer = latest !== null && isNewer(latest, APP_VERSION) ? latest : null;
    keep(FOUND, newer);
    changed();
    return newer === null ? { kind: "none" } : { kind: "newer", version: newer };
  } catch (e) {
    return { kind: "failed", why: e instanceof UnexpectedAnswer ? "answer" : "connection" };
  }
}

/** Asks now, whatever the switch says. Never throws; a check under way is not asked twice. The browser preview asks nothing. */
export function checkNow(http: HttpGet = httpGet): Promise<CheckOutcome> {
  if (!isTauri()) return Promise.resolve({ kind: "failed", why: "connection" });
  asking ??= ask(http).finally(() => {
    asking = null;
  });
  return asking;
}

/** Whether a day has passed since the last check. One dated later than now (the clock was put back) does not count. */
function due(): boolean {
  const now = Date.now();
  const recent = (at: number): boolean => at <= now && now - at < DAY_MS;
  return !(askedAt !== null && recent(askedAt)) && !recent(Date.parse(kept(ASKED_AT) ?? ""));
}

/** Called once the data is open: from then on it asks once a day while the switch is on, and says nothing when it fails. Returns the undo. */
export function startDailyCheck(http: HttpGet = httpGet): () => void {
  if (!isTauri()) return () => undefined;
  const look = (): void => {
    if (checksOn() && due() && globalThis.navigator?.onLine !== false) void checkNow(http);
  };
  const first = setTimeout(look, FIRST_LOOK_MS);
  const every = setInterval(look, LOOK_EVERY_MS);
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
