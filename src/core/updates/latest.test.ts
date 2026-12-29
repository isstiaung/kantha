import { describe, expect, it, vi } from "vitest";
import type { HttpGet } from "@/core/market/http";
import { isNewer, LATEST_RELEASE_URL, latestVersion, releasePage, UnexpectedAnswer, versionOfTag } from "./latest";

const answers = (status: number, body: string): HttpGet => async () => ({ status, text: async () => body });

describe("a version tag", () => {
  it("is v and three numbers, and nothing else", () => {
    expect(["v1.2.3", "v0.10.0", "v12.0.345"].map(versionOfTag)).toEqual(["1.2.3", "0.10.0", "12.0.345"]);
    const not = ["1.2.3", "v1.2", "v1.2.3.4", "v1.2.3-beta.1", "v01.2.3", "V1.2.3", " v1.2.3", "v1.2.3\n", "v1.2.3/../../evil", "v1.2.x", "v1.2.12345678", "nightly", "", null, undefined, 1, {}];
    expect(not.map(versionOfTag)).toEqual(not.map(() => null));
  });
});

describe("which version is newer", () => {
  it("goes by the numbers, not the letters", () => {
    expect(isNewer("0.10.0", "0.9.0")).toBe(true);
    expect(isNewer("0.9.0", "0.10.0")).toBe(false);
    expect(isNewer("1.0.0", "0.99.99")).toBe(true);
    expect(isNewer("0.1.10", "0.1.9")).toBe(true);
    expect(isNewer("0.1.0", "0.1.0")).toBe(false);
  });
  it("is never one that cannot be read, nor can one be newer than it", () => {
    expect(isNewer("next", "0.1.0")).toBe(false);
    expect(isNewer("0.2.0", "0.1.0-beta")).toBe(false);
  });
});

describe("the page of a version", () => {
  it("is on the app's own repository, and is made only for a version", () => {
    expect(releasePage("1.2.3")).toBe("https://github.com/isstiaung/kantha/releases/tag/v1.2.3");
    expect(() => releasePage("1.2.3/../../../someone/else")).toThrow();
  });
});

describe("asking for the latest version", () => {
  it("is one plain request that says nothing about the person, the version in use included", async () => {
    const http = vi.fn<HttpGet>(answers(200, JSON.stringify({ tag_name: "v0.2.0", html_url: "https://example.com/elsewhere" })));
    expect(await latestVersion(http)).toBe("0.2.0");
    expect(http.mock.calls).toEqual([[LATEST_RELEASE_URL, { headers: { Accept: "application/vnd.github+json", "User-Agent": "Kantha" } }]]);
    expect(LATEST_RELEASE_URL).toBe("https://api.github.com/repos/isstiaung/kantha/releases/latest");
  });
  it("no release yet, or one with another kind of tag, is no version", async () => {
    expect(await latestVersion(answers(404, '{"message":"Not Found"}'))).toBeNull();
    expect(await latestVersion(answers(200, '{"tag_name":"nightly"}'))).toBeNull();
  });
  it("any other answer is a failure", async () => {
    for (const http of [answers(403, "{}"), answers(500, ""), answers(200, "<html>Sign in to the Wi-Fi</html>"), answers(200, "null"), answers(200, "{}"), answers(200, "[]")]) {
      await expect(latestVersion(http)).rejects.toBeInstanceOf(UnexpectedAnswer);
    }
  });
});
