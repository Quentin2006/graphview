// B13: every graph.json save appends a bounded revision; restore appends a new one; runs pin theirs.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { applyProposal, createEditGraphHandler, createProposeHandler, writeArchitect } from "./architect.ts";
import { getGraphRevision, graphHash, listGraphRevisions, recordGraphRevision } from "./graph-revisions.ts";
import { normalizeRunDoc } from "./engine/run.ts";
import { createEngine, type Engine } from "./engine/engine.ts";
import { nodeModels } from "./testing/nodemodels.ts";
import type { Graph, GraphNode } from "../shared/types.ts";
import { MAX_GRAPH_REVISIONS } from "../shared/graph-revisions.ts";

const node = (id: string): GraphNode => ({
  id, title: id, prompt: `Do ${id}.`, input: { files: [] }, output: { files: [`${id}.txt`], summary: true },
});
const graph = (version: number, goal = "Ship it", nodes: GraphNode[] = [node("a")]): Graph => ({
  name: "g1", goal, version, nodes, edges: [],
});

let projectDir: string;
let dataDir: string;
let app: ReturnType<typeof createApp>;
let engine: Engine | undefined;
const graphPath = () => join(projectDir, ".graph", "g1", "graph.json");
const onDisk = (): Graph => JSON.parse(readFileSync(graphPath(), "utf8")) as Graph;

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "graphview-revisions-proj-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-revisions-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  mkdirSync(join(projectDir, ".graph", "g1"), { recursive: true });
  writeFileSync(graphPath(), JSON.stringify(graph(1), null, 2) + "\n");
  app = createApp({ projectDir });
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

const put = (g: Graph) => app.request("/api/graphs/g1", {
  method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(g),
});

describe("revision storage", () => {
  it("a user PUT appends a revision; re-recording identical content is a no-op", async () => {
    expect(await listGraphRevisions(projectDir, "g1")).toEqual([]);
    expect((await put(graph(1, "Ship it", [node("a"), node("b")]))).status).toBe(200);
    const revs = await listGraphRevisions(projectDir, "g1");
    expect(revs).toHaveLength(1);
    expect(revs[0]).toMatchObject({ version: 2, source: "user", hash: graphHash(onDisk()) });
    // identical consecutive content does not grow history
    await recordGraphRevision(projectDir, "g1", onDisk(), "user");
    expect(await listGraphRevisions(projectDir, "g1")).toHaveLength(1);
  });

  it("history is bounded to the last 100 revisions", async () => {
    for (let v = 1; v <= MAX_GRAPH_REVISIONS + 5; v++) {
      await recordGraphRevision(projectDir, "g1", graph(v, `goal ${v}`), "user");
    }
    const revs = await listGraphRevisions(projectDir, "g1");
    expect(revs).toHaveLength(MAX_GRAPH_REVISIONS);
    expect(revs[0].version).toBe(6);
    expect(revs.at(-1)?.version).toBe(MAX_GRAPH_REVISIONS + 5);
  });

  it("architect edit_graph and proposal apply record their sources", async () => {
    await writeArchitect(projectDir, "g1", { conversationId: 7, goal: "x", model: "fx/big" });
    const edited = await createEditGraphHandler(projectDir)("g1", { ...graph(1), nodes: [node("a"), node("arch")] });
    expect(edited.ok).toBe(true);
    expect((await listGraphRevisions(projectDir, "g1")).at(-1)?.source).toBe("architect");

    expect((await createProposeHandler(projectDir)(7, { ...graph(2, "applied goal") })).ok).toBe(true);
    // propose was built on the edited v2; applying it must succeed and record source "apply"
    expect((await applyProposal(projectDir, "g1", null, () => {})).ok).toBe(true);
    const revs = await listGraphRevisions(projectDir, "g1");
    expect(revs.at(-1)).toMatchObject({ source: "apply", version: 3 });
    expect(onDisk().goal).toBe("applied goal");
  });
});

