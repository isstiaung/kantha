// Makes the app's icons (src-tauri/icons) from the logo the app itself shows: node scripts/make-icons.mjs (macOS: uses iconutil).
// Up to 64 px the small drawing is used: one ring of stitch instead of three, which blur into the ground at that size.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ICONS = "src-tauri/icons";
const work = mkdtempSync(join(tmpdir(), "make-icons-"));
const icon = (drawing, out, sizes) => {
  // macOS leaves a margin round an icon's shape; the drawing in src/assets is cut to the shape
  const svg = join(work, `${drawing}.svg`);
  writeFileSync(svg, readFileSync(`src/assets/${drawing}.svg`, "utf8").replace('viewBox="98 98 828 828"', 'viewBox="0 0 1024 1024"'));
  execFileSync("npx", ["tauri", "icon", svg, "-o", out, ...(sizes ? ["-p", sizes.join(",")] : [])], { stdio: ["ignore", "ignore", "inherit"] });
};
try {
  const all = join(work, "all");
  const [large, small] = [join(work, "large"), join(work, "small")];
  icon("logo", all);
  icon("logo", large, [128, 256, 512, 1024]);
  icon("logo-small", small, [16, 30, 32, 44, 64]);
  for (const f of readdirSync(ICONS).filter((f) => /\.(png|ico)$/.test(f))) copyFileSync(join(all, f), join(ICONS, f));
  copyFileSync(join(small, "32x32.png"), join(ICONS, "32x32.png"));
  copyFileSync(join(small, "30x30.png"), join(ICONS, "Square30x30Logo.png"));
  copyFileSync(join(small, "44x44.png"), join(ICONS, "Square44x44Logo.png"));
  const set = join(work, "icon.iconset");
  mkdirSync(set);
  for (const [pt, scale] of [16, 32, 128, 256, 512].flatMap((pt) => [[pt, 1], [pt, 2]])) {
    const px = pt * scale;
    copyFileSync(join(px <= 64 ? small : large, `${px}x${px}.png`), join(set, `icon_${pt}x${pt}${scale === 2 ? "@2x" : ""}.png`));
  }
  execFileSync("iconutil", ["-c", "icns", set, "-o", join(ICONS, "icon.icns")]);
} finally {
  rmSync(work, { recursive: true, force: true });
}
