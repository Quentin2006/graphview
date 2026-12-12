import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { Graph, GraphNode } from "../../shared/types.ts";
import { createEngine, type Engine } from "./engine.ts";
import { setRunSettings } from "./settings.ts";

let engine: Engine | undefined;
const tempDirs: string[] = [];
afterEach(async () => {
  await engine?.close();
  engine = undefined;
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

const node: GraphNode = {
  id: "work", title: "Work", prompt: "Role: work", isolation: "host", input: { files: [] },
  output: { files: ["work.txt"], summary: true },
};
const graph: Graph = { name: "compact", goal: "compact the context", version: 1, nodes: [node], edges: [] };

const content = (m: Message | undefined) => typeof m?.content === "string" ? m.content :
  (m?.content ?? []).map((part) => part.type === "text" ? part.text : "").join("");
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

async function setup(respond: FauxResponseFactory) {
  const projectDir = mkdtempSync(join(tmpdir(), "gv-compact-project-"));
  const dataDir = mkdtempSync(join(tmpdir(), "gv-compact-data-"));
  tempDirs.push(projectDir, dataDir);
  vi.stubEnv("GRAPHVIEW_DATA_DIR", dataDir);
  const models = createModels();
  // A window big enough that pi-durable's own blocking threshold (window - reserveTokens) never fires;
  // 1% of it is a few hundred tokens, so the proactive threshold is crossed by the first turn.
  const faux = fauxProvider({ provider: "compact-test", models: [{ id: "default", contextWindow: 20_000, maxTokens: 1_000 }] });
  models.setProvider(faux.provider);
  faux.appendResponses(Array.from({ length: 200 }, () => respond));
  const m = faux.getModel();
  const model = { provider: m.provider, modelId: m.id };
  const dir = join(projectDir, ".graph", graph.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${m.provider}/${m.id}` }));
  const opened = await createEngine({ projectDir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  engine = opened;
  return { projectDir, run: opened.run, view: () => opened.run.runView(graph.name), model };
}

/** Normal node work; a handoff request answers with `handoff` (null = a reply without the marker). */
function worker(events: { handoffs: number; seeded: boolean }, handoff: string | null = "# Context handoff\n## Goal\nfinish the work"): FauxResponseFactory {
  return ({ messages }) => {
    const user = messages.findLastIndex((m) => m.role === "user");
    const prompt = content(messages[user]);
    if (prompt.includes("Context handoff requested")) {
      events.handoffs += 1;
      return fauxAssistantMessage(handoff ?? "Sorry, I cannot summarize right now.");
    }
    if (prompt.includes("# Handoff from your previous context")) events.seeded = true;
    const tail = messages.slice(user + 1).filter((m) => m.role === "toolResult");
    if (!tail.length) return call("write", { path: "work.txt", content: "done" });
    if (tail.length === 1) return call("submit_output", { files: ["work.txt"], summary: "work done" });
    return fauxAssistantMessage("Done.");
  };
}

const settle = async (view: () => Promise<unknown>, times = 1) => {
  for (let i = 0; i < times; i++)
    await vi.waitFor(async () => expect((await view() as { nodes: Record<string, { status: string }> }).nodes.work.status).toBe("done"), { timeout: 3_000 });
};

it("compacts a continuing conversation into a handoff and seeds a fresh one", async () => {
  setRunSettings({ contextCompactPercent: 1 });
  const events = { handoffs: 0, seeded: false };
  const { projectDir, run, view } = await setup(worker(events));
  expect((await run.startRun(graph.name)).ok).toBe(true);
  await settle(view);
  const firstConv = (await view())!.nodes.work.conversationId;

  expect((await run.retryNode(graph.name, "work")).ok).toBe(true);
  await settle(view);

  const v = (await view())!;
  expect(v.nodes.work.conversationId).not.toBe(firstConv);
  expect(v.nodes.work.compactions).toHaveLength(1);
  expect(v.nodes.work.compactions![0]).toMatchObject({
    status: "done", attempt: 2, handoffFile: `.graph/${graph.name}/handoff/work.md`,
  });
  expect(events).toEqual({ handoffs: 1, seeded: true });
  expect(readFileSync(join(projectDir, ".graph", graph.name, "handoff", "work.md"), "utf8")).toContain("# Context handoff");
});

it("keeps the conversation when the model returns no handoff, and records the failure", async () => {
  setRunSettings({ contextCompactPercent: 1 });
  const events = { handoffs: 0, seeded: false };
  const { projectDir, run, view } = await setup(worker(events, null));
  expect((await run.startRun(graph.name)).ok).toBe(true);
  await settle(view);
  const firstConv = (await view())!.nodes.work.conversationId;

  expect((await run.retryNode(graph.name, "work")).ok).toBe(true);
  await settle(view);

  const v = (await view())!;
  expect(v.nodes.work.conversationId).toBe(firstConv);
  expect(v.nodes.work.compactions).toHaveLength(1);
  expect(v.nodes.work.compactions![0]).toMatchObject({ status: "failed", error: "the model did not return a handoff" });
  expect(events).toEqual({ handoffs: 1, seeded: false });
  expect(existsSync(join(projectDir, ".graph", graph.name, "handoff", "work.md"))).toBe(false);
});
