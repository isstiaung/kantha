import { dirname, join } from "@tauri-apps/api/path";
import { exists, mkdir, readDir, readFile, remove, stat, writeFile } from "@tauri-apps/plugin-fs";
import { isTauri } from "./env";
import { browserReadBytes, browserWriteBytes } from "./browser/browserFiles";

/** Read a whole file. `path` is absolute. */
export async function readBytes(path: string): Promise<Uint8Array> {
  if (!isTauri()) return browserReadBytes(path);
  return readFile(path);
}

/**
 * The file's own date on disk (its last change, else its creation) as a calendar day where the user is, `YYYY-MM-DD`: the day
 * the statement was downloaded, which its import records. Null where it cannot be read (and in the browser build).
 */
export async function fileDay(path: string): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const info = await stat(path);
    const t = info.mtime ?? info.birthtime;
    if (!t || Number.isNaN(t.getTime())) return null;
    return `${String(t.getFullYear()).padStart(4, "0")}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  } catch {
    return null;
  }
}

/** Write (create or overwrite) a whole file, creating parent directories. `path` is absolute. */
export async function writeBytes(path: string, bytes: Uint8Array): Promise<void> {
  if (!isTauri()) return browserWriteBytes(path, bytes);
  // A path chosen in a save dialog is allowed as a file only; probing its parent directory is
  // forbidden outside the fs scope, and unnecessary because the directory exists.
  try {
    const dir = await dirname(path);
    if (!(await exists(dir))) await mkdir(dir, { recursive: true });
  } catch {
    // fall through: the write itself reports a real problem
  }
  await writeFile(path, bytes);
}

/** Delete everything inside `dir` (the directory itself stays). A missing directory is fine. Returns how many entries went. */
export async function clearDir(dir: string): Promise<number> {
  if (!isTauri()) return 0;
  if (!(await exists(dir))) return 0;
  let n = 0;
  for (const entry of await readDir(dir)) {
    await remove(await join(dir, entry.name), { recursive: true });
    n += 1;
  }
  return n;
}

/**
 * All regular files under `dir`, as `/`-separated paths relative to `dir`, sorted.
 * Symlinks are skipped. A missing directory yields `[]`.
 */
export async function listDirRecursive(dir: string): Promise<string[]> {
  if (!isTauri()) return [];
  if (!(await exists(dir))) return [];
  const out: string[] = [];
  const walk = async (abs: string, rel: string): Promise<void> => {
    for (const entry of await readDir(abs)) {
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory) {
        await walk(await join(abs, entry.name), childRel);
      } else if (entry.isFile) {
        out.push(childRel);
      }
    }
  };
  await walk(dir, "");
  return out.sort();
}

/**
 * The files under each path, as a folder import reads them: a folder's files recursively (relative paths start at the folder's
 * own name), a file as itself. Absolute paths; sorted.
 */
export async function filesUnder(paths: readonly string[]): Promise<{ path: string; relPath: string }[]> {
  if (!isTauri()) return [];
  const out: { path: string; relPath: string }[] = [];
  for (const p of paths) {
    const name = p.split(/[\\/]/).filter(Boolean).pop() ?? p;
    if ((await stat(p)).isDirectory) {
      for (const rel of await listDirRecursive(p)) out.push({ path: await join(p, rel), relPath: paths.length === 1 ? rel : `${name}/${rel}` });
    } else out.push({ path: p, relPath: name });
  }
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}
