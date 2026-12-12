// Global admission across graphs: the server-wide cap holds, and a settle in one graph wakes another.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { resetRunSettings, setRunSettings } from "./settings.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}

/** A faux model: `ASK <text>` asks the user, `SUBMIT` finishes; a continuation replays after the answer. */
function askModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const textOf = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c)
    ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const reply = (ctx: { messages: Message[] }) => {
    const system = ctx.messages.find((m) => m.role === "system");
    const sys = system ? getSystemMessageText(system as any) : "";
    const actions = (/DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "").split(";").map((s) => s.trim()).filter(Boolean);
    const first = textOf(ctx.messages.find((m) => m.role === "user")?.content);
    const outputs = (/^# Your output contract([\s\S]*?)(?=\n\n|$)/m.exec(first)?.[1] ?? "")
      .split("\n").map((s) => s.trim().replace(/^- /, "")).filter((s) => s && !s.startsWith("Plus a written"));
    const action = actions[ctx.messages.filter((m) => m.role === "toolResult").length];
    if (action?.startsWith("ASK ")) return fauxAssistantMessage(fauxToolCall("ask_user", { question: action.slice(4) }), { stopReason: "toolUse" });
    return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs, summary: "done" }), { stopReason: "toolUse" });
  };
  faux.appendResponses(Array.from({ length: 2000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}

let dir: string, dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-gsched-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
  resetRunSettings();
});

const agent = (id: string): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ASK Continue ${id}?; SUBMIT`, input: { files: [] },
  output: { files: [], summary: true },
});
const graphOf = (name: string, count: number): Graph => ({
  name, goal: "global scheduler", version: 1, edges: [], nodes: Array.from({ length: count }, (_, i) => agent(`n${i + 1}`)),
});

async function setup(graphs: Graph[]) {
  const faux = askModels();
  dir = mkdtempSync(join(tmpdir(), "graphview-gsched-"));
  for (const graph of graphs) {
    mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
    writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${faux.model.provider}/${faux.model.modelId}` }, null, 2));
  }
  engine = await createEngine({ projectDir: dir, dataDir, models: faux.models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: faux.model });
}

const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: await res.json() as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string): Promise<LiveRunState | null> => (await json(`/api/graphs/${name}`)).body.live as LiveRunState | null;
const questions = async (name: string) => (await view(name))?.inbox.filter((i) => i.kind === "question" && !i.resolved) ?? [];
const running = async (names: string[]) => {
  let n = 0;
  for (const name of names) n += Object.values((await view(name))?.nodes ?? {}).filter((r) => r.status === "running").length;
  return n;
};

describe("global scheduler", () => {
  it("holds one server-wide cap across two graphs and wakes a starved graph when another settles", async () => {
    setRunSettings({ globalSchedulerEnabled: true, parallelCap: 10, globalParallelCap: 3, maxAttempts: 5 });
    await setup([graphOf("ga", 4), graphOf("gb", 4)]);
    const names = ["ga", "gb"];
    expect((await post("/api/graphs/ga/run")).status).toBe(200);
    expect((await post("/api/graphs/gb/run")).status).toBe(200);
    await until("three nodes run across both graphs", async () => (await running(names)) === 3);
    // Never more than the global cap while both graphs have waiting work.
    for (let i = 0; i < 5; i++) { expect(await running(names)).toBeLessThanOrEqual(3); await sleep(50); }
    const answered = new Set<string>();
    for (;;) {
      const views = await Promise.all(names.map(async (name) => ({ name, run: await view(name) })));
      if (views.every((v) => v.run?.status === "done")) break;
      let answeredOne = false;
      for (const { name, run } of views) {
        const item = run?.inbox.find((i) => i.kind === "question" && !i.resolved && !answered.has(`${name}/${i.node}/${i.taskId}`));
        if (!item) continue;
        answered.add(`${name}/${item.node}/${item.taskId}`);
        expect((await post(`/api/graphs/${name}/nodes/${item.node}/answer`, { taskId: item.taskId, text: "continue" })).status).toBe(200);
        answeredOne = true;
        break;
      }
      if (!answeredOne) await sleep(25);
    }
    for (const name of names) {
      const run = await view(name);
      expect(run?.nodes && Object.values(run.nodes).every((n) => n.status === "done")).toBe(true);
    }
  }, 60_000);
});
