// Opens the app as it was packed and sees that it works: it starts, makes its database in its own data folder, and is still
// open a while later. Run on a computer that never had it: the release does, on each system, before it is published.
//   node scripts/opens.mjs <the program> <its data folder>
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

const [program, data] = process.argv.slice(2);
if (!program || !data) throw new Error("node scripts/opens.mjs <the program> <its data folder>");
const file = join(data, "finance.sqlite");
if (existsSync(file)) throw new Error(`${data} holds data already: this is only for a computer that never had the app`);

/** The tables the app has made so far. The page makes them, so they are there only when the window, the page and the database all work. */
const tables = () => {
  if (!existsSync(file)) return [];
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
    } finally {
      db.close();
    }
  } catch {
    return []; // the app is writing it just now
  }
};

const app = spawn(program, { stdio: "inherit" });
let ended = null;
app.on("error", (e) => (ended = e.message));
app.on("exit", (code, signal) => (ended ??= `it ended by itself (${code ?? signal})`));
try {
  const until = Date.now() + 90_000;
  while (!tables().includes("accounts") && !ended && Date.now() < until) await sleep(500);
  if (!ended) await sleep(10_000);
  if (ended) throw new Error(`Kantha did not stay open: ${ended}`);
  const made = tables();
  if (!made.includes("accounts")) throw new Error("Kantha opened but made no database in 90 seconds");
  console.log(`Kantha opened, made its database (${made.length} tables) and stayed open`);
} finally {
  app.kill();
}
