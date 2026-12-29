// Which version of the app is the latest one published. It asks and compares only: the app downloads and installs nothing.
import type { HttpGet } from "@/core/market/http";

/** The app's own repository. Every address here is built from it, never taken from what a server answered. */
const REPO = "isstiaung/kantha";

/** The latest published release: GitHub leaves drafts and pre-releases out. The only address on GitHub the app may ask (src-tauri/capabilities/default.json). */
export const LATEST_RELEASE_URL = `https://api.github.com/repos/${REPO}/releases/latest`;

const TAG = /^v((?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5}))$/;

/** "1.2.3" of the tag "v1.2.3"; null for anything else. */
export function versionOfTag(tag: unknown): string | null {
  return typeof tag === "string" ? (TAG.exec(tag)?.[1] ?? null) : null;
}

/** Whether version `a` is later than `b`, by their numbers. False when either is not a version. */
export function isNewer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => versionOfTag(`v${v}`)?.split(".").map(Number));
  if (!x || !y) return false;
  const at = x.findIndex((n, i) => n !== y[i]);
  return at >= 0 && x[at]! > y[at]!;
}

/** The page that says what is new in a version and has its downloads. */
export function releasePage(version: string): string {
  if (versionOfTag(`v${version}`) === null) throw new Error(`not a version: ${version}`);
  return `https://github.com/${REPO}/releases/tag/v${version}`;
}

/** GitHub was reached, or something in its place was, and what came back does not say which version is the latest. */
export class UnexpectedAnswer extends Error {}

// GitHub refuses a request that names no program. The name is all it is told: not the version, nor anything of the person's.
const HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "Kantha" };

/** The latest published version; null when there is none (nothing published yet, or a tag that is not a version). */
export async function latestVersion(http: HttpGet): Promise<string | null> {
  const res = await http(LATEST_RELEASE_URL, { headers: HEADERS });
  if (res.status === 404) return null;
  if (res.status !== 200) throw new UnexpectedAnswer(`status ${res.status}`);
  const body = await res.text();
  let tag: unknown;
  try {
    tag = (JSON.parse(body) as { tag_name?: unknown } | null)?.tag_name;
  } catch {
    throw new UnexpectedAnswer("not JSON");
  }
  if (typeof tag !== "string") throw new UnexpectedAnswer("no tag");
  return versionOfTag(tag);
}
