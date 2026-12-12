// Legacy run docs: versions of Graphview before kind/workspace/join support stored a smaller RunDoc shape.
// pi-durable does NOT merge initial() into an existing doc, so reads must normalize and startup must migrate.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createApp } from "../app.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { createEngine, type Engine } from "./engine.ts";
import { normalizeRunDoc, resetRunDocNormalizedNodesForTests, runDocNormalizedNodesForTests, RunDoc } from "./run.ts";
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
let models: ReturnType<typeof nodeModels>["models"];
let model: ReturnType<typeof nodeModels>["model"];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-legacy-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  dir = mkdtempSync(join(tmpdir(), "graphview-legacy-"));
  mkdirSync(join(dir, ".graph"), { recursive: true });
  const nm = nodeModels();
  models = nm.models;
  model = nm.model;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  for (const k of ["GRAPHVIEW_DATA_DIR"]) delete process.env[k];
});

const agent = (id: string, directive: string, outputs: string[]): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: [] }, output: { files: outputs, summary: true },
});
const graph: Graph = {
  name: "old", goal: "legacy run", version: 1, 
  nodes: [agent("a", "WRITE src/a.ts|legacy; SUBMIT", ["src/a.ts"]), agent("b", "WRITE src/b.ts|legacy; SUBMIT", ["src/b.ts"])],
  edges: [{ from: "a", to: "b", label: "src/a.ts" }],
};

const startEngine = async () => {
  await engine?.close();
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
};

const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string) => (await json(`/api/graphs/${name}`)).body.live as LiveRunState | null;

