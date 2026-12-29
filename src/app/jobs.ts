// What the app is in the middle of: a rebuild, a restore, deleting all data, a backup, an import, an export. One at a
// time: each of them reads or replaces everything, and two at once gave a restore into a half-built rebuild, or a backup of one.
// Kept outside React, so it holds whatever page is drawn: the page asks before it starts, the layout keeps the page while one
// runs, and the app does not lock itself under it.
import { holdLock } from "@/platform/lockHold";
import { t } from "@/strings";
import { list } from "@/strings/format";
import type { Say } from "@/platform/progress";

let jobs: ReadonlyMap<string, string> = new Map();
const listeners = new Set<() => void>();
const releases = new Map<string, () => void>();
let nextId = 0;

/** What the job is at, for the window that shows it (JobProgress); null while it has nothing to say. `done` of `total` where its end is known. */
export interface JobStep {
  title: string;
  text: string;
  done?: number;
  total?: number;
}
let step: JobStep | null = null;
export const jobStep = (): JobStep | null => step;

function publish(next: ReadonlyMap<string, string>): void {
  jobs = next;
  for (const l of [...listeners]) l();
}

/** What is running, by id: the names as they are said. A new map whenever it changes, never changed in place. */
export const runningJobs = (): ReadonlyMap<string, string> => jobs;

export function watchJobs(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Marks `label` as running under `id`, or (null) as ended. For a page that keeps its own run (the import). */
export function noteJob(id: string, label: string | null): void {
  if ((jobs.get(id) ?? null) === label) return;
  const next = new Map(jobs);
  if (label === null) {
    next.delete(id);
    releases.get(id)?.();
    releases.delete(id);
  } else {
    next.set(id, label);
    if (!releases.has(id)) releases.set(id, holdLock());
  }
  publish(next);
}

/**
 * Runs `fn` as the one job of the app: refused, with nothing done, while another runs. It is marked before `fn` starts, so a
 * second click in the same moment is refused too, and unmarked whatever way `fn` ends. What `fn` says it is at is shown over the
 * page, under `title`.
 */
export async function runJob<T>(label: string, fn: (say: Say) => Promise<T>, title: string = label): Promise<T> {
  if (jobs.size > 0) throw new Error(t("app.running.another", { what: list([...jobs.values()]) }));
  const id = `job-${(nextId += 1)}`;
  noteJob(id, label);
  const show = (next: JobStep | null) => {
    if (!jobs.has(id)) return; // said after its end
    step = next;
    publish(jobs);
  };
  try {
    return await fn((text, done, total) => show(text === null ? null : { title, text, ...(total !== undefined ? { done: done ?? 0, total } : {}) }));
  } finally {
    step = null;
    noteJob(id, null);
  }
}
