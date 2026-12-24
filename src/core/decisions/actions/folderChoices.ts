// The folder import's questions the user answers: how a file is read, when the reader that claims it only guesses from
// its column names, and which of two downloads of one period is kept when each has rows the other lacks.
// Like `import.assign` (the account a file goes into), they change no data of their own: the folder plan reads the latest
// answer for each file from the journal, so a replayed run (Start over) reads the folder as the user did.

import type { Db } from "@/core/db/drizzle";
import { wordList } from "@/core/model/labels";
import * as repo from "@/core/repo";
import { asWritten, t } from "@/strings";
import type { PresetRef } from "../refs";
import { defineAction, noAccounts } from "../registry";

/** How a file is read: a built-in column layout (by its id), or a column mapping the user saved (by its name). */
export type ReaderChoice = { kind: "preset"; id: string } | { kind: "saved"; preset: PresetRef };

type ImportReader = { sha256: string; filename: string; reader: ReaderChoice; label: string };

/**
 * The reader of one file, chosen by the user in the folder plan: the guessed layout confirmed, another built-in layout, or a
 * saved column mapping. Keyed by the file's SHA-256.
 */
export const importReader = defineAction({
  kind: "import.reader",
  accounts: noAccounts,
  apply: async (_db, _p: ImportReader): Promise<void> => undefined,
  describe: (p) => t("core.decisions.importReader", { file: asWritten(p.filename), reader: p.label }),
});

type ImportPick = {
  /** The download kept for the period. */
  chosen: { sha256: string; filename: string };
  /** The other downloads of the same period it was chosen over. */
  others: { sha256: string; filename: string }[];
  period: { from: string; to: string; scope?: string };
};

/**
 * Of two (or more) downloads of one report's period, each with rows the others lack, the one to keep: the rest are
 * not imported, and an import of one of them is replaced by it. Keyed by the files' SHA-256.
 */
export const importPick = defineAction({
  kind: "import.pick",
  accounts: noAccounts,
  apply: async (_db, _p: ImportPick): Promise<void> => undefined,
  describe: (p) => t("core.decisions.importPick", { file: asWritten(p.chosen.filename), from: p.period.from, to: p.period.to, others: wordList(p.others.map((o) => o.filename)) }),
});

/** The latest reader the user chose for each file (by SHA-256). */
export async function savedReaders(db: Db): Promise<Map<string, ReaderChoice>> {
  const out = new Map<string, ReaderChoice>();
  for (const d of await repo.listDecisions(db)) {
    if (d.kind !== "import.reader") continue;
    const p = d.payload as Partial<ImportReader>;
    if (typeof p.sha256 !== "string" || !p.reader) continue;
    out.set(p.sha256, p.reader);
  }
  return out;
}

/**
 * The download the user kept among these files, by the latest pick naming the file and every rival: its SHA-256, or null when
 * none was made.
 */
export async function pickedDownload(db: Db, sha256: string, rivals: readonly string[]): Promise<string | null> {
  let chosen: string | null = null;
  for (const d of await repo.listDecisions(db)) {
    if (d.kind !== "import.pick") continue;
    const p = d.payload as Partial<ImportPick>;
    if (!p.chosen || !Array.isArray(p.others)) continue;
    const named = new Set([p.chosen.sha256, ...p.others.map((o) => o.sha256)]);
    if (named.has(sha256) && rivals.every((r) => named.has(r))) chosen = p.chosen.sha256;
  }
  return chosen;
}
