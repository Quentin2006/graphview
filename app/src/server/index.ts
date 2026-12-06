import { serve } from "@hono/node-server";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { createEditGraphHandler, createProposeHandler, listArchitects, readArchitect } from "./architect.ts";
import { createEngine } from "./engine/engine.ts";
import { SkillStore } from "./skills.ts";
import { createProposeSkillHandler } from "./architect.ts";
import { createGraphviewModels } from "./engine/models.ts";
import { initializeModelsRefreshedAt, refreshAllModels } from "./engine/model-refresh.ts";
import { createProjects } from "./projects.ts";
import { loadRemoteConfig, phoneUrl } from "./remote.ts";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
// The default project: PROJECT_DIR if set, otherwise the directory Graphview was started in.
const projectDir = process.env.PROJECT_DIR ? resolve(process.env.PROJECT_DIR) : process.cwd();

// The server starts even with no provider configured, so the user can open Settings and log in.
const { models, store, settings, modelsStore } = createGraphviewModels();
const defaultModel = await settings.resolveArchitectModel().catch(() => undefined);
if (!defaultModel) console.log("[graphview] no model configured yet: open Settings in the browser to sign in");
const skills = new SkillStore();
const engine = await createEngine({
  projectDir,
  models,
  settings,
  skills,
  onPropose: createProposeHandler(projectDir, (m) => console.log(`[graphview] ${m}`), { models, settings, skills }),
  onProposeSkill: createProposeSkillHandler(projectDir, skills),
  graphOfConversation: async (id) => (await listArchitects(projectDir)).find(([, m]) => m.conversationId === id)?.[0] ?? null,
  conversationOfGraph: async (name) => (await readArchitect(projectDir, name))?.conversationId ?? null,
  onEditGraph: createEditGraphHandler(projectDir, (m) => console.log(`[graphview] ${m}`), { models, skills, ...(settings ? { settings } : {}) }),
});

const projects = createProjects({ defaultProjectDir: projectDir, models, settings, defaultEngine: engine, skills });

const port = Number(process.env.PORT ?? 4317);
const listenPort = process.env.GRAPHVIEW_E2E === "1" && port === 0 ? 0 : port;
// Tailnet access is off unless GRAPHVIEW_TAILSCALE=1 (see remote.ts). The socket stays on 127.0.0.1 either way:
// `tailscale serve` is what reaches it.
const remote = await loadRemoteConfig();
const app = createApp({
  projectDir,
  staticDir: process.env.NODE_ENV === "production" ? join(appDir, "dist") : undefined,
  engine,
  ...(defaultModel ? { defaultModel } : {}),
  projects,
  skills,
  settings: { models, store, settings, modelsStore },
  remote,
});

// 127.0.0.1 only: no login, never exposed to the network.
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: listenPort }, (info) => {
  console.log(`Graphview server on http://127.0.0.1:${info.port}  project: ${projectDir}`);
  if (process.env.GRAPHVIEW_E2E === "1") console.log(`GRAPHVIEW_READY ${JSON.stringify({ url: `http://127.0.0.1:${info.port}`, port: info.port })}`);
  if (remote.enabled) {
    const url = phoneUrl(remote);
    console.log(`[graphview] tailnet access on${url ? `: open ${url} on your phone (run "tailscale serve --bg http://127.0.0.1:${info.port}" once)` : ": no remote host detected"}`);
    console.log(`[graphview] allowed Tailscale users: ${remote.users.length ? remote.users.join(", ") : "none (all remote requests are refused)"}`);
  }
  // Isolated E2E config has no credentials; local fixture model refresh remains offline-safe.
  void (async () => {
    const ids = models.getProviders().map((provider) => provider.id);
    const checked = await initializeModelsRefreshedAt(modelsStore, ids).catch(() => undefined);
    const restored = await models.refresh({ allowNetwork: false, signal: AbortSignal.timeout(30_000) });
    for (const id of restored.errors.keys()) console.warn(`[graphview] model refresh failed for ${id}`);
    if (process.env.GRAPHVIEW_E2E === "1" || (checked !== undefined && Date.now() - checked < 6 * 60 * 60_000)) return;
    const result = await refreshAllModels({ models, store, settings, modelsStore });
    for (const provider of result.providers) if (provider.status === "error") console.warn(`[graphview] model refresh failed for ${provider.id}`);
  })().catch(() => {
    for (const provider of models.getProviders()) console.warn(`[graphview] model refresh failed for ${provider.id}`);
  });
});

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`\n${signal}: closing the engines…`);
  server.close();
  await projects.close().catch((e: unknown) => console.error(String(e)));
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
