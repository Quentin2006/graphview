import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { createEngine, type Engine } from "./engine.ts";
import { normalizeRunDoc } from "./run.ts";
import { setRunSettings } from "./settings.ts";
import type { Graph, GraphEdge, GraphNode } from "../../shared/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}

let dir = "", dataDir = "", engine: Engine | undefined, app: ReturnType<typeof createApp> | undefined;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-subgraph-data-")); process.env.GRAPHVIEW_DATA_DIR = dataDir;
  dir = mkdtempSync(join(tmpdir(), "graphview-subgraph-"));
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined; app = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
  setRunSettings(undefined);
});

const agentNode = (id: string, directive: string): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: [] }, output: { files: [], summary: true },
});
const subgraphNode = (id: string, child: Graph, exits: string[]): GraphNode => ({
  id, title: id, kind: "subgraph", prompt: "", input: { files: [] }, output: { files: [], summary: true },
  subgraph: { graph: child, exits: exits.map((node) => ({ node })) },
});
const graphOf = (name: string, nodes: GraphNode[], edges: GraphEdge[] = []): Graph => ({ name, goal: name, version: 1, nodes, edges });

let modelRef: string | undefined;
const writeGraph = (graph: Graph) => {
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: modelRef }));
};
async function setup(graph: Graph) {
  const { models, model } = nodeModels();
  modelRef = `${model.provider}/${model.modelId}`;
  writeGraph(graph);
  engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
}
const view = async (name: string): Promise<any> => (await (await app!.request(`/api/graphs/${name}`)).json() as any).live;
const post = (path: string, body: unknown = {}) => app!.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const waitStatus = (name: string, status: string) => until(`run ${name} to be ${status}`, async () => {
  const v = await view(name);
  return v?.status === status ? v : null;
});

