import { describe, expect, it } from "vitest";
import { loadMigrations } from "./migrations";

describe("loadMigrations", () => {
  it("returns every journal entry with its SQL, in journal order", () => {
    const migrations = loadMigrations();
    expect(migrations.length).toBeGreaterThan(0);
    expect(migrations[0]?.tag).toBe("0000_initial");
    expect(migrations[0]?.sql).toMatch(/CREATE TABLE/i);
    for (const m of migrations) {
      expect(m.sql.trim()).not.toBe("");
    }
    const tags = migrations.map((m) => m.tag);
    expect(tags).toEqual([...tags].sort());
  });
});
