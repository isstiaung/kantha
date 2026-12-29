import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

const host = process.env.TAURI_DEV_HOST;

/** The browser itself refuses any request the online demo would make beyond its own files. */
const ownFilesOnly: Plugin = {
  name: "demo-own-files-only",
  transformIndexHtml: () => [
    {
      tag: "meta",
      attrs: {
        "http-equiv": "Content-Security-Policy",
        content: "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'",
      },
      injectTo: "head-prepend",
    },
  ],
};

/** What a search engine, or a chat where the demo's link is shared, says and shows of it. The picture is docs/card.png, made-up data like the demo's. */
const DEMO_ADDRESS = "https://isstiaung.github.io/kantha/";
const linkPreview: Plugin = {
  name: "demo-link-preview",
  transformIndexHtml: () => {
    const title = "Kantha, the online demo";
    const description = "Your money, worked out from your own statements: a desktop app for India. Try it here with made-up data; nothing is saved.";
    const named = { description, "twitter:card": "summary_large_image" };
    const og = { "og:type": "website", "og:url": DEMO_ADDRESS, "og:title": title, "og:description": description, "og:image": `${DEMO_ADDRESS}card.png`, "og:image:alt": "Kantha's dashboard with made-up data" };
    return [
      ...Object.entries(named).map(([name, content]) => ({ tag: "meta", attrs: { name, content }, injectTo: "head" as const })),
      ...Object.entries(og).map(([property, content]) => ({ tag: "meta", attrs: { property, content }, injectTo: "head" as const })),
    ];
  },
  generateBundle() {
    this.emitFile({ type: "asset", fileName: "card.png", source: readFileSync(new URL("./docs/card.png", import.meta.url)) });
  },
};

/** The online demo is the app as published: an add-on of this clone's own is left out of it, code and all. */
const shippedAddOnsOnly: Plugin = {
  name: "demo-shipped-add-ons-only",
  enforce: "pre",
  load: (id) => (id.split("?")[0]!.endsWith("/src/addons/index.ts") ? 'import "./shipped";' : null),
};

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  // `npm run build:demo`: the online demo, served by GitHub Pages under /kantha/. Pages are addressed after the "#", so a reload works
  ...(mode === "demo" ? { base: "/kantha/", build: { outDir: "dist-demo" } } : {}),
  plugins: [react(), tailwindcss(), ...(mode === "demo" ? [ownFilesOnly, linkPreview, shippedAddOnsOnly] : [])],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
}));
