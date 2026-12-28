// What must not be cut short by the app locking itself: an import or a rebuild in progress, a backup, a restore,
// setting or removing the password. Each holds the lock off while it runs; the idle timer waits for the last of them to end,
// and "Lock" says to wait. Locking closes the data and loads the window again, which would leave a restore half done.

let holds = 0;

/** Holds the lock off until the function it returns is called (calling it again does nothing). */
export function holdLock(): () => void {
  holds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
  };
}

/** Whether anything is holding the lock off right now. */
export const lockHeld = (): boolean => holds > 0;

/** Runs `fn` with the lock held off, whatever way it ends. */
export async function withLockHeld<T>(fn: () => Promise<T>): Promise<T> {
  const release = holdLock();
  try {
    return await fn();
  } finally {
    release();
  }
}
