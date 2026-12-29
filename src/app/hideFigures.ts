// Hide figures: a switch for when someone can see the screen. While it is on every digit on a page is drawn as a dot
// (index.css) and charts are blurred; the words stay, so the app can still be used. It is a way of looking, kept with the
// window (localStorage), never with the data: nothing held, exported or copied changes, and it survives a lock.
//
// Cmd+Shift+H (Ctrl+Shift+H elsewhere) switches it from anywhere in the app, the lock screen included.

import { DEMO } from "@/demo/demo";

const KEY = "hideFigures";
const CLASS = "hide-figures";
const listeners = new Set<() => void>();

function stored(): boolean {
  // the demo keeps nothing in the browser: the page itself is what remembers
  if (DEMO) return globalThis.document.documentElement.classList.contains(CLASS);
  try {
    return globalThis.localStorage?.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

function apply(on: boolean): void {
  globalThis.document?.documentElement.classList.toggle(CLASS, on);
}

export function figuresHidden(): boolean {
  return stored();
}

export function setFiguresHidden(on: boolean): void {
  try {
    if (on && !DEMO) globalThis.localStorage?.setItem(KEY, "1");
    else globalThis.localStorage?.removeItem(KEY);
  } catch {
    // a window that cannot keep the choice still hides for now
  }
  apply(on);
  for (const l of listeners) l();
}

export function toggleFiguresHidden(): boolean {
  const next = !figuresHidden();
  setFiguresHidden(next);
  return next;
}

/** For `useSyncExternalStore`. */
export function subscribeFiguresHidden(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The shortcut's own test, apart from the DOM: Cmd or Ctrl, with Shift, and H. */
export function isHideFiguresShortcut(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "h";
}

/** Called once as the window loads: puts the kept choice on the page and listens for the shortcut. Returns the undo. */
export function startHideFigures(): () => void {
  apply(stored());
  const onKey = (e: KeyboardEvent): void => {
    if (!isHideFiguresShortcut(e)) return;
    e.preventDefault();
    toggleFiguresHidden();
  };
  globalThis.window?.addEventListener("keydown", onKey);
  return () => globalThis.window?.removeEventListener("keydown", onKey);
}
