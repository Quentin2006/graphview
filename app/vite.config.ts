import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const port = Number(process.env.PORT ?? 4317);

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
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts", "src/**/*.tsx"],
      exclude: ["src/**/*.test.ts", "src/**/testing/**"],
      // Ratchet floor just below the measured baseline (65.4/58/54.04/71.54), so a coverage
      // regression fails the CI coverage job. Raise these as coverage grows; never lower them.
      thresholds: { statements: 63, branches: 56, functions: 52, lines: 69 },
    },
  },
});
