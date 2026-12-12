import { serve } from "@hono/node-server";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { createEditGraphHandler, createProposeHandler, ensureSubgraphArchitect, listArchitectNames, listArchitects, listChildArchitects, readArchitect, readChildArchitect } from "./architect.ts";
import { createEngine, type Engine } from "./engine/engine.ts";
import { SkillStore } from "./skills.ts";
import { LibraryStore } from "./library.ts";
import { AutomationService } from "./automations.ts";
import { createProposeSkillHandler, createSaveLibraryEntryHandler } from "./architect.ts";
import { createGraphviewModels } from "./engine/models.ts";
import { initializeModelsRefreshedAt, refreshAllModels } from "./engine/model-refresh.ts";
import { createProjects } from "./projects.ts";
import { loadRemoteConfig, phoneUrl } from "./remote.ts";
import { TokenStore } from "./api-tokens.ts";
import { registerDirectiveModels } from "./engine/directive-model.ts";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { GlobalScheduler } from "./engine/scheduler.ts";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
// The default project: PROJECT_DIR if set, otherwise the directory Graphview was started in.
const projectDir = process.env.PROJECT_DIR ? resolve(process.env.PROJECT_DIR) : process.cwd();

// The server starts even with no provider configured, so the user can open Settings and log in.
const demoMode = process.env.GRAPHVIEW_DEMO === "1";
const demoArchitect = (ctx: { messages: Message[] }) => {
  const system = ctx.messages.find((m) => m.role === "system");
  const sysText = system ? getSystemMessageText(system as any) : "";
  const toolResults = ctx.messages.filter((m) => m.role === "toolResult");
  const lastResult = toolResults.at(-1);
  if (lastResult && JSON.stringify(lastResult).includes("proposal shown to the user")) {
    return fauxAssistantMessage("The demo graph is ready to review.");
  }
  const userContent = ctx.messages.findLast((m) => m.role === "user")?.content;
  const goal = typeof userContent === "string" ? userContent : Array.isArray(userContent)
    ? userContent.map((part: any) => part?.type === "text" ? part.text : "").join("") : "Create a small welcome page";
  const name = /working on the graph named \"([^\"]+)\"/i.exec(sysText)?.[1] ?? "demo-sample";
  return fauxAssistantMessage(fauxToolCall("propose_graph", { graph: {
    name, goal, version: 1,
    nodes: [{ id: "welcome", title: "Write the welcome page", prompt: "DIRECTIVE: WRITE index.html|<!doctype html>\\n<html><head><title>Graphview demo</title></head><body><h1>Hello from Graphview</h1><p>This page was created by the runnable demo.</p></body></html>\\n; SUBMIT", input: { files: [] }, output: { files: ["index.html"], summary: true }, isolation: "host" }],
    edges: [],
  } }), { stopReason: "toolUse" });
};
const { models, store, settings, modelsStore } = createGraphviewModels();
registerDirectiveModels(models, demoMode, demoArchitect);
const scheduler = new GlobalScheduler();
settings.onRunSettingsChanged(() => scheduler.wakeAll());
const defaultModel = await settings.resolveArchitectModel().catch(() => undefined);
if (!defaultModel) console.log("[graphview] no model configured yet: open Settings in the browser to sign in");
const skills = new SkillStore();
const library = new LibraryStore();
let engineRef: Engine | undefined;
const engine = await createEngine({
  projectDir,
  models,
  settings,
  scheduler,
  skills,
  library,
  onPropose: createProposeHandler(projectDir, (m) => console.log(`[graphview] ${m}`), { models, settings, skills }),
  onProposeSkill: createProposeSkillHandler(projectDir, skills),
  onSaveLibraryEntry: createSaveLibraryEntryHandler(projectDir, library, skills),
  graphOfConversation: async (id) => (await listArchitects(projectDir)).find(([, m]) => m.conversationId === id)?.[0] ?? null,
  conversationOfGraph: async (name) => (await readArchitect(projectDir, name))?.conversationId ?? null,
  conversationOfSubgraph: async (name, node) => (await readChildArchitect(projectDir, name, node).catch(() => null))?.conversationId ?? null,
  ensureSubgraphArchitect: async (name, node) => engineRef ? (await ensureSubgraphArchitect(projectDir, name, node, engineRef))?.conversationId ?? null : null,
  subgraphOfConversation: async (id) => {
    for (const name of await listArchitectNames(projectDir)) {
      for (const [node, meta] of await listChildArchitects(projectDir, name)) if (meta.conversationId === id) return { graph: name, node };
    }
    return null;
  },
  onEditGraph: createEditGraphHandler(projectDir, (m) => console.log(`[graphview] ${m}`), { models, skills, ...(settings ? { settings } : {}) }),
});
engineRef = engine;

const projects = createProjects({ defaultProjectDir: projectDir, models, settings, scheduler, defaultEngine: engine, skills, library });

// One automation service for the whole server; the engine of a project is resolved lazily through
// the projects registry (projects.get() creates a non-default project's engine on first use, which
// only happens when one of its automations actually fires).
const automations = new AutomationService({
  engineFor: async (pid) => {
    const h = await projects.get(pid);
    return h ? { projectDir: h.projectDir, run: h.engine.run } : null;
  },
  library,
});
await automations.start().catch((e: unknown) => console.warn(`[graphview] automations could not start: ${(e as Error).message}`));

const port = Number(process.env.PORT ?? 4317);
// Tailnet access is off unless GRAPHVIEW_TAILSCALE=1 (see remote.ts). The socket stays on 127.0.0.1 either way:
// `tailscale serve` is what reaches it.
const remote = await loadRemoteConfig();
// shortcut: GRAPHVIEW_TOKEN is an in-memory all-scopes bootstrap for CI. It is never written to disk and dies
// with the process; real tokens live in ~/.config/graphview/api-tokens.json (0600).
const tokens = new TokenStore({ envToken: process.env.GRAPHVIEW_TOKEN });
const app = createApp({
  projectDir,
  staticDir: process.env.NODE_ENV === "production" ? join(appDir, "dist") : undefined,
  engine,
  ...(defaultModel ? { defaultModel } : {}),
  projects,
  skills,
  library,
  automations,
  settings: { models, store, settings, modelsStore, scheduler },
  remote,
  tokens,
});

// 127.0.0.1 only: no login, never exposed to the network.
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (info) => {
  console.log(`Graphview server on http://127.0.0.1:${info.port}  project: ${projectDir}`);
  if (remote.enabled) {
    const url = phoneUrl(remote);
    console.log(`[graphview] tailnet access on${url ? `: open ${url} on your phone (run "tailscale serve --bg http://127.0.0.1:${info.port}" once)` : ": no remote host detected"}`);
    console.log(`[graphview] allowed Tailscale users: ${remote.users.length ? remote.users.join(", ") : "none (all remote requests are refused)"}`);
  }
  void (async () => {
    const ids = models.getProviders().map((provider) => provider.id);
    const checked = await initializeModelsRefreshedAt(modelsStore, ids).catch(() => undefined);
    // Restore persisted provider catalogs even when the network refresh is not due.
    const restored = await models.refresh({ allowNetwork: false, signal: AbortSignal.timeout(30_000) });
    for (const id of restored.errors.keys()) console.warn(`[graphview] model refresh failed for ${id}`);
    if (checked !== undefined && Date.now() - checked < 6 * 60 * 60_000) return;
    if (demoMode) return;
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
  automations.close();
  await projects.close().catch((e: unknown) => console.error(String(e)));
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
