import { useQuery } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { listTargets } from "@/core/repo/targets";

export const targetKeys = { all: ["targets"] as const };

export function useTargets() {
  const { db } = useDb();
  return useQuery({ queryKey: targetKeys.all, queryFn: () => listTargets(db) });
}
