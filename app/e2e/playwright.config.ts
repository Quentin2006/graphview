import { defineConfig, devices } from "@playwright/test";
import { fileURLToPath } from "node:url";

const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:4317";
const firefox = process.env.PLAYWRIGHT_FIREFOX === "1";

export default defineConfig({
  testDir: fileURLToPath(new URL(".", import.meta.url)),
  testMatch: /.*\.spec\.ts/,
  fullyParallel: true,
  workers: 5, // Each worker runs its own browser, server, database and temporary repositories.
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: "list",
  timeout: 30_000,
  expect: { timeout: 5_000 },
  grep: process.env.PLAYWRIGHT_GREP ? new RegExp(process.env.PLAYWRIGHT_GREP) : undefined,
  use: {
    baseURL,
    actionTimeout: 5_000,
    navigationTimeout: 10_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: firefox ? "firefox-smoke" : "chromium",
      use: { ...devices[firefox ? "Desktop Firefox" : "Desktop Chrome"] },
      ...(firefox ? { grep: /@smoke/ } : {}),
    },
  ],
  // Playwright resolves this relative to this config file (app/e2e), but CI uploads app/test-results.
  outputDir: "../test-results",
  snapshotPathTemplate: "e2e/screenshots/{testFilePath}/{arg}{ext}",
});
