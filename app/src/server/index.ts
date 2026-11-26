import { serve } from "@hono/node-server";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { createProposeHandler } from "./architect.ts";
import { createEngine } from "./engine/engine.ts";
import { createGraphviewModels } from "./engine/models.ts";
import { loadDefaultModel } from "./engine/settings.ts";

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

const { models } = createGraphviewModels();
const defaultModel = await loadDefaultModel(models);

// Phase 5: one engine per project, opened on first use, each with its own DB lock.
const openEngine = (dir: string) => createEngine({
  projectDir: dir,
  models,
  onPropose: createProposeHandler(dir, (m) => console.log(`[${dir}] ${m}`)),
});

const port = Number(process.env.PORT ?? 4317);
const app = createApp({
  projectDir,
  staticDir: process.env.NODE_ENV === "production" ? join(appDir, "dist") : undefined,
  openEngine,
  defaultModel,
});

// 127.0.0.1 only: no login, never exposed to the network.
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (info) => {
  console.log(`Graphview server on http://127.0.0.1:${info.port}  default project: ${projectDir}`);
});

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`\n${signal}: closing the engines…`);
  server.close();
  await app.close().catch((e: unknown) => console.error(String(e)));
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
