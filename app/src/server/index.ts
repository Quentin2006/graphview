import { serve } from "@hono/node-server";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Default: a scratch copy of the fixtures, so editing in the UI never rewrites the committed fixtures.
let projectDir = process.env.PROJECT_DIR ? resolve(process.env.PROJECT_DIR) : "";
if (!projectDir) {
  projectDir = join(appDir, ".dev-project", "recipe-app");
  if (!existsSync(projectDir)) {
    mkdirSync(dirname(projectDir), { recursive: true });
    cpSync(join(appDir, "fixtures", "recipe-app"), projectDir, { recursive: true });
  }
}

const port = Number(process.env.PORT ?? 4317);
const app = createApp({
  projectDir,
  staticDir: process.env.NODE_ENV === "production" ? join(appDir, "dist") : undefined,
});

// 127.0.0.1 only: no login, never exposed to the network.
serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (info) => {
  console.log(`Graphview server on http://127.0.0.1:${info.port}  project: ${projectDir}`);
});
