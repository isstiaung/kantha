import { asc, eq } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { goalLinks, goals, type Goal, type GoalLink } from "@/core/db/schema";
import { t } from "@/strings";

// schema.ts exports no insert types for goals; derive them here.
type NewGoal = typeof goals.$inferInsert;
type NewGoalLink = typeof goalLinks.$inferInsert;

export async function deleteGoalLinksByAccount(db: Db, accountId: string): Promise<void> {
  await db.delete(goalLinks).where(eq(goalLinks.accountId, accountId));
}
import { nowIso } from "@/core/model/dates";
import { newId } from "./ids";

export type GoalInput = Omit<NewGoal, "id" | "createdAt">;
export type GoalLinkInput = Omit<NewGoalLink, "id">;

export async function listGoals(db: Db): Promise<Goal[]> {
  return db.select().from(goals).orderBy(asc(goals.targetDate), asc(goals.name));
}

export async function getGoal(db: Db, id: string): Promise<Goal | undefined> {
  return db.query.goals.findFirst({ where: eq(goals.id, id) });
}

export async function createGoal(db: Db, input: GoalInput): Promise<Goal> {
  const row: NewGoal = { ...input, id: newId(), createdAt: nowIso() };
  await db.insert(goals).values(row);
  return (await getGoal(db, row.id))!;
}

export async function updateGoal(db: Db, id: string, patch: Partial<GoalInput>): Promise<Goal> {
  await db.update(goals).set(patch).where(eq(goals.id, id));
  return (await getGoal(db, id))!;
}

/** Removes the goal and its links. */
export async function deleteGoal(db: Db, id: string): Promise<void> {
  await db.delete(goalLinks).where(eq(goalLinks.goalId, id));
  await db.delete(goals).where(eq(goals.id, id));
}

export async function listGoalLinks(db: Db, goalId?: string): Promise<GoalLink[]> {
  if (goalId) return db.select().from(goalLinks).where(eq(goalLinks.goalId, goalId));
  return db.select().from(goalLinks);
}

export async function addGoalLink(db: Db, input: GoalLinkInput): Promise<GoalLink> {
  if (!input.accountId && !input.instrumentId) throw new Error(t("core.errors.goalLinkNeedsTarget"));
  const id = newId();
  await db.insert(goalLinks).values({ ...input, id });
  return (await db.query.goalLinks.findFirst({ where: eq(goalLinks.id, id) }))!;
}

export async function updateGoalLink(db: Db, id: string, patch: Partial<GoalLinkInput>): Promise<GoalLink> {
  await db.update(goalLinks).set(patch).where(eq(goalLinks.id, id));
  return (await db.query.goalLinks.findFirst({ where: eq(goalLinks.id, id) }))!;
}

export async function deleteGoalLink(db: Db, id: string): Promise<void> {
  await db.delete(goalLinks).where(eq(goalLinks.id, id));
}
