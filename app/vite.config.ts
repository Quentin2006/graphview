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
    },
  },
});
