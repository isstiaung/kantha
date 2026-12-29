import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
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
  plugins: [react(), tailwindcss(), ...(mode === "demo" ? [ownFilesOnly, shippedAddOnsOnly] : [])],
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
