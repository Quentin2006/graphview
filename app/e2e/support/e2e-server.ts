import { serve } from "@hono/node-server";
import { getSystemMessageText, type Api, type JsonObject, type Message, type Model } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../../src/server/app.ts";
import { createProposeHandler, createEditGraphHandler, createProposeSkillHandler, listArchitects, readArchitect } from "../../src/server/architect.ts";
import { createEngine } from "../../src/server/engine/engine.ts";
import { directiveModels } from "../../src/server/engine/directive-model.ts";
import { createProjects } from "../../src/server/projects.ts";
import { SkillStore } from "../../src/server/skills.ts";
import { LibraryStore } from "../../src/server/library.ts";
import { AutomationService } from "../../src/server/automations.ts";
import { FileCredentialStore } from "../../src/server/engine/credentials.ts";
import { FileModelsStore } from "../../src/server/engine/models-cache.ts";
import { SettingsService } from "../../src/server/engine/settings.ts";
import { configDir } from "../../src/server/engine/paths.ts";
import { initializeModelsRefreshedAt } from "../../src/server/engine/model-refresh.ts";
import type { Graph, GraphNode } from "../../src/shared/types.ts";
import { catalogFor, type CatalogState } from "./catalog.ts";

const projectDir = process.env.PROJECT_DIR;
if (!projectDir) throw new Error("PROJECT_DIR is required");
const store = new FileCredentialStore();
const modelsStore = new FileModelsStore();
const scripted = directiveModels(scriptedArchitect);
const model = scripted.model;
const faux = scripted.models.getProviders()[0]!;
const models = createModels({ modelsStore });
models.setProvider(faux);
let fixtureModels: readonly Model<Api>[] = [];
models.setProvider({
  ...faux, id: "fixture", name: "Fixture Provider",
  getModels: () => fixtureModels,
  async refreshModels({ stored, allowNetwork, publish }) {
    if (!allowNetwork) {
      await publish({ update: () => { fixtureModels = (stored?.models ?? []) as Model<Api>[]; } });
      return;
    }
    const state = JSON.parse(await readFile(join(configDir(), "fixture-catalog.json"), "utf8")) as CatalogState;
    if (state === "partial-failure") throw new Error("Fixture catalog unavailable");
    const entries = catalogFor(state).map(({ id, name, provider, input, contextWindow, maxOutputTokens }) => ({
      ...faux.getModels()[0]!, id, name, provider, input, contextWindow: contextWindow!, maxTokens: maxOutputTokens!,
    }));
    await publish({ persist: { models: entries, checkedAt: Date.now() }, update: () => { fixtureModels = entries; } });
  },
});
await models.refresh({ allowNetwork: false });
await initializeModelsRefreshedAt(modelsStore, ["fixture"]);
const settings = new SettingsService({ models, store });
const skills = new SkillStore();
const engine = await createEngine({
  projectDir, models, settings, skills,
  onPropose: createProposeHandler(projectDir, console.log, { models, settings, skills }),
  onEditGraph: createEditGraphHandler(projectDir, console.log, { models, settings, skills }),
  onProposeSkill: createProposeSkillHandler(projectDir, skills),
  graphOfConversation: async (id) => (await listArchitects(projectDir)).find(([, meta]) => meta.conversationId === id)?.[0] ?? null,
  conversationOfGraph: async (name) => (await readArchitect(projectDir, name))?.conversationId ?? null,
});
const projects = createProjects({ defaultProjectDir: projectDir, models, settings, defaultEngine: engine, skills });
const library = new LibraryStore();
// Mirror index.ts: without an AutomationService the automation routes answer 503 and the
// Automations tab cannot be exercised in e2e at all (Q-59).
const automations = new AutomationService({
  engineFor: async (pid) => {
    const h = await projects.get(pid);
    return h ? { projectDir: h.projectDir, run: h.engine.run } : null;
  },
  library,
});
await automations.start().catch((e: unknown) => console.warn(`[graphview] automations could not start: ${(e as Error).message}`));
const app = createApp({ projectDir, staticDir: fileURLToPath(new URL("../../dist", import.meta.url)), engine, defaultModel: model, projects, skills, library, automations, settings: { models, store, settings, modelsStore } });
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: Number(process.env.PORT ?? 0) }, (info) => console.log(`GRAPHVIEW_READY ${JSON.stringify({ url: `http://127.0.0.1:${info.port}`, port: info.port })}`));
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { server.close(); automations.close(); void projects.close().finally(() => process.exit(0)); });

