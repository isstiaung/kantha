import { downloadDir, join } from "@tauri-apps/api/path";
import { open, save, type DialogFilter } from "@tauri-apps/plugin-dialog";
import { DEMO } from "@/demo/demo";
import { isTauri } from "./env";
import { browserPickFiles } from "./browser/browserFiles";

export interface PickFilesOptions {
  /** Allow selecting several files. Default `true`. */
  multiple?: boolean;
  /** Extensions without the dot, e.g. `["csv", "xlsx", "pdf"]`. Omit for any file. */
  extensions?: string[];
  title?: string;
  /** Directory the dialog opens in. */
  defaultPath?: string;
}

export interface PickSavePathOptions {
  /** Suggested file name, e.g. `backup.zip`. */
  defaultName?: string;
  /** Extensions without the dot; the first one is appended by the OS if the user omits it. */
  extensions?: string[];
  title?: string;
  /** Directory the dialog opens in. Defaults to the user's Downloads folder. */
  defaultDir?: string;
}

function toFilters(extensions: string[] | undefined): DialogFilter[] | undefined {
  if (!extensions || extensions.length === 0) return undefined;
  const cleaned = extensions.map((e) => e.replace(/^\./, "").toLowerCase());
  return [{ name: cleaned.map((e) => e.toUpperCase()).join(", "), extensions: cleaned }];
}

/** Open-file dialog. Resolves to `[]` when the user cancels. Paths are absolute. */
export async function pickFiles(options: PickFilesOptions = {}): Promise<string[]> {
  if (!isTauri()) return browserPickFiles(options);
  const common = {
    title: options.title,
    defaultPath: options.defaultPath,
    filters: toFilters(options.extensions),
    directory: false as const,
  };
  const result =
    options.multiple === false
      ? await open({ ...common, multiple: false })
      : await open({ ...common, multiple: true });
  if (result === null) return [];
  return Array.isArray(result) ? result : [result];
}

/** Save-file dialog. Resolves to the chosen absolute path, or `null` when cancelled. */
export async function pickSavePath(options: PickSavePathOptions = {}): Promise<string | null> {
  // the browser puts a download where its own settings say
  if (DEMO) return options.defaultName ?? null;
  if (!isTauri()) throw new Error("Saving files is not available in the browser preview");
  const dir = options.defaultDir ?? (await downloadDir().catch(() => undefined));
  let defaultPath = options.defaultName;
  if (dir !== undefined) {
    defaultPath = options.defaultName === undefined ? dir : await join(dir, options.defaultName);
  }
  return save({
    title: options.title,
    defaultPath,
    filters: toFilters(options.extensions),
  });
}

/** Choose a folder. Resolves to its absolute path, or `null` when cancelled. */
export async function pickFolder(options: { title?: string; defaultPath?: string } = {}): Promise<string | null> {
  if (!isTauri()) throw new Error("Choosing a folder is not available in the browser preview");
  const result = await open({ title: options.title, defaultPath: options.defaultPath, directory: true, multiple: false });
  return typeof result === "string" ? result : null;
}
