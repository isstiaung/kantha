// Saved statement passwords at the platform edge: the words for each system's store, and the browser preview
// keeping them in memory only.
import { describe, expect, it } from "vitest";
import { passwordStore, placeFor } from "./passwords";

describe("where saved passwords are kept", () => {
  it("names the store of the system the app runs on", () => {
    expect(placeFor("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)")).toEqual({ kind: "system", computer: "this Mac", store: "this Mac's Keychain" });
    expect(placeFor("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0")).toEqual({ kind: "system", computer: "this PC", store: "Windows Credential Manager" });
    expect(placeFor("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15")).toEqual({ kind: "unasked", computer: "this computer", store: "this computer's keyring" });
    expect(placeFor("")).toEqual({ kind: "unasked", computer: "this computer", store: "this computer's keyring" });
  });

  it("outside the app (the browser preview) they are held in memory only", async () => {
    expect(passwordStore.place).toBeNull();
    expect(await passwordStore.load()).toEqual([]);
    await passwordStore.save([{ id: "a", label: "Synthetic", password: "synthetic-1" }]);
    expect(await passwordStore.load()).toEqual([{ id: "a", label: "Synthetic", password: "synthetic-1" }]);
    expect(typeof localStorage === "undefined" || localStorage.length === 0).toBe(true);
    await passwordStore.save([]);
    expect(await passwordStore.load()).toEqual([]);
  });
});
