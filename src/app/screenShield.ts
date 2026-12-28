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

/** What the window is: `on` once the system took it, never merely because it was asked for. `refused`: why the last ask was not. */
export interface ScreenShield {
  on: boolean;
  refused: string | null;
}

let shield: ScreenShield = { on: false, refused: null };
/** The same object until it changes. */
export const screenShield = (): ScreenShield => shield;

function publish(next: ScreenShield): void {
  shield = next;
  for (const l of listeners) l();
}

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Switches it and keeps the choice. Should the system refuse, the window stays as it was, the choice is not kept and `refused` says why. */
export async function setScreenShielded(on: boolean, protect?: (on: boolean) => Promise<void>): Promise<void> {
  try {
    await apply(on, protect);
  } catch (e) {
    publish({ on: shield.on, refused: why(e) });
    return;
  }
  try {
    if (on) globalThis.localStorage?.setItem(KEY, "1");
    else globalThis.localStorage?.removeItem(KEY);
  } catch {
    // a window that cannot keep the choice is still shielded for now
  }
  publish({ on, refused: null });
}

/** For `useSyncExternalStore`. */
export function subscribeScreenShielded(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Called once as the window loads: a kept choice is put back on the window. Refused, the window is not shielded and is shown as
 * such; the choice stays kept, so the next start asks again. */
export async function startScreenShield(protect?: (on: boolean) => Promise<void>): Promise<void> {
  if (!stored()) return;
  try {
    await apply(true, protect);
    publish({ on: true, refused: null });
  } catch (e) {
    publish({ on: false, refused: why(e) });
  }
}
