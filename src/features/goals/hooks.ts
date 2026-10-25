import { useQuery } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { listGoalLinks, listGoals } from "@/core/repo/goals";

export const goalKeys = { goals: ["goals"] as const, links: ["goalLinks"] as const };

export function useGoals() {
  const { db } = useDb();
  return useQuery({ queryKey: goalKeys.goals, queryFn: () => listGoals(db) });
}

export function useGoalLinks() {
  const { db } = useDb();
  return useQuery({ queryKey: goalKeys.links, queryFn: () => listGoalLinks(db) });
}
