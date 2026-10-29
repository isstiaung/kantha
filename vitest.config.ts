import { defineConfig } from "vitest/config";
import { fileURLToPath, URL } from "node:url";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // The on-disk module cache keeps `import.meta.glob` expansions (src/platform/migrations.ts) from
    // before a new drizzle migration existed; the suite is small enough to do without it.
    fsModuleCache: false,
  },
});
