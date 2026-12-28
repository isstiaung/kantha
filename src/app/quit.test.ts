import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The http plugin's "cookies" feature saves its cookies as the app quits, and makes the quit wait for that. While pages are
// being answered the threads that would save them wait for the quit, so the app never closes.
describe("quitting", () => {
  it("the http plugin is built without cookies, its defaults named one by one", () => {
    const line = /^tauri-plugin-http = (.*)$/m.exec(readFileSync("src-tauri/Cargo.toml", "utf8"))?.[1] ?? "";
    expect(line).toContain("default-features = false");
    expect(line).not.toContain("cookies");
    for (const kept of ["rustls-tls", "http2", "charset", "system-proxy"]) expect(line).toContain(`"${kept}"`);
  });
  it("and nothing else brings the cookie store in", () => {
    expect(readFileSync("src-tauri/Cargo.lock", "utf8")).not.toMatch(/name = "(?:cookie_store|reqwest_cookie_store)"/);
  });
});
