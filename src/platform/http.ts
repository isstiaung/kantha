// HttpGet for the market layer. Inside Tauri the Rust client does the request (no CORS, hosts
// allow-listed in src-tauri/capabilities/default.json); in the browser preview we fall back to
// window.fetch, which most price hosts reject with CORS, so the error says so.

import type { HttpGet } from "@/core/market/http";
import { isTauri } from "./env";

export const httpGet: HttpGet = async (url, init) => {
  const headers = init?.headers ?? {};
  if (isTauri()) {
    const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
    return tauriFetch(url, { method: "GET", headers, connectTimeout: 20_000 });
  }
  try {
    return await window.fetch(url, { method: "GET", headers });
  } catch (e) {
    const host = new URL(url).host;
    const reason = e instanceof Error ? e.message : String(e);
    throw new Error(`${reason} (browser preview cannot reach ${host}: CORS blocks most price sources; run the Tauri app)`);
  }
};
