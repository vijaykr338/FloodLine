import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { createNvidiaProxy, usableNvidiaApiKey } from "./scripts/vite/nvidiaProxy.ts";

/**
 * Optional NVIDIA NIM key, read only by this Node process (dev server and preview). The process
 * environment wins; otherwise `.env` is read through `loadEnv` restricted to the non-`VITE_`
 * `NVIDIA_` prefix. It is never placed in `define` or `import.meta.env`, so it cannot reach a bundle.
 */
let dotEnvNvidiaKey: string | undefined;
function nvidiaApiKey(): string | undefined {
  const fromProcess = usableNvidiaApiKey(process.env["NVIDIA_API_KEY"]);
  if (fromProcess !== undefined) return fromProcess;
  dotEnvNvidiaKey ??= usableNvidiaApiKey(
    loadEnv(process.env["NODE_ENV"] === "production" ? "production" : "development", process.cwd(), "NVIDIA_")["NVIDIA_API_KEY"],
  ) ?? "";
  return dotEnvNvidiaKey === "" ? undefined : dotEnvNvidiaKey;
}

/**
 * Static, client-side build. Everything the browser needs is emitted into
 * `dist/` and served from the same origin (no graph server).
 *
 * - `public/` (generated `graph-compact.manifest.json` and
 *   `graph-compact.records.json`) is copied verbatim to the output root.
 * - `@relate/relate-wasm/relate_bg.wasm?url` is emitted as a hashed asset and
 *   the import resolves to its URL; it is passed to `init(wasmUrl)`.
 * - `base: "./"` keeps asset URLs relative so the output can be hosted from any
 *   path. Runtime fetches of `public/` files must be resolved against
 *   `import.meta.env.BASE_URL`.
 */
export default defineConfig({
  plugins: [react()],
  base: "./",
  publicDir: "public",
  assetsInclude: ["**/*.wasm"],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: true,
    // Never inline the WASM binary (or any asset) as a data: URL.
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 1024,
  },
  // The WASM package is passed an explicit URL and has no import.meta.url
  // lookups, so it is left out of dependency pre-bundling.
  optimizeDeps: {
    exclude: ["@relate/relate-wasm"],
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: createNvidiaProxy(nvidiaApiKey),
  },
  // Production preview serves the built `dist/` output; Playwright targets it.
  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    proxy: createNvidiaProxy(nvidiaApiKey),
  },
});
