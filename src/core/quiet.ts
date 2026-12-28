// Whether a write made of several steps is under way (an import being deleted, a decision and its line in the journal). The app
// does not lock itself in the middle of one: locking closes the data, and half of the write would be lost.

let under = 0;
const waiting = new Set<() => void>();

/** Marks a write under way until the function it returns is called (calling it again does nothing). */
export function writeUnderWay(): () => void {
  under += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    under -= 1;
    if (under > 0) return;
    for (const go of [...waiting]) go();
    waiting.clear();
  };
}

export const isQuiet = (): boolean => under === 0;

/** Resolves when no write is under way, or after `atMostMs`: a write that never ends must not keep the app unlocked. */
export function whenQuiet(atMostMs: number): Promise<void> {
  if (isQuiet()) return Promise.resolve();
  return new Promise((resolve) => {
    const go = () => {
      clearTimeout(timer);
      waiting.delete(go);
      resolve();
    };
    const timer = setTimeout(go, atMostMs);
    waiting.add(go);
  });
}
