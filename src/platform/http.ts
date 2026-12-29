// HttpGet for the market layer. Inside Tauri the Rust client does the request (no CORS, hosts
// allow-listed in src-tauri/capabilities/default.json, and an add-on's in its sites.txt); in the browser preview we fall back to
// window.fetch, which most price hosts reject with CORS, so the error says so.

import type { HttpGet } from "@/core/market/http";
import { DEMO } from "@/demo/demo";
import { t } from "@/strings";
import { isTauri } from "./env";

/** A price request that has not finished in this long is stalled; it fails so the refresh can retry or move on instead of waiting forever. */
export const REQUEST_TIMEOUT_MS = 30_000;

export const httpGet: HttpGet = async (url, init) => {
  if (DEMO) throw new Error(t("demo.prices"));
  const headers = init?.headers ?? {};
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  if (isTauri()) {
    const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
    const res = await tauriFetch(url, { method: "GET", headers, connectTimeout: 20_000, signal });
    // the body is read here, under the same timeout, so a stalled download surfaces as an error too; kept as bytes so a
    // binary download (a PDF) survives, and decoded as text on demand
    const body = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, text: async () => new TextDecoder().decode(body), bytes: async () => body };
  }
  try {
    const res = await window.fetch(url, { method: "GET", headers, signal });
    const body = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, text: async () => new TextDecoder().decode(body), bytes: async () => body };
  } catch (e) {
    const host = new URL(url).host;
    const reason = e instanceof Error ? e.message : String(e);
    throw new Error(`${reason} (browser preview cannot reach ${host}: CORS blocks most price sources; run the Tauri app)`);
  }
};