describe("subgraph engine flattening", () => {
  it("runs child leaves in the shared run and exposes a rollup", async () => {
    const child = graphOf("child", [agentNode("leaf", "SUBMIT")]);
    await setup(graphOf("nested", [subgraphNode("sub", child, ["leaf"])]));
    expect((await post("/api/graphs/nested/run")).status).toBe(200);
    const live = await waitStatus("nested", "done");
    expect(live.nodes["sub--leaf"].status).toBe("done");
    expect(live.nodes.sub).toMatchObject({ status: "done", kind: "subgraph", subgraph: { depth: 1, counts: { done: 1 } } });
  });

  it("keeps a real node's view when its id equals a nested subgraph's qualified id", async () => {
    const mid = graphOf("mid", [subgraphNode("inner", graphOf("inner", [agentNode("leaf", "SUBMIT")]), ["leaf"])]);
    // "sub--inner" is a legal root node id and also the nested subgraph's design id.
    await setup(graphOf("collide", [agentNode("sub--inner", "SUBMIT"), subgraphNode("sub", mid, ["inner"])]));
    expect((await post("/api/graphs/collide/run")).status).toBe(200);
    const live = await waitStatus("collide", "done");
    expect(live.nodes["sub--inner"]).toMatchObject({ status: "done" });
    expect(live.nodes["sub--inner"].subgraph).toBeUndefined(); // the real agent's view, not the inner rollup
    expect(live.nodes.sub.subgraph.counts).toEqual({ done: 1 }); // only sub's own leaf, not the root node
  }, 60_000);

  it("retries a real node whose id equals a nested subgraph's design id", async () => {
    const bad: GraphNode = { ...agentNode("sub--inner", "SUBMIT"), model: "nope/nope" };
    const mid = graphOf("mid", [subgraphNode("inner", graphOf("inner", [agentNode("leaf", "SUBMIT")]), ["leaf"])]);
    await setup(graphOf("collide-retry", [bad, subgraphNode("sub", mid, ["inner"])]));
    expect((await post("/api/graphs/collide-retry/run")).status).toBe(200);
    const waiting = await waitStatus("collide-retry", "attention");
    expect(waiting.nodes["sub--inner"].status).toBe("failed");
    // The real record wins over the nested subgraph metadata: Retry reaches the root node, not the subtree.
    writeGraph(graphOf("collide-retry", [agentNode("sub--inner", "SUBMIT"), subgraphNode("sub", mid, ["inner"])]));
    expect((await post("/api/graphs/collide-retry/nodes/sub--inner/retry")).status).toBe(200);
    const done = await waitStatus("collide-retry", "done");
    expect(done.nodes["sub--inner"].status).toBe("done");
  }, 60_000);

  it("runs from a real node whose id equals a nested subgraph's design id", async () => {
    setRunSettings({ maxAttempts: 1 });
    const failing: GraphNode = { ...agentNode("sub--inner", "SUBMIT"), output: { files: [], summary: true, check: "test -f missing.txt" } };
    const mid = graphOf("mid", [subgraphNode("inner", graphOf("inner", [agentNode("leaf", "SUBMIT")]), ["leaf"])]);
    await setup(graphOf("collide-fromhere", [failing, subgraphNode("sub", mid, ["inner"])]));
    expect((await post("/api/graphs/collide-fromhere/run")).status).toBe(200);
    await waitStatus("collide-fromhere", "attention");
    writeGraph(graphOf("collide-fromhere", [agentNode("sub--inner", "SUBMIT"), subgraphNode("sub", mid, ["inner"])]));
    const res = await post("/api/graphs/collide-fromhere/nodes/sub--inner/run-from-here");
    expect(res.status).toBe(200);
    // Only the real root node resets; the nested subtree is not downstream of it.
    expect((await res.json() as any).reset).toEqual(["sub--inner"]);
    const done = await waitStatus("collide-fromhere", "done");
    expect(done.nodes["sub--inner"].status).toBe("done");
  }, 60_000);

  it("maps Retry on a subgraph to its failed child records", async () => {
    const bad = { ...agentNode("leaf", "SUBMIT"), model: "nope/nope" };
    await setup(graphOf("retry", [subgraphNode("sub", graphOf("child", [bad]), ["leaf"])]));
    expect((await post("/api/graphs/retry/run")).status).toBe(200);
    const waiting = await waitStatus("retry", "attention");
    expect(waiting.nodes["sub--leaf"].status).toBe("failed");
    // Fix the model, then the subgraph-level Retry must reach the failed child record.
    writeGraph(graphOf("retry", [subgraphNode("sub", graphOf("child", [agentNode("leaf", "SUBMIT")]), ["leaf"])]));
    expect((await post("/api/graphs/retry/nodes/sub/retry")).status).toBe(200);
    const done = await waitStatus("retry", "done");
    expect(done.nodes["sub--leaf"].status).toBe("done");
  }, 60_000);

  it("maps Run from here on a subgraph to its child records only", async () => {
    setRunSettings({ maxAttempts: 1 });
    const failing: GraphNode = { ...agentNode("leaf", "SUBMIT"), output: { files: [], summary: true, check: "test -f missing.txt" } };
    const mid = graphOf("mid", [subgraphNode("inner", graphOf("inner", [failing]), ["leaf"])]);
    const root = () => graphOf("fromhere", [agentNode("sub--inner", "SUBMIT"), subgraphNode("sub", mid, ["inner"])]);
    await setup(root());
    expect((await post("/api/graphs/fromhere/run")).status).toBe(200);
    await waitStatus("fromhere", "attention");
    // Fix the check so the rerun can finish, then reset only the subgraph's own records.
    const fixed = graphOf("mid", [subgraphNode("inner", graphOf("inner", [agentNode("leaf", "SUBMIT")]), ["leaf"])]);
    writeGraph(graphOf("fromhere", [agentNode("sub--inner", "SUBMIT"), subgraphNode("sub", fixed, ["inner"])]));
    const res = await post("/api/graphs/fromhere/nodes/sub/run-from-here");
    expect(res.status).toBe(200);
    // The root node "sub--inner" shares the prefix but is not a member of "sub".
    expect((await res.json() as any).reset).toEqual(["sub--inner--leaf"]);
    const done = await waitStatus("fromhere", "done");
    expect(done.nodes["sub--inner--leaf"].status).toBe("done");
  }, 60_000);

  it("attributes a token stop to the deepest over-budget subgraph", async () => {
    setRunSettings({ tokenStopAt: 1, parallelCap: 1 });
    const mid = graphOf("mid", [subgraphNode("inner", graphOf("inner", [agentNode("leaf", "SUBMIT")]), ["leaf"])]);
    await setup(graphOf("budget", [subgraphNode("sub", mid, ["inner"]), agentNode("tail", "SUBMIT")], [{ from: "sub", to: "tail", label: "x" }]));
    expect((await post("/api/graphs/budget/run")).status).toBe(200);
    const paused = await waitStatus("budget", "paused");
    expect(paused.budget).toBe("stop");
    expect(paused.notes.some((n: string) => n.includes('Deepest over-budget subgraph: "sub--inner"'))).toBe(true);
  }, 60_000);

  it("normalizes subgraph metadata: empty by default, existing entries kept", () => {
    expect(normalizeRunDoc({})?.subgraphs).toEqual({});
    const info = { sub: { prefix: "sub--", depth: 1, exits: ["sub--leaf"], nodes: ["sub--leaf"] } };
    expect(normalizeRunDoc({ subgraphs: info })?.subgraphs).toEqual(info);
  });
});
