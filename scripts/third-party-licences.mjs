// Writes the licence texts of the libraries that end up inside a build:
//   node scripts/third-party-licences.mjs <out.txt> [--web-only] [--target <rust target>]...
// Needs `npm ci`; without --web-only also cargo. Stops if a library says no licence at all.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const args = process.argv.slice(2);
const out = args[0];
if (!out || out.startsWith("--")) throw new Error("Say which file to write.");
const targets = args.flatMap((a, i) => (a === "--target" ? [args[i + 1]] : []));

const LICENCE_FILE = /^(licen[cs]e|copying|copyright|notice|unlicense)([._-].*)?$/i;
const SOURCE = /\.(rs|js|mjs|cjs|ts|json|toml|c|h|py|sh)$/i;

/** The licence files of a library: its own, and those of the code it carries in folders below. */
function texts(dir, depth = 2) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isFile() && LICENCE_FILE.test(e.name) && !SOURCE.test(e.name)) return [path];
    if (!e.isDirectory() || e.name === "node_modules") return [];
    // a folder of licences is read whole, whatever its files are called
    if (/^licen[cs]es$/i.test(e.name)) return readdirSync(path, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(path, f.name));
    return depth > 0 ? texts(path, depth - 1) : [];
  });
}

/** Code a library carries inside its own files, where no licence file shows it. */
const CARRIES = { unpdf: "contains pdf.js, Copyright Mozilla Foundation, Apache-2.0, https://github.com/mozilla/pdf.js" };

const libraries = [];
const lock = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
for (const [path, p] of Object.entries(lock)) {
  // Tailwind is a build tool, but its base styles are in the built page
  if (path === "" || (p.dev && path !== "node_modules/tailwindcss") || !existsSync(join(path, "package.json"))) continue;
  const own = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
  libraries.push({ name: own.name, version: own.version, licence: own.license ?? p.license, dir: path });
}
if (!args.includes("--web-only")) {
  const filter = targets.flatMap((t) => ["--filter-platform", t]);
  const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", "--manifest-path", "src-tauri/Cargo.toml", ...filter], { encoding: "utf8", maxBuffer: 1 << 28 }));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const inApp = new Set();
  const walk = (id) => {
    if (inApp.has(id)) return;
    inApp.add(id);
    // what only builds or tests the app is not in it, except C code a build step compiles in (the "-src" crates)
    for (const d of nodes.get(id).deps) if (d.dep_kinds.some((k) => k.kind === null) || /[-_]src$/.test(d.name)) walk(d.pkg);
  };
  walk(meta.resolve.root);
  for (const p of meta.packages) {
    if (p.id === meta.resolve.root || !inApp.has(p.id)) continue;
    libraries.push({ name: p.name, version: p.version, licence: p.license ?? (p.license_file && `see ${p.license_file}`), dir: dirname(p.manifest_path), home: p.repository });
  }
}

// Rust's own library is in every Rust program; its licences come with the compiler, as one page
let rust = "";
if (!args.includes("--web-only")) {
  const run = (...a) => execFileSync("rustc", a, { encoding: "utf8" }).trim();
  const page = join(run("--print", "sysroot"), "share/doc/rust/COPYRIGHT-library.html");
  rust = `The Rust standard library, ${run("--version")}\n\n${readFileSync(page, "utf8").replace(/<(style|script|head)[\s\S]*?<\/\1>|<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

const none = libraries.filter((l) => !l.licence && texts(l.dir).length === 0);
if (none.length > 0) throw new Error(`No licence found for ${none.map((l) => l.name).join(", ")}`);

// the same text is printed once, under every library that has it
const byText = new Map();
const line = (l) => `${l.name} ${l.version} (${l.licence ?? "see below"})${CARRIES[l.name] ? `, ${CARRIES[l.name]}` : ""}`;
for (const l of libraries) {
  const files = texts(l.dir);
  if (files.length === 0) {
    const key = `The library carries no licence text; it states: ${l.licence}.`;
    byText.set(key, [...(byText.get(key) ?? []), line(l) + (l.home ? `, ${l.home}` : "")]);
  }
  for (const f of files) {
    const text = readFileSync(f, "utf8").replace(/\r\n/g, "\n").trim();
    const inner = dirname(relative(l.dir, f));
    if (text) byText.set(text, [...(byText.get(text) ?? []), line(l) + (inner === "." ? "" : `, ${inner}`)]);
  }
}
const rule = "=".repeat(80);
const parts = [...byText].map(([text, names]) => `${rule}\n${[...new Set(names)].sort().join("\n")}\n${rule}\n\n${text}\n`);
writeFileSync(out, `Kantha is under the MIT licence. It contains the libraries below, each under its own licence.\n\n${parts.join("\n")}${rust && `\n${rule}\n${rust}`}`);
console.log(`${libraries.length} libraries, ${byText.size} different texts`);