const tool = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args as JsonObject), { stopReason: "toolUse" });
const writer = (id: string, title: string, file: string, content: string, inputs: string[] = []): GraphNode => ({
  id, title, prompt: `DIRECTIVE: WRITE ${file}|${content}; SUBMIT`, input: { files: inputs }, output: { files: [file], summary: true },
});
async function scriptedArchitect({ messages }: { messages: Message[] }) {
  const latest = messages.at(-1);
  const text = latest && "content" in latest ? typeof latest.content === "string" ? latest.content : latest.content.map((part) => part.type === "text" ? part.text : "").join("") : "";
  const title = /^Goal: (.+)\nTitle:$/.exec(text)?.[1];
  if (title) return fauxAssistantMessage(title);
  if (latest?.role === "toolResult") {
    if (latest.toolName === "pause_run") return fauxAssistantMessage("Paused run");
    if (latest.toolName === "resume_run") return fauxAssistantMessage("Resumed run");
    return fauxAssistantMessage("Fixture action recorded.");
  }
  const system = messages.find((item) => item.role === "system");
  const name = /graph named "([a-zA-Z0-9_-]+)"/.exec(system ? getSystemMessageText(system) : "")?.[1];
  if (!name || !projectDir) return fauxAssistantMessage("Ready.");
  const current = () => readFile(join(projectDir, ".graph", name, "graph.json"), "utf8").then((data) => JSON.parse(data) as Graph);
  if (text === "Build a tiny handoff artifact" || text === "Propose a replacement for discard") {
    const graph: Graph = {
      name, goal: text.startsWith("Build") ? text : (await current()).goal, version: 1,
      nodes: [writer("prepare", "Prepare", "prepare.md", "A deterministic handoff."),
        writer("finish", "Finish", "finish.md", "Uses the prepared note.", ["prepare.md"])],
      edges: [{ from: "prepare", to: "finish", label: "prepare.md" }],
    };
    return tool("propose_graph", { graph });
  }
  if (text === "Propose a fixture skill") return tool("propose_skill", { name: "fixture-review", scope: "project", description: "Review a Markdown fixture", content: "# Fixture review\n\nCheck the document title." });
  if (text === "**bold** and `inline-code`") return fauxAssistantMessage(text);
  if (text === "Notify about the unanswered colour choice") return tool("notify_user", { node: "answer", message: "Needs review: a fresh Architect event", reasoning: text });
  if (text.startsWith("Pause this run")) return tool("pause_run", { reasoning: text });
  if (text.startsWith("Resume the run")) return tool("resume_run", { reasoning: text });
  if (text.startsWith("Edit the live graph:")) {
    const graph = await current();
    graph.nodes.push(writer("edited", "Edited node", "edited.md", "Executed after live edit."));
    return tool("edit_graph", { graph, reasoning: text });
  }
  if (text.startsWith("Add a small documentation node") || text === "Propose a publish node") {
    const graph = await current();
    const visual = text.startsWith("Add");
    const id = visual ? "proposal-note" : "publish";
    if (!visual) graph.nodes.find((node) => node.id === "seed")!.prompt += "\nUse the current project notes.";
    graph.nodes.push(writer(id, visual ? "Proposal note" : "Publish", visual ? "proposal.md" : "publish.md", "Ready for review.", visual ? [] : ["review.md"]));
    graph.edges.push({ from: visual ? "finish" : "review-gate", to: id, label: visual ? "finish.md" : "approved" });
    return tool("propose_graph", { graph });
  }
  if (text.includes("background event")) {
    if (name === "qa-architect-wake") await new Promise((resolve) => setTimeout(resolve, 1500));
    return tool("inspect_run", {});
  }
  if (text.startsWith("Please explain the current graph")) return tool("pause_run", { reasoning: text });
  return fauxAssistantMessage("Ready.");
}
