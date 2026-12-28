import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SETUP_KIND } from "@/core/decisions/file";
import { SNAPSHOT_KIND } from "@/core/snapshot/types";
import { t } from "@/strings";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

describe("the app's name", () => {
  const conf = JSON.parse(read("src-tauri/tauri.conf.json")) as { productName: string; identifier: string; app: { windows: { title: string }[] } };

  it("is one name on the screen, the window and the app itself", () => {
    expect([conf.productName, ...conf.app.windows.map((w) => w.title)]).toEqual([t("app.name"), t("app.name")]);
    expect(read("index.html")).toContain(`<title>${t("app.name")}</title>`);
  });

  it("is also in what saved data is found by, which must never change: the data folder, the password, setup files and snapshots", () => {
    expect(conf.identifier).toBe("me.isstiaung.kantha");
    expect(read("src-tauri/src/vault.rs")).toContain('"kantha vault v1 wrap {key_id}"');
    expect([SETUP_KIND, SNAPSHOT_KIND]).toEqual(["kantha-setup", "kantha.results-snapshot"]);
  });
});
