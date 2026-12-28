// What the folder import's screen is doing, as one value: reading a folder, showing its plan, or importing it. A plan is
// imported only as it is shown: not while a line of it is being planned again, nor after a choice it does not have in it yet, and nothing replaces it while it runs. A reading
// has a number, and a plan keeps the number of the reading it came from, so what arrives late from another is left out.

import type { FolderPlan, LineRunState } from "@/core/importers/folder";

export interface LineProgress {
  state: LineRunState;
  text: string;
}

interface Folder {
  /** The reading this belongs to. */
  id: number;
  /** The folder or files chosen (null: the statements folder): what "Read again" reads. */
  source: string[] | null;
  root: string | null;
  error: unknown;
}

interface Shown extends Folder {
  plan: FolderPlan;
  /** What importing did with each line, by line id, until the line is planned again. */
  progress: Record<string, LineProgress>;
  /** Files were dropped, or a folder chosen, while the plan could not be replaced: they were left alone, and the screen says so. */
  refused: boolean;
  /** Paths of files with a saved choice the plan does not have in it yet: planning them again failed. Nothing is imported till it has. */
  unplanned: readonly string[];
}

export type FolderScreen =
  | (Folder & { at: "reading"; note: string | null })
  /** The folder could not be read. */
  | (Folder & { at: "unread" })
  /** `replanning`: a choice of the user's is being saved and its files planned again. */
  | (Shown & { at: "planned"; replanning: boolean })
  | (Shown & { at: "running" })
  /** `problems`: what the run did not finish, said apart from what it did. */
  | (Shown & { at: "ran"; summary: string; problems: readonly string[] });

export type FolderEvent =
  | { type: "read"; id: number; source: string[] | null }
  | { type: "found"; id: number; root: string }
  | { type: "note"; id: number; text: string | null }
  | { type: "planned"; id: number; plan: FolderPlan }
  | { type: "readFailed"; id: number; error: unknown }
  | { type: "replan" }
  /** The choice could not be saved: the plan stands as it was. */
  | { type: "choiceFailed"; id: number; error: unknown }
  /** The files in `paths` were planned again. */
  | { type: "replanned"; id: number; plan: FolderPlan; paths: ReadonlySet<string> }
  /** The choice is saved, and the files in `paths` could not be planned again. */
  | { type: "replanFailed"; id: number; error: unknown; paths: ReadonlySet<string> }
  | { type: "run" }
  /** Files dropped, or a folder chosen, that could not be read now. */
  | { type: "refused" }
  | { type: "line"; id: number; line: string; progress: LineProgress }
  | { type: "ran"; id: number; summary: string; problems: readonly string[]; imported: string; nothingNew: string }
  | { type: "runFailed"; id: number; error: unknown }
  | { type: "failed"; error: unknown };

export const nothingRead = (source: string[] | null): FolderScreen => ({ at: "reading", id: 0, source, root: null, error: null, note: null });

/** Saving a choice and planning its files again, or importing: the plan must not be changed or replaced under it. */
export const isBusy = (s: FolderScreen): boolean => s.at === "running" || (s.at === "planned" && s.replanning);
export const canRead = (s: FolderScreen): boolean => !isBusy(s);
/** A line's account, reader or download can be chosen. */
export const canChoose = (s: FolderScreen): boolean => (s.at === "planned" || s.at === "ran") && !isBusy(s);
export const canRun = (s: FolderScreen): boolean => canChoose(s) && "plan" in s && s.unplanned.length === 0 && s.plan.lines.some((l) => l.status === "new");

export function folderScreen(s: FolderScreen, e: FolderEvent): FolderScreen {
  switch (e.type) {
    case "read":
      return canRead(s) ? { at: "reading", id: e.id, source: e.source, root: null, error: null, note: null } : s;
    case "found":
      return s.at === "reading" && s.id === e.id ? { ...s, root: e.root } : s;
    case "note":
      return s.at === "reading" && s.id === e.id ? { ...s, note: e.text } : s;
    case "planned":
      return s.at === "reading" && s.id === e.id ? { at: "planned", id: s.id, source: s.source, root: s.root, error: s.error, plan: e.plan, progress: {}, refused: false, unplanned: [], replanning: false } : s;
    case "readFailed":
      return s.at === "reading" && s.id === e.id ? { at: "unread", id: s.id, source: s.source, root: s.root, error: e.error } : s;
    case "replan":
      return canChoose(s) && "plan" in s ? { at: "planned", id: s.id, source: s.source, root: s.root, error: null, plan: s.plan, progress: s.progress, refused: false, unplanned: s.unplanned, replanning: true } : s;
    case "replanned": {
      if (s.at !== "planned" || !s.replanning || s.id !== e.id) return s;
      // what an earlier run said of a file planned again is not about its new lines
      const again = new Set([...s.plan.lines, ...e.plan.lines].filter((l) => e.paths.has(l.file.path)).map((l) => l.id));
      return { ...s, replanning: false, plan: e.plan, unplanned: s.unplanned.filter((p) => !e.paths.has(p)), progress: Object.fromEntries(Object.entries(s.progress).filter(([id]) => !again.has(id))) };
    }
    case "choiceFailed":
      return s.at === "planned" && s.replanning && s.id === e.id ? { ...s, replanning: false, error: e.error } : s;
    case "replanFailed":
      return s.at === "planned" && s.replanning && s.id === e.id ? { ...s, replanning: false, error: e.error, unplanned: [...new Set([...s.unplanned, ...e.paths])] } : s;
    case "run":
      return canRun(s) && "plan" in s ? { at: "running", id: s.id, source: s.source, root: s.root, error: null, plan: s.plan, progress: s.progress, refused: false, unplanned: [] } : s;
    case "refused":
      return "plan" in s && isBusy(s) ? { ...s, refused: true } : s;
    case "line":
      return s.at === "running" && s.id === e.id ? { ...s, progress: { ...s.progress, [e.line]: e.progress } } : s;
    case "ran": {
      if (s.at !== "running" || s.id !== e.id) return s;
      // the plan on screen follows what the run did: a line that went in is no longer one to import
      const lines = s.plan.lines.map((l) => {
        const did = l.status === "new" ? s.progress[l.id]?.state : undefined;
        if (did === "done") return { ...l, status: "imported" as const, detail: e.imported };
        if (did === "skipped") return { ...l, status: "nothing_new" as const, detail: e.nothingNew };
        return l;
      });
      return { at: "ran", id: s.id, source: s.source, root: s.root, error: null, plan: { files: s.plan.files, lines }, progress: s.progress, refused: s.refused, unplanned: [], summary: e.summary, problems: e.problems };
    }
    case "runFailed":
      return s.at === "running" && s.id === e.id ? { at: "planned", id: s.id, source: s.source, root: s.root, error: e.error, plan: s.plan, progress: s.progress, refused: s.refused, unplanned: [], replanning: false } : s;
    case "failed":
      return { ...s, error: e.error };
  }
}
