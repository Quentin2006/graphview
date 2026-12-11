import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { createEngine, type Engine } from "./engine.ts";
import type { Graph } from "../../shared/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let dir = "", dataDir = "", engine: Engine | undefined, app: ReturnType<typeof createApp> | undefined;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-subgraph-data-")); process.env.GRAPHVIEW_DATA_DIR = dataDir;
  dir = mkdtempSync(join(tmpdir(), "graphview-subgraph-")); mkdirSync(join(dir, ".graph", "nested"), { recursive: true });
});
afterEach(async () => { await engine?.close().catch(() => {}); engine = undefined; app = undefined; delete process.env.GRAPHVIEW_DATA_DIR; });

describe("subgraph engine flattening", () => {
  it("runs child leaves in the shared run and exposes a rollup", async () => {
    const { models, model } = nodeModels();
    const child: Graph = { name: "child", goal: "child work", version: 1, nodes: [{ id: "leaf", title: "leaf", prompt: "DIRECTIVE: WRITE child.txt|child; SUBMIT", input: { files: [] }, output: { files: ["child.txt"], summary: true } }], edges: [] };
    const graph: Graph = { name: "nested", goal: "parent", version: 1, defaultModel: `${model.provider}/${model.modelId}`, nodes: [
      { id: "sub", title: "sub", kind: "subgraph", prompt: "", input: { files: [] }, output: { files: ["child.txt"], summary: true }, subgraph: { graph: child, exits: [{ node: "leaf" }] } },
    ], edges: [] };
    writeFileSync(join(dir, ".graph", "nested", "graph.json"), JSON.stringify(graph));
    engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: model });
    const started = await app.request("/api/graphs/nested/run", { method: "POST" });
    expect(started.status).toBe(200);
    let live: any;
    for (let i = 0; i < 600; i++) {
      const response = await app.request("/api/graphs/nested");
      live = (await response.json() as any).live;
      if (live?.status === "done" || live?.status === "attention") break;
      await sleep(50);
    }
    expect(live.status).toBe("done");
    expect(live.nodes["sub--leaf"].status).toBe("done");
    expect(live.nodes.sub).toMatchObject({ status: "done", kind: "subgraph", subgraph: { depth: 1, counts: { done: 1 } } });
  });
});
