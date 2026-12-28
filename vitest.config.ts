import { existsSync, readdirSync } from "node:fs";
import { defineConfig, type Plugin } from "vitest/config";
import { fileURLToPath, URL } from "node:url";

const src = fileURLToPath(new URL("./src", import.meta.url));

/** The add-ons this clone has (src/addons) go in before a test reads what they bring: each test file asks for them first. */
const addOnsFirst: Plugin = {
  name: "add-ons-first",
  enforce: "pre",
  transform: (code, id) => (id.startsWith(`${src}/`) && id.endsWith(".test.ts") ? { code: `import "@/addons"; ${code}`, map: null } : null),
};
const addOns = readdirSync(`${src}/addons`).some((name) => existsSync(`${src}/addons/${name}/index.ts`));

export default defineConfig({
  plugins: addOns ? [addOnsFirst] : [],
  resolve: {
    alias: { "@": src },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // The on-disk module cache keeps `import.meta.glob` expansions (src/platform/migrations.ts) from
    // before a new drizzle migration existed; the suite is small enough to do without it.
    fsModuleCache: false,
    // a few tests read the whole source tree or replay a whole setup: about a second alone, past the default 5 s when every
    // file runs at once on a busy machine
    testTimeout: 20000,
  },
});
