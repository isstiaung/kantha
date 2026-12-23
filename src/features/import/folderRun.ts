// The platform side of a folder import: where its files come from and where an imported file's copy is kept. The plan and the
// run are core (src/core/importers/folder.ts).
import { today } from "@/core/model/dates";
import { placeUnder } from "@/core/importers/folder";
import type { StatementFileInput } from "@/core/importers/statementImport";
import { ensureImportsDir, fileDay, filesUnder, readBytes, statementsDir, writeBytes } from "@/platform";
import { t } from "@/strings";

/** The statements folder's files (Documents/statements), or those under the paths given (a folder chosen, files dropped). */
export async function folderEntries(paths?: readonly string[]): Promise<{ root: string; entries: { path: string; relPath: string }[] }> {
  // statementsDir falls back to Documents when there is no statements folder: never read all of Documents
  const roots = paths && paths.length > 0 ? [...paths] : [await statementsDir()].filter((d): d is string => d !== undefined && /[\\/]statements$/.test(d));
  if (roots.length === 0) throw new Error(t("imports.folder.noStatementsFolder"));
  const entries = await filesUnder(roots);
  // a folder chosen inside the statements folder: its files keep the place they have from the statements folder
  // ("banks/jupiter/2024.xlsx", not "2024.xlsx"), so a file reads the same whichever folder was opened
  const inside = roots.length === 1 && paths && paths.length > 0 ? placeUnder(await statementsDir(), roots[0]!) : null;
  return { root: roots.length === 1 ? roots[0]! : t("imports.count.items", { count: roots.length }), entries: inside ? entries.map((e) => ({ path: e.path, relPath: `${inside}/${e.relPath}` })) : entries };
}

/** Keeps a copy of an imported file with its import, as the Import page does: `imports/<day>/<sha>-<name>`. */
export async function archiveStatement(file: StatementFileInput): Promise<string> {
  const dir = await ensureImportsDir();
  const path = `${dir}/${today()}/${file.sha256.slice(0, 12)}-${file.filename}`;
  await writeBytes(path, file.bytes);
  return path;
}

export { fileDay, readBytes };
