// The language the app is shown in, kept with the app's settings and applied before anything is drawn.

import type { Db } from "@/core/db/drizzle";
import { getSetting, setSetting } from "@/core/repo/settings";
import { DEFAULT_LOCALE, locales, setLocale } from "./index";

export const LOCALE_KEY = "app.locale";

/** Sets the language to the one kept, or English when none is kept or its catalog is not in this build. */
export async function loadLocale(db: Db): Promise<string> {
  const kept = await getSetting<string>(db, LOCALE_KEY);
  const code = typeof kept === "string" && locales().includes(kept) ? kept : DEFAULT_LOCALE;
  setLocale(code);
  return code;
}

/** Keeps the choice; texts already drawn stay as they are until the window is loaded again. */
export async function saveLocale(db: Db, code: string): Promise<void> {
  await setSetting(db, LOCALE_KEY, code);
}

/** A language's own name for itself ("हिन्दी"), or its code. */
export function localeName(code: string): string {
  try {
    return new Intl.DisplayNames([code], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}
