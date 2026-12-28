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
  /**
   * App lock: the minutes with no pointer or key after which the app locks itself while a password is set; 0 is never.
   * It means nothing while no password is set.
   */
  lockAfterMinutes: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  baseCurrency: "INR",
  esopVestedInNetWorth: true,
  staleDays: 7,
  benchmarks: ["^NSEI", "^GSPC"],
  autoAfterImport: true,
  lockAfterMinutes: 15,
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

export async function deleteSetting(db: Db, key: string): Promise<void> {
  await db.delete(settings).where(eq(settings.key, key));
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
