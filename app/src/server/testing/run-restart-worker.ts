// Test-only server process used by the run restart test. Starts an engine with nodeModels, accepts POST /run.
import { serve } from "@hono/node-server";
import { createApp } from "../app.ts";
import { createEngine } from "../engine/engine.ts";
import { nodeModels } from "./nodemodels.ts";

const projectDir = process.env.PROJECT_DIR;
if (!projectDir) throw new Error("PROJECT_DIR is required");

const { models, model } = nodeModels();
const engine = await createEngine({ projectDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
const app = createApp({ projectDir, engine, defaultModel: model, preflight: async () => ({ ok: true, items: [] }) });
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => {
  console.log(`LISTENING ${info.port}`);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close();
    void engine.close().then(() => process.exit(0));
  });
}