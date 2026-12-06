import { defineConfig, devices } from "@playwright/test";

const HOST = "127.0.0.1";
const PORT = 4173;
const BASE_URL = `http://${HOST}:${PORT}`;

// Serves the already-built `dist/` output (the production preview).
// Host, port, and --strictPort are fixed by the `preview` script and vite.config.ts.
const previewCommand = "npm run preview";

/**
 * Browser tests run against the production preview, never the dev server.
 * By default the app is rebuilt first so the tests cannot run against stale
 * output. Set PLAYWRIGHT_SKIP_BUILD=1 when `npm run build` has just run
 * (for example from the release verification script).
 */
const skipBuild = process.env["PLAYWRIGHT_SKIP_BUILD"] === "1";

export default defineConfig({
  testDir: "./tests/browser",
  testMatch: "**/*.spec.ts",
  outputDir: "./test-results",
  // Performance budgets are sensitive to contention, so run serially.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env["CI"],
  retries: 0,
  // Loading the full graph and hydrating WASM can take several seconds.
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env["CI"]
    ? [["list"], ["html", { open: "never" }]]
    : [["list"]],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    command: skipBuild ? previewCommand : `npm run build && ${previewCommand}`,
    url: BASE_URL,
    reuseExistingServer: !process.env["CI"],
    timeout: 300_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
