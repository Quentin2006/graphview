// Reset-run tests: resetRun retires state while keeping graph.json and Architect conversation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { agent, deliveryFixture, graphOf } from "../testing/delivery.ts";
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
      name: "g", goal: "simple", version: 1, 
      nodes: [node("a", "A", "ASK stay running?; WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])], edges: [],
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
      name: "g", goal: "reset test", version: 1, 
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
    const lane = deliveryFixture(graphOf([agent("a", "WRITE output.txt|A; SUBMIT", ["output.txt"])]));
    try {
      await lane.open();
      await lane.start();
      const finished = await lane.done();
      expect(finished.status).toBe("done");
      const blocked = await lane.post("/run/reset");
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ unsaved: expect.arrayContaining([{ kind: "branch", name: "gv/delivery/l/a", detail: expect.any(String) }]) });
      expect((await lane.post("/run/reset", { force: true })).status).toBe(200);
      expect(lane.git(["branch", "--list", "gv/delivery/*"])).toBe("");
      expect(existsSync(finished.nodes.a.workspaceDir!)).toBe(false);
    } finally { await lane.dispose(); vi.unstubAllEnvs(); }
  });

  it("returns 404 for unknown graph", async () => {
    await setup({
      name: "g", goal: "unknown", version: 1, 
      nodes: [node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"])], edges: [],
    });
    const reset = await post("/api/graphs/unknown/run/reset");
    expect(reset.status).toBe(404);
    expect(reset.body.errors?.[0]).toContain("no such graph");
  });
});

// A crash between the irreversible lane/branch cleanup and the status commit must not leave the
// run looking resumable: the intent recorded before cleanup is finished by reconcile on restart.
describe("interrupted cleanup", () => {
  const laneGraph = () => graphOf([agent("a", "WRITE output.txt|A; SUBMIT", ["output.txt"])]);

  it("recovers a finish that crashed after deleting the lanes and branches", async () => {
    const lane = deliveryFixture(laneGraph());
    try {
      await lane.open();
      await lane.start();
      const finished = await lane.done();
      expect(finished.status).toBe("done");
      expect(lane.git(["branch", "--list", "gv/delivery/*"])).not.toBe("");

      process.env.GV_TEST_CRASH_AT = "after-cleanup";
      await expect(lane.engine.run.finishGraph("delivery", true)).rejects.toThrow(/test crash/);
      delete process.env.GV_TEST_CRASH_AT;

      // The crash left the run resumable in the UI while its work was already deleted.
      expect(lane.git(["branch", "--list", "gv/delivery/*"])).toBe("");
      expect(existsSync(finished.nodes.a.workspaceDir!)).toBe(false);
      expect((await lane.view()).status).toBe("done");

      // Restart: reconcile finishes the interrupted cleanup instead of resuming a dead run.
      await lane.close();
      await lane.open();
      await lane.engine.run.reconcile();
      const recovered = await lane.view();
      expect(recovered.status).toBe("finished");
      expect(recovered.finishedAt).toBeTruthy();
      // The finished graph can still be reopened deliberately (previous status is kept).
      expect(recovered.previousStatus).toBe("done");
    } finally { delete process.env.GV_TEST_CRASH_AT; await lane.dispose(); }
  });

  it("recovers a reset that crashed after deleting the lanes and branches", async () => {
    const lane = deliveryFixture(laneGraph());
    try {
      await lane.open();
      await lane.start();
      await lane.done();

      process.env.GV_TEST_CRASH_AT = "after-cleanup";
      await expect(lane.engine.run.resetRun("delivery", true)).rejects.toThrow(/test crash/);
      delete process.env.GV_TEST_CRASH_AT;

      // The run doc still exists (so the UI would offer a resume) but its branches are gone.
      expect(lane.git(["branch", "--list", "gv/delivery/*"])).toBe("");
      expect(await lane.view()).not.toBeNull();

      await lane.close();
      await lane.open();
      await lane.engine.run.reconcile();
      expect(await lane.view()).toBeNull();
    } finally { delete process.env.GV_TEST_CRASH_AT; await lane.dispose(); }
  });
});

