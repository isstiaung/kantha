// Test helpers: load fixtures/market/* and build a fake HttpGet that routes by URL substring.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HttpGet, HttpResponse } from "./http";

export function fixtureText(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../fixtures/market/${name}`, import.meta.url)), "utf8");
}

export function fixtureJson(name: string): unknown {
  return JSON.parse(fixtureText(name)) as unknown;
}

export function response(status: number, body: string): HttpResponse {
  return { status, text: async () => body };
}

export type Route = { match: string | RegExp; respond: (url: string) => HttpResponse | Promise<HttpResponse> };

/** Serve canned bodies by URL; unmatched URLs get a 404 so a wrong URL fails loudly. Records every call. */
export function fakeHttp(routes: Route[]): HttpGet & { calls: string[] } {
  const calls: string[] = [];
  const http = (async (url: string) => {
    calls.push(url);
    for (const r of routes) {
      const hit = typeof r.match === "string" ? url.includes(r.match) : r.match.test(url);
      if (hit) return r.respond(url);
    }
    return response(404, `no fixture route for ${url}`);
  }) as HttpGet & { calls: string[] };
  http.calls = calls;
  return http;
}
