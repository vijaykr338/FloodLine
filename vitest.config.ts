import { defineConfig, mergeConfig } from "vitest/config";

import viteConfig from "./vite.config.ts";

/**
 * Unit, property, integration, and release tests. Browser tests live in
 * `tests/browser` (`*.spec.ts`) and are run by Playwright against the
 * production preview, so Vitest never picks them up.
 */
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      include: [
        "tests/unit/**/*.test.{ts,tsx}",
        "tests/property/**/*.test.{ts,tsx}",
        "tests/integration/**/*.test.{ts,tsx}",
        "tests/release/**/*.test.{ts,tsx}",
      ],
      exclude: ["**/node_modules/**", "dist/**", "tests/browser/**"],
      environment: "node",
      // Allow the suite to pass before the first test file exists.
      passWithNoTests: true,
      // Real WASM initialization and fixture hydration run in integration tests.
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  }),
);