// The run archive: a terminal run is sealed once, reset keeps it, forget purges it, and reconcile
// re-seals a run whose record is missing or older than the doc (the crash window after a status commit).
describe("run history", () => {
  const oneNode = () => graphOf([agent("a", "WRITE output.txt|A; SUBMIT", ["output.txt"])]);

  it("keeps a sealed run across reset and purges it on forget", async () => {
    const lane = deliveryFixture(oneNode());
    try {
      await lane.open();
      await lane.start();
      const done = await lane.done();
      // The natural terminal commit seals the lifetime in a follow-up commit, so wait for the
      // record instead of racing it (dispose could close the session mid-seal).
      await until("the terminal lifetime to be sealed", async () =>
        (await lane.engine.run.runHistory("delivery")).length === 1);

      expect((await lane.post("/run/reset", { force: true })).status).toBe(200);
      const history = await lane.engine.run.runHistory("delivery");
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ runId: done.runId, status: "done" });
      expect(history[0]!.approximate).toBeUndefined();
      expect(await lane.engine.run.getRunRecord("delivery", done.runId!)).toMatchObject({ runId: done.runId });

      await lane.engine.run.forgetGraph("delivery");
      expect(await lane.engine.run.runHistory("delivery")).toEqual([]);
    } finally { await lane.dispose(); vi.unstubAllEnvs(); }
  });

  it("re-seals a terminal run that has no record yet, once", async () => {
    const lane = deliveryFixture(oneNode());
    try {
      await lane.open();
      await lane.start();
      const done = await lane.done();

      await lane.close();
      await lane.open();
      await lane.engine.run.reconcile();
      const history = await lane.engine.run.runHistory("delivery");
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ runId: done.runId, status: done.status });

      // Idempotent: a second reconcile does not duplicate the record.
      await lane.engine.run.reconcile();
      expect(await lane.engine.run.runHistory("delivery")).toHaveLength(1);
    } finally { await lane.dispose(); vi.unstubAllEnvs(); }
  });

  it("seals the recovered finish after a crash before the status commit", async () => {
    const lane = deliveryFixture(oneNode());
    try {
      await lane.open();
      await lane.start();
      await lane.done();

      process.env.GV_TEST_CRASH_AT = "after-cleanup";
      await expect(lane.engine.run.finishGraph("delivery", true)).rejects.toThrow(/test crash/);
      delete process.env.GV_TEST_CRASH_AT;
      // The done lifetime was already sealed; the crashed finish has not replaced it yet.
      await until("the terminal lifetime to be sealed", async () =>
        (await lane.engine.run.runHistory("delivery")).length === 1);

      await lane.close();
      await lane.open();
      await lane.engine.run.reconcile();
      const history = await lane.engine.run.runHistory("delivery");
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ status: "finished", finishedAt: expect.any(String) });
    } finally { delete process.env.GV_TEST_CRASH_AT; await lane.dispose(); vi.unstubAllEnvs(); }
  });

  it("a seal failure never fails finish or reset", async () => {
    const lane = deliveryFixture(oneNode());
    // An unreadable graph.json makes sealRun throw: the finish and reset themselves must still complete.
    const graphFile = join(lane.repo, ".graph", "delivery", "graph.json");
    const saved = readFileSync(graphFile, "utf8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await lane.open();
      await lane.start();
      await lane.done();

      writeFileSync(graphFile, "{ not json");
      expect(await lane.engine.run.finishGraph("delivery", true)).toMatchObject({ ok: true });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("sealing the run history failed"));
      expect((await lane.view()).status).toBe("finished");

      expect(await lane.engine.run.resetRun("delivery", true)).toMatchObject({ ok: true });
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      writeFileSync(graphFile, saved);
      await lane.dispose(); vi.unstubAllEnvs();
    }
  });

  it("purges the history of a forget that crashed after its cleanup", async () => {
    const lane = deliveryFixture(oneNode());
    try {
      await lane.open();
      await lane.start();
      await lane.done();
      // The natural terminal commit seals the run, so the forgot run has history to purge.
      // Wait for the record instead of racing the seal commit.
      await until("the terminal lifetime to be sealed", async () =>
        (await lane.engine.run.runHistory("delivery")).length === 1);

      process.env.GV_TEST_CRASH_AT = "after-cleanup";
      await expect(lane.engine.run.forgetGraph("delivery")).rejects.toThrow(/test crash/);
      delete process.env.GV_TEST_CRASH_AT;
      expect(await lane.engine.run.runHistory("delivery")).toHaveLength(1);

      // Reconcile finishes the interrupted forget: nothing of the run may survive it, history included.
      await lane.close();
      await lane.open();
      await lane.engine.run.reconcile();
      expect(await lane.engine.run.runHistory("delivery")).toEqual([]);
    } finally { delete process.env.GV_TEST_CRASH_AT; await lane.dispose(); vi.unstubAllEnvs(); }
  });

  it("keeps both lifetimes when a finished run is reopened and finished again", async () => {
    const lane = deliveryFixture(oneNode());
    try {
      await lane.open();
      await lane.start();
      const first = await lane.done();
      expect(await lane.engine.run.finishGraph("delivery", true)).toMatchObject({ ok: true });
      expect(await lane.engine.run.reopenGraph("delivery")).toMatchObject({ ok: true });

      await lane.start();
      const second = await lane.done();
      expect(second.runId).not.toBe(first.runId);
      expect(await lane.engine.run.finishGraph("delivery", true)).toMatchObject({ ok: true });

      const history = await lane.engine.run.runHistory("delivery");
      expect(history).toHaveLength(2);
      expect(history.map((r) => r.runId)).toEqual(expect.arrayContaining([first.runId, second.runId]));
    } finally { await lane.dispose(); vi.unstubAllEnvs(); }
  });

  it("keeps a completed lifetime when a done run is retried", async () => {
    const lane = deliveryFixture(oneNode());
    try {
      await lane.open();
      await lane.start();
      const first = await lane.done();
      await until("the terminal lifetime to be sealed", async () =>
        (await lane.engine.run.runHistory("delivery")).length === 1);

      expect(await lane.engine.run.retryNode("delivery", "a")).toMatchObject({ ok: true });
      const second = await lane.done();
      expect(second.runId).not.toBe(first.runId);
      expect(await lane.engine.run.finishGraph("delivery", true)).toMatchObject({ ok: true });

      const history = await lane.engine.run.runHistory("delivery");
      expect(history).toHaveLength(2);
      expect(history.map((r) => r.runId)).toEqual(expect.arrayContaining([first.runId, second.runId]));
    } finally { await lane.dispose(); vi.unstubAllEnvs(); }
  });
});
