// The add-ons this copy of the app is built with: those that ship with it (shipped.ts), then every other folder beside this file
// that holds one. The app as published has none of the others, and a build of the online demo leaves them out (vite.config.ts).
// Imported first by main.tsx, and by every test (vitest.config.ts), so each is in place before anything reads the lists it fills.

import "./shipped";
import type { AddOn } from "./types";
import { addOnProblems, installFolder } from "./install";

const found: Record<string, { ADD_ON?: AddOn }> = import.meta.glob<{ ADD_ON?: AddOn }>(["./*/index.ts", "./*/index.tsx"], { eager: true });

for (const [path, { ADD_ON }] of Object.entries(found)) installFolder(path.split("/")[1]!, ADD_ON);
// the app says so on its first page (DbProvider); a test has no page
if (import.meta.env.MODE === "test" && addOnProblems.length > 0) throw new Error(addOnProblems.join("\n"));
