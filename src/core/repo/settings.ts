import { eq } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { settings } from "@/core/db/schema";
import { nowIso } from "@/core/model/dates";

export interface AppSettings {
  baseCurrency: string;
  esopVestedInNetWorth: boolean;
  staleDays: number;
  benchmarks: string[];
  /** After each import the app runs Transfers' Confirm all and Create all and adds the found deposits its values fill. */
  autoAfterImport: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  baseCurrency: "INR",
  esopVestedInNetWorth: true,
  staleDays: 7,
  benchmarks: ["^NSEI", "^GSPC"],
  autoAfterImport: true,
};

export async function getSetting<T>(db: Db, key: string): Promise<T | undefined> {
  const row = await db.query.settings.findFirst({ where: eq(settings.key, key) });
  return row?.value as T | undefined;
}

export async function setSetting(db: Db, key: string, value: unknown): Promise<void> {
  await db
    .insert(settings)
    .values({ key, value, updatedAt: nowIso() })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: nowIso() } });
}

export async function getAppSettings(db: Db): Promise<AppSettings> {
  const stored = (await getSetting<Partial<AppSettings>>(db, "app")) ?? {};
  return { ...DEFAULT_SETTINGS, ...stored };
}

export async function saveAppSettings(db: Db, patch: Partial<AppSettings>): Promise<AppSettings> {
  const next = { ...(await getAppSettings(db)), ...patch };
  await setSetting(db, "app", next);
  return next;
}