describe("revision API", () => {
  it("lists newest first with the current hash, views one, and restore appends a new revision without rewriting history", async () => {
    await put(graph(1, "Ship it", [node("a"), node("b")])); // v2
    await put({ ...graph(2, "second"), nodes: [node("a")] }); // v3
    const before = await listGraphRevisions(projectDir, "g1");
    expect(before).toHaveLength(2);

    const list = await (await app.request("/api/graphs/g1/revisions")).json() as any;
    expect(list.revisions.map((r: any) => r.version)).toEqual([3, 2]);
    expect(list.currentHash).toBe(graphHash(onDisk()));
    expect(list.revisions[0].graph).toBeUndefined();

    const first = before[0];
    const view = await (await app.request(`/api/graphs/g1/revisions/${first.id}`)).json() as any;
    expect(view.revision.graph.nodes.map((n: any) => n.id)).toEqual(["a", "b"]);

    const restored = await app.request(`/api/graphs/g1/revisions/${first.id}/restore`, { method: "POST" });
    expect(restored.status).toBe(200);
    const body = await restored.json() as any;
    expect(body.graph.version).toBe(4);
    expect(onDisk().nodes.map((n) => n.id)).toEqual(["a", "b"]);

    const after = await listGraphRevisions(projectDir, "g1");
    expect(after).toHaveLength(3);
    expect(after[0].hash).toBe(before[0].hash); // history never rewritten
    expect(after.at(-1)).toMatchObject({ source: "restore", version: 4, restoredFrom: first.id });
    expect((await getGraphRevision(projectDir, "g1", first.id))?.hash).toBe(first.hash);
    expect((await app.request("/api/graphs/g1/revisions/deadbeef")).status).toBe(404);
  });

  it("old run docs without a pin normalize fine; a pin survives normalization", () => {
    const old = normalizeRunDoc({ status: "paused", nodes: {} } as any, projectDir);
    expect(old?.graphPin).toBeNull();
    const pinned = normalizeRunDoc({
      status: "paused", nodes: {},
      graphPin: { hash: "abc", revisionId: "abc", version: 2, at: "2026-01-01T00:00:00.000Z" },
    } as any, projectDir);
    expect(pinned?.graphPin).toEqual({ hash: "abc", revisionId: "abc", version: 2, at: "2026-01-01T00:00:00.000Z" });
    const bogus = normalizeRunDoc({ status: "paused", nodes: {}, graphPin: { hash: 1 } } as any, projectDir);
    expect(bogus?.graphPin).toBeNull();
  });
});

describe("per-run pinning", () => {
  it("startRun pins the current revision, the pin survives an engine restart, and a later save makes the pin stale", async () => {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: projectDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: projectDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: projectDir });
    writeFileSync(join(projectDir, "README.md"), "hi\n");
    execFileSync("git", ["add", "-A"], { cwd: projectDir });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: projectDir });
    const g: Graph = { ...graph(1), defaultModel: "faux/faux-1", nodes: [{ ...node("a"), prompt: "DIRECTIVE: WRITE a.txt|done; SUBMIT" }] };
    writeFileSync(graphPath(), JSON.stringify(g, null, 2) + "\n");

    const start = async () => {
      const { models } = nodeModels();
      engine = await createEngine({ projectDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
      app = createApp({ projectDir, engine, defaultModel: { provider: "faux", modelId: "faux-1" } });
      return engine;
    };
    await start();
    expect(await engine!.run.startRun("g1")).toEqual({ ok: true });
    const pinned = (await engine!.run.runView("g1"))?.graphPin;
    expect(pinned).toMatchObject({ version: 1 });
    expect(pinned?.hash).toBe((await listGraphRevisions(projectDir, "g1")).at(-1)?.hash);
    await engine!.run.pauseRun("g1");
    const closeEngine = async () => { await engine?.close().catch(() => {}); engine = undefined; };
    await closeEngine();

    await start(); // restart: same stored doc, same pin
    expect((await engine!.run.runView("g1"))?.graphPin).toEqual(pinned);
    await closeEngine();

    // graph changes after the run: current hash no longer matches the pin
    const plain = createApp({ projectDir });
    expect((await plain.request("/api/graphs/g1", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...g, nodes: [...g.nodes, node("b")] }),
    })).status).toBe(200);
    const list = await (await plain.request("/api/graphs/g1/revisions")).json() as any;
    expect(list.currentHash).not.toBe(pinned?.hash);
  }, 60_000);
});
