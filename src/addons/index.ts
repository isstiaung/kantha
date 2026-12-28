// The add-ons this copy of the app is built with: every folder beside this file that holds one (none in the app as published, and
// none in a build of the online demo: vite.config.ts leaves this file out of it).
// Imported first by main.tsx, and by every test of a clone that has one (vitest.config.ts), so each is in place before anything reads the lists it fills.

import type { AddOn } from "./types";
import { installAddOn } from "./install";

const found: Record<string, { ADD_ON?: AddOn }> = import.meta.glob<{ ADD_ON?: AddOn }>("./*/index.ts", { eager: true });

for (const { ADD_ON } of Object.values(found)) if (ADD_ON) installAddOn(ADD_ON);
