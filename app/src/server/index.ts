import { serve } from "@hono/node-server";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { createProposeHandler } from "./architect.ts";
import { createEngine } from "./engine/engine.ts";
import { createGraphviewModels } from "./engine/models.ts";
import { loadDefaultModel } from "./engine/settings.ts";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
// One project per server: PROJECT_DIR if set, otherwise the directory Graphview was started in.
const projectDir = process.env.PROJECT_DIR ? resolve(process.env.PROJECT_DIR) : process.cwd();

const { models } = createGraphviewModels();
const defaultModel = await loadDefaultModel(models);
const engine = await createEngine({
  projectDir,
  models,
  onPropose: createProposeHandler(projectDir, (m) => console.log(`[graphview] ${m}`)),
});

const port = Number(process.env.PORT ?? 4317);
const app = createApp({
  projectDir,
  staticDir: process.env.NODE_ENV === "production" ? join(appDir, "dist") : undefined,
  engine,
  defaultModel,
});

// 127.0.0.1 only: no login, never exposed to the network.
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (info) => {
  console.log(`Graphview server on http://127.0.0.1:${info.port}  project: ${projectDir}`);
});

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`\n${signal}: closing the engine…`);
  server.close();
  await engine.close().catch((e: unknown) => console.error(String(e)));
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
