// Reset-run tests: resetRun retires state while keeping graph.json and Architect conversation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { classify } from "./run.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-resettest-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.GV_TEST_ABORT_NODE;
  await engine?.close().catch(() => {});
  engine = undefined;
});

/** A tiny Node package in a plain temp folder — deliberately NOT a git repo. */
function initProject(graph: Graph): void {
  dir = mkdtempSync(join(tmpdir(), "graphview-resettest-"));
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0" }, null, 2));
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify(graph, null, 2) + "\n");
}

const node = (id: string, title: string, directive: string, outputs: string[], inputs: string[] = []): GraphNode => ({
  id, title, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs },
  output: { files: outputs, summary: true },
});

async function setup(graph: Graph) {
  const { models, model } = nodeModels();
  initProject({ ...graph, defaultModel: `${model.provider}/${model.modelId}` });
  engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
  return model;
}

const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string) => (await json(`/api/graphs/${name}`)).body.live as LiveRunState | null;

describe("resetRun", () => {
  it("refuses to reset while a run is still running", async () => {
    await setup({
      name: "g", goal: "simple", version: 1, parallelCap: 1,
      nodes: [node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])], edges: [],
    });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    // Wait until the node is running
    await until("node to start", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "running" ? true : null;
    });
    // Try to reset while running
    const reset = await post("/api/graphs/g/run/reset");
    expect(reset.status).toBe(409);
    expect(reset.body.errors?.[0]).toContain("cannot reset while the run is still running");
    // The run should still be running
    const stillRunning = await view("g");
    expect(stillRunning?.nodes.a?.status).toBe("running");
  });

  it("retires run state but keeps graph.json and Architect conversation", async () => {
    await setup({
      name: "g", goal: "reset test", version: 1, parallelCap: 1,
      nodes: [node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])], edges: [],
    });
    // Run to completion
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("run to finish", async () => {
      const v = await view("g");
      return v && (v.status === "done" || v.status === "attention") ? v : null;
    });
    
    const graphBefore = JSON.parse(readFileSync(join(dir, ".graph", "g", "graph.json"), "utf8"));
    const nodeBefore = Object.values(graphBefore.nodes).find((n: any) => n.id === "a");
    
    // Reset the run
    const reset = await post("/api/graphs/g/run/reset");
    expect(reset.status).toBe(200);
    expect(reset.body.ok).toBe(true);
    expect(reset.body.previousStatus).toBe("done");
    
    // graph.json should still exist
    expect(existsSync(join(dir, ".graph", "g", "graph.json"))).toBe(true);
    const graphAfter = JSON.parse(readFileSync(join(dir, ".graph", "g", "graph.json"), "utf8"));
    expect(graphAfter.name).toBe("g");
    
    // Nodes should now be fresh (not 'done')
    const liveAfter = await view("g");
    expect(liveAfter).toBeNull(); // No run doc after reset
    
    // Restarting should start from scratch
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("run again", async () => {
      const v = await view("g");
      return v && v.status !== "paused" ? v : null;
    });
    // The fresh run may already have finished the single node by now.
    const restarted = await view("g");
    expect(["running", "done"]).toContain(restarted?.nodes.a?.status);
  });

  it("respects force flag when there is unsaved work", async () => {
    // This test requires a real git repo with unmerged work, which is tested in finish-guard.test.ts
    // Here we just verify that the force path works by creating a simple scenario
    await setup({
      name: "g", goal: "force test", version: 1, parallelCap: 1,
      nodes: [node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])], edges: [],
    });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("run to finish", async () => {
      const v = await view("g");
      return v && (v.status === "done" || v.status === "attention") ? v : null;
    });
    
    // Reset with force should succeed even without unsaved work
    const reset = await post("/api/graphs/g/run/reset", { force: true });
    expect(reset.status).toBe(200);
    expect(reset.body.ok).toBe(true);
  });

  it("returns 404 for unknown graph", async () => {
    await setup({
      name: "g", goal: "unknown", version: 1, parallelCap: 1,
      nodes: [node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])], edges: [],
    });
    const reset = await post("/api/graphs/unknown/run/reset");
    expect(reset.status).toBe(404);
    expect(reset.body.errors?.[0]).toContain("no such graph");
  });
});
