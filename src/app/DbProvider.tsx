import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { today } from "@/core/model/dates";
import { addOnProblems } from "@/addons/install";
import { createDb, type Db } from "@/core/db/drizzle";
import type { Executor } from "@/core/db/executor";
import { runMigrations } from "@/core/db/migrate";
import { runMaintenance } from "@/core/maintenance";
import { AddOnMissing, unknownKinds } from "@/core/model/known";
import { setStoredFileReader } from "@/core/importers/recorded";
import { readBytes } from "@/platform/fs";
import { tauriExecutor } from "@/platform/tauriExecutor";
import { loadMigrations } from "@/platform/migrations";
import { isTauri } from "@/platform/env";
import { t } from "@/strings";
import { loadLocale } from "@/strings/locale";

interface DbContextValue {
  db: Db;
  exec: Executor;
}

const DbContext = createContext<DbContextValue | null>(null);

type State = { status: "loading" } | { status: "ready"; value: DbContextValue } | { status: "error"; error: string } | { status: "addOnMissing"; error: string } | { status: "addOnBroken"; error: string };

/** An add-on of this copy could not be put in: its message says which, and why. */
class AddOnBroken extends Error {}

/**
 * Data that was just opened, or just restored from a backup made by an older version: its language, then the one-off
 * maintenance its rules still need; nothing to do on a fresh database.
 */
export async function bringForward(db: Db): Promise<void> {
  // the language first: what maintenance reports is text too
  await loadLocale(db);
  const ran = await runMaintenance(db);
  if (ran.length > 0) console.info(`maintenance ran: ${ran.join(", ")}`);
}

/**
 * Opening + migrating happens once per page load. React StrictMode mounts the provider twice in
 * development; without this the two mounts raced each other through the migrations and the loser
 * reported "duplicate column" on the first launch after any schema change.
 */
let openOnce: Promise<DbContextValue> | null = null;
function openDatabase(): Promise<DbContextValue> {
  openOnce ??= (async () => {
    if (addOnProblems.length > 0) throw new AddOnBroken(addOnProblems.join("\n"));
    const exec = isTauri() ? tauriExecutor : await (await import("@/platform/browser/browserExecutor")).createBrowserExecutor();
    // first of all: data made with an add-on this copy does not have is not changed in any way, its tables included
    const unknown = await unknownKinds(exec);
    if (unknown.length > 0) throw new AddOnMissing(unknown);
    await runMigrations(exec, loadMigrations());
    const db = createDb(exec);
    // maintenance reads each import's kept copy once to record what it covers (importers/recorded.ts)
    if (isTauri()) setStoredFileReader(readBytes);
    await bringForward(db);
    // the browser preview on the dev server only: the sample data its address asks for (?data=worst)
    if (import.meta.env.DEV && !isTauri()) await (await import("@/dev/sampleData")).loadSampleData(db);
    // the online demo: made-up data up to today, on every load
    if (import.meta.env.MODE === "demo") await (await import("@/dev/seed")).seedDemo(db, today());
    return { db, exec };
  })().catch((e: unknown) => {
    openOnce = null; // let a reload (or the next mount) try again
    throw e;
  });
  return openOnce;
}

export function DbProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    openDatabase().then(
      (value) => {
        if (!cancelled) setState({ status: "ready", value });
      },
      (e: unknown) => {
        if (!cancelled) setState({ status: e instanceof AddOnMissing ? "addOnMissing" : e instanceof AddOnBroken ? "addOnBroken" : "error", error: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  if (state.status === "loading") {
    return <div className="flex h-full items-center justify-center text-sm text-neutral-500">{t("app.data.opening")}</div>;
  }
  if (state.status === "addOnMissing" || state.status === "addOnBroken") {
    const missing = state.status === "addOnMissing";
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
        <div className="text-lg font-semibold">{t(missing ? "app.addOn.title" : "app.addOn.broken")}</div>
        <p className="max-w-xl whitespace-pre-wrap text-sm">{state.error}</p>
        <p className="max-w-xl text-xs text-neutral-500">{t(missing ? "app.addOn.hint" : "app.addOn.brokenHint")}</p>
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
        <div className="text-lg font-semibold">{t("app.data.openFailed")}</div>
        <pre className="max-w-xl whitespace-pre-wrap text-left text-xs text-red-600">{state.error}</pre>
        <p className="text-xs text-neutral-500">{t("app.data.openHint")}</p>
      </div>
    );
  }
  return <DbContext.Provider value={state.value}>{children}</DbContext.Provider>;
}

export function useDb(): DbContextValue {
  const v = useContext(DbContext);
  if (!v) throw new Error("useDb outside DbProvider");
  return v;
}
