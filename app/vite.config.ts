import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const port = Number(process.env.PORT ?? 4317);
// One source of truth: the merge job enforces these on the merged shard totals.
const coverageThresholds = JSON.parse(readFileSync(new URL("./coverage-thresholds.json", import.meta.url), "utf8"));
// A shard only runs its share of the files, so its partial coverage cannot meet the full-suite floor.
const sharded = Boolean(process.env.QA_VITEST_SHARD);

export default defineConfig({
  plugins: [react()],
  root: "src/client",
  build: { outDir: "../../dist", emptyOutDir: true },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: { "/api/": `http://127.0.0.1:${port}` },
  },
  test: {
    root: ".",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts", "bench/**/*.test.ts"],
    exclude: ["e2e/**", "**/e2e/**", "node_modules/**", "dist/**"],
    setupFiles: ["src/server/testing/setup.ts"],
    globalSetup: ["src/server/testing/global-setup.ts"],
    // Vitest's JSON reporter does not print unhandled worker errors, so a worker rejection exits the
    // run with code 1 and zero failed tests ("Vitest exited 1" with no cause). Log the real error.
    onUnhandledError(error) {
      console.error(`\n[vitest] ${error.type ?? "unhandled error"}:`, error);
    },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts", "src/**/*.tsx"],
      exclude: ["src/**/*.test.ts", "src/**/testing/**"],
      // Ratchet floor just below the measured baseline (65.4/58/54.04/71.54), so a coverage
      // regression fails the CI coverage job. Raise these as coverage grows; never lower them.
      thresholds: sharded ? {} : coverageThresholds,
    },
  },
});