/** Seed an old-shape RunDoc straight into the storage while no engine owns it. */
async function seedLegacyDoc(name: string, segments?: unknown[]): Promise<void> {
  const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    await harness.commit(async (tx) => {
      // tx.doc() creates the doc with today's initial(); strip it down to the old shape.
      const doc = await tx.doc(RunDoc, name, name) as any;
      for (const k of ["schemaVersion", "forks", "joins", "pendingJoins", "cleanedJoins", "runId", "startedAt"]) delete doc[k];
      doc.runTaskId = null;
      doc.status = "done";
      doc.pokeSeq = 3;
      doc.inbox = [];
      doc.nodes = {
        a: {
          status: "done", conversationId: 41, finishedAt: "2025-01-01T00:00:00.000Z", summary: "old summary",
          outputFiles: ["src/a.ts"], pr: { state: "open", reviewKey: "orphan" }, reviewRounds: 2, failure: null, seq: 1, notifyKey: "node.a.1", submitted: true, nextNotes: null,
          ...(segments ? { segments } : {}),
        },
        b: {
          status: "failed", conversationId: 42, finishedAt: "2025-01-01T00:01:00.000Z", summary: null,
          outputFiles: null, failure: "old failure", seq: 1, notifyKey: "node.b.1", submitted: true, nextNotes: null,
        },
      };
    }, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}

async function storedDoc(name: string): Promise<any> {
  const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    return await harness.snapshot(RunDoc, name, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}

describe("legacy run docs", () => {
  it("normalizes a pre-B19 doc: no replan, empty proposals, partial fields defaulted", () => {
    const preB19 = {
      runTaskId: 1, status: "running" as const, pokeSeq: 0, nodes: {}, inbox: [], forks: {}, joins: {},
      pendingJoins: [], cleanedJoins: [], lanes: {}, notes: [], graphBranch: null, baseBranch: null,
      baseCommit: null, graphStart: null, graphPr: null, finishedAt: null, previousStatus: null, actions: [],
    };
    const doc = normalizeRunDoc(preB19)!;
    expect(doc.replan).toBeUndefined();
    expect(doc.nodeProposals).toEqual([]);
    const partial = normalizeRunDoc({
      ...preB19,
      replan: { pending: [{ node: "a", seq: 3 }] } as any,
      nodeProposals: [{ id: "p1", fromNode: "a", status: "pending" }] as any,
    })!;
    expect(partial.replan).toEqual({ pending: [{ node: "a", seq: 3 }], active: null, handled: {}, plans: 0, added: 0 });
    expect(partial.nodeProposals).toHaveLength(1);
  });

  it("normalizes readinessOverrides: missing becomes [], malformed entries are dropped", () => {
    const base = {
      runTaskId: 1, status: "running" as const, pokeSeq: 0, nodes: {}, inbox: [], forks: {}, joins: {},
      pendingJoins: [], cleanedJoins: [], lanes: {}, notes: [], graphBranch: null, baseBranch: null,
      baseCommit: null, graphStart: null, graphPr: null, finishedAt: null, previousStatus: null, actions: [],
    };
    expect(normalizeRunDoc(base)!.readinessOverrides).toEqual([]);
    const good = { node: "m", fingerprint: "fp", at: "2026-01-01T00:00:00.000Z", reason: "override" };
    const doc = normalizeRunDoc({ ...base, readinessOverrides: [good, null, "x", { node: "m" }, { ...good, at: 3 }] } as any)!;
    expect(doc.readinessOverrides).toEqual([good]);
    expect(normalizeRunDoc({ ...base, readinessOverrides: "nope" } as any)!.readinessOverrides).toEqual([]);
  });

  it("migrates readinessOverrides once at startup: missing field becomes [] in the stored doc", async () => {
    mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
    writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify(graph, null, 2));
    await seedLegacyDoc(graph.name);
    // Strip the field the way a pre-v4 doc would not have it, then start the engine.
    const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
    const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
    try {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(RunDoc, graph.name, graph.name) as any;
        delete doc.readinessOverrides;
        delete doc.schemaVersion;
      }, BACKGROUND_CONTEXT);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
      await storage.close(BACKGROUND_CONTEXT).catch(() => {});
    }
    await startEngine();
    const migrated = await storedDoc(graph.name);
    expect(migrated.schemaVersion).toBeGreaterThan(0);
    expect(migrated.readinessOverrides).toEqual([]);
    // The upgrade is once-only: a later action-only commit does not re-normalize nodes.
    resetRunDocNormalizedNodesForTests();
    await engine!.run.recordAction(graph.name, { tool: "test", title: "test action", reasoning: "", details: "" });
    expect(runDocNormalizedNodesForTests()).toBe(0);
    expect((await storedDoc(graph.name)).readinessOverrides).toEqual([]);
  });

  it("runView and GET /api/graphs see an old done run; a never-run graph stays draft", async () => {
    mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
    writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
    mkdirSync(join(dir, ".graph", "never"), { recursive: true });
    writeFileSync(join(dir, ".graph", "never", "graph.json"), JSON.stringify({ ...graph, name: "never", nodes: [agent("x", "SUBMIT", [])], edges: [] }, null, 2));
    await seedLegacyDoc(graph.name);

    // Before the fix, toView throws on doc.joins[id]; liveOf swallows it and the graph lists as draft.
    await startEngine();
    expect(await engine!.run.runView(graph.name)).toMatchObject({ status: "done" });
    const v = await view(graph.name);
    expect(v?.status).toBe("done");
    expect(Object.values(v?.nodes ?? {}).map((n: any) => n.status)).toEqual(["done", "failed"]);
    const list = (await json("/api/graphs")).body;
    expect(list.find((g: any) => g.name === "old").status).toBe("done");
    expect(list.find((g: any) => g.name === "never").status).toBe("draft");
  });

  it("logs a run view failure once per graph instead of silently showing draft", async () => {
    mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
    writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify(graph, null, 2));
    await startEngine();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(engine!.run, "sidebarView").mockRejectedValue(new Error("boom"));
    await json("/api/graphs");
    await json("/api/graphs");
    expect(warn.mock.calls.filter(([msg]) => String(msg).includes("old") && String(msg).includes("boom"))).toHaveLength(1);
  });

  it("migrates the stored doc at startup and can retry an old node", async () => {
    mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
    writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
    await seedLegacyDoc(graph.name);

    await startEngine();
    const migrated = await storedDoc(graph.name);
    // A run that never started has no run id; the field is only minted with the run task.
    expect(migrated.runId).toBeNull();
    expect(migrated.forks).toEqual({});
    expect(migrated.joins).toEqual({});
    expect(migrated.pendingJoins).toEqual([]);
    expect(migrated.cleanedJoins).toEqual([]);
    expect(migrated.nodes.a).toMatchObject({ kind: "agent", workspace: "main", workspaceDir: dir, attempt: 1, maxAttempts: 10, exitCode: null, commandTaskId: null, reviewSnapshot: null, acceptedSha: null, defHash: null, origin: null });
    expect(migrated.nodes.a).not.toHaveProperty("pr");
    expect(migrated.nodes.a).not.toHaveProperty("reviewRounds");
    expect(migrated.nodes.b).toMatchObject({ kind: "agent", attempt: 1, maxAttempts: 10 });

    expect((await post("/api/graphs/old/nodes/b/retry")).status).toBe(200);
    const done = await until("old graph to run again", async () => {
      const v = await view("old");
      return v?.status === "done" ? v : null;
    }, 60_000);
    expect(Object.values(done.nodes).map((n) => n.status)).toEqual(["done", "done"]);
    expect(done.runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(done.nodes.b.conversationId).not.toBe(42); // a fresh node session, not the old one
    expect(done.nodes.b.summary).toMatch(/done:/);
  });

  it("mints a run id for a legacy doc without wiping the segments it already recorded", async () => {
    mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
    writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
    const kept = [{ attempt: 1, startedAt: "2025-01-01T00:00:00.000Z", endedAt: "2025-01-01T00:00:05.000Z", endReason: "done" }];
    await seedLegacyDoc(graph.name, kept);

    await startEngine();
    const view0 = await view(graph.name); // runView normalizes but does not mint
    expect(view0?.runId).toBeUndefined();

    expect((await post("/api/graphs/old/nodes/b/retry")).status).toBe(200);
    const running = await until("the legacy doc to mint a run id", async () => {
      const v = await view("old");
      return v?.runId ? v : undefined;
    }, 60_000);
    expect(running.nodes.a.segments).toEqual(kept); // the node that did not re-run keeps its timing
    expect(running.startedAt).toBeDefined();
  });

  it("normalizes an old doc once, not on every later commit", async () => {
    mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
    writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify(graph, null, 2));
    await seedLegacyDoc(graph.name);

    await startEngine();
    expect((await storedDoc(graph.name)).schemaVersion).toBeGreaterThan(0); // startup upgraded the doc

    // A commit that only touches the action log must not walk every node (or write
    // their defaults back) again: the upgrade runs once per loaded old doc.
    resetRunDocNormalizedNodesForTests();
    await engine!.run.recordAction(graph.name, { tool: "test", title: "test action", reasoning: "", details: "" });
    expect(runDocNormalizedNodesForTests()).toBe(0);
  });
});
