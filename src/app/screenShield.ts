// Out of screen sharing: a switch that asks the system to leave the app's window out of anything that captures the
// screen: a shared screen, a recording, a screenshot. The window shows as blank there and as usual on the screen itself.
// Like Hide figures it is a way of looking, kept with the window (localStorage), never with the data, so it holds on the
// lock screen too. The system decides what honours it: it is a courtesy against showing by mistake, not a guard.
import { isTauri } from "@/platform/env";

const KEY = "screenShield";
const listeners = new Set<() => void>();

function stored(): boolean {
  try {
    return globalThis.localStorage?.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

/** Tells the window. `protect` is the system's call, given here so a test needs no window. */
async function apply(on: boolean, protect?: (on: boolean) => Promise<void>): Promise<void> {
  if (protect) return protect(on);
  if (!isTauri()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().setContentProtected(on);
}

export function screenShielded(): boolean {
  return stored();
}

/** Switches it and keeps the choice. Should the system refuse, the choice is not kept and the refusal is thrown. */
export async function setScreenShielded(on: boolean, protect?: (on: boolean) => Promise<void>): Promise<void> {
  await apply(on, protect);
  try {
    if (on) globalThis.localStorage?.setItem(KEY, "1");
    else globalThis.localStorage?.removeItem(KEY);
  } catch {
    // a window that cannot keep the choice is still shielded for now
  }
  for (const l of listeners) l();
}

/** For `useSyncExternalStore`. */
export function subscribeScreenShielded(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Called once as the window loads: a kept choice is put back on the window. A refusal leaves the window as it was. */
export function startScreenShield(protect?: (on: boolean) => Promise<void>): Promise<void> {
  if (!stored()) return Promise.resolve();
  return apply(true, protect).catch(() => undefined);
}
