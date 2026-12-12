// Condition / route-end-to-end tests: deterministic faux agents that submit a route, in a temp folder.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { runSettings, setRunSettings } from "./settings.ts";
import { startWorker, stopWorker } from "../testing/worker.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { agent as laneAgent, deliveryFixture, edge as laneEdge, graphOf } from "../testing/delivery.ts";
import type { Graph, GraphNode, ConditionSpec } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 60_000): Promise<T> {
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
  dataDir = mkdtempSync(join(tmpdir(), "graphview-cond-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  for (const k of ["GRAPHVIEW_DATA_DIR", "GV_TEST_CRASH_AT", "GV_TEST_CRASH_NODE"]) delete process.env[k];
});

const agent = (id: string, directive: string, files: string[] = [], inputs: string[] = [], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs }, output: { files, summary: true }, ...extra,
});
const condition = (id: string, spec: ConditionSpec, plan = "SUBMIT_ROUTE pass"): GraphNode => ({
  id, title: id, kind: "condition", condition: spec, prompt: `DIRECTIVE: ${plan}`, input: { files: [] }, output: { files: [], summary: true },
});
const edge = (from: string, to: string, route?: string) => ({ from, to, label: from, ...(route ? { route } : {}) });
const fork = (from: string, to: string) => ({ from, to, label: from, fork: true });

/** Write a graph and start an engine with the faux model. */
async function setup(g: Graph, gitRepo = false): Promise<void> {
  setRunSettings({ ...runSettings(), parallelCap: 5 });
  dir = mkdtempSync(join(tmpdir(), "graphview-cond-"));
  mkdirSync(join(dir, ".graph", g.name), { recursive: true });
  const { models, model } = nodeModels();
  writeFileSync(join(dir, ".graph", g.name, "graph.json"), JSON.stringify({ ...g, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
  if (gitRepo) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Example"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "example@example.invalid"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: dir });
  }
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model, preflight: async () => ({ ok: true, items: [] }) });
}

const view = async (name: string): Promise<LiveRunState | null> =>
  (await (await app!.request(`/api/graphs/${name}`)).json() as any).live as LiveRunState | null;
const waitDone = (name: string) => until(`run ${name} to finish`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
});
const start = async (name: string) => (await app!.request(`/api/graphs/${name}/run`, { method: "POST" })).status;

const PASS_FAIL: ConditionSpec = { routes: [
  { name: "pass", description: "tests pass" },
  { name: "fail", description: "tests fail" },
], default: "fail" };

/** test → condition → pass/fail → final join node. The condition chooses the route. */
function testGraph(route = "pass", spec = PASS_FAIL): Graph {
  return {
    name: "cond", goal: "route on the agent's choice", version: 1,
    nodes: [
      agent("test", "WRITE report.txt|finished; SUBMIT", ["report.txt"]),
      condition("check", spec, `SUBMIT_ROUTE ${route}`),
      agent("pass", "WRITE pass.md|pass; SUBMIT", ["pass.md"], ["report.txt"]),
      agent("fail", "WRITE fail.md|fail; SUBMIT", ["fail.md"], ["report.txt"]),
      agent("final", "WRITE final.md|final; SUBMIT", ["final.md"], ["pass.md", "fail.md"]),
    ],
    edges: [
      edge("test", "check"), edge("check", "pass", "pass"), edge("check", "fail", "fail"),
      edge("pass", "final"), edge("fail", "final"),
    ],
  };
}

describe("condition routing", { timeout: 90_000 }, () => {
  it("loops once on again, replays the looped agent's plan, then passes with loopPasses recorded", async () => {
    const g: Graph = {
      name: "cond-loop", goal: "repeat the build once", version: 1,
      nodes: [
        agent("build", "WRITE build.md|built; SUBMIT", ["build.md"]),
        condition("check", { routes: [{ name: "again", description: "repeat" }, { name: "pass", description: "finish" }] }, "SUBMIT_ROUTE again; SUBMIT_ROUTE pass"),
        agent("publish", "WRITE publish.md|published; SUBMIT", ["publish.md"], ["build.md"]),
      ],
      edges: [edge("build", "check"), edge("check", "build", "again"), edge("check", "publish", "pass")],
    };
    await setup(g, true);
    expect(await start("cond-loop")).toBe(200);
    const v = await waitDone("cond-loop");
    expect(v.status).toBe("done");
    expect(v.nodes.check).toMatchObject({ status: "done", route: "pass", loopPasses: { build: 1 } });
    expect(v.nodes.build.status).toBe("done");
    expect(v.nodes.publish.status).toBe("done");
  });

  it("route pass takes the pass path, skips the fail path, and the run completes", async () => {
    await setup(testGraph("pass"));
    expect(await start("cond")).toBe(200);
    const v = await waitDone("cond");
    expect(v.status).toBe("done");
    expect(v.nodes.test.status).toBe("done");
    expect(v.nodes.test.route).toBeUndefined();
    expect(v.nodes.check.status).toBe("done");
    expect(v.nodes.check.route).toBe("pass");
    expect(v.nodes.check.routeReason).toBe("faux condition decision");
    expect(v.nodes.check.conversationId).not.toBe(v.nodes.test.conversationId);
    expect(v.nodes.pass.status).toBe("done");
    expect(v.nodes.fail.status).toBe("skipped");
    expect(v.nodes.final.status).toBe("done");
    expect(v.inbox.filter((i) => i.kind === "failed")).toEqual([]);
  });

  it("route fail takes the fail path and skips the pass path", async () => {
    await setup(testGraph("fail"));
    expect(await start("cond")).toBe(200);
    const v = await waitDone("cond");
    expect(v.status).toBe("done");
    expect(v.nodes.test.attempt).toBe(1);
    expect(v.inbox.filter((i) => i.kind === "failed")).toEqual([]);
    expect(v.nodes.check.route).toBe("fail");
    expect(v.nodes.pass.status).toBe("skipped");
    expect(v.nodes.fail.status).toBe("done");
  });

  it("rejects an invalid choice, then allows the condition to use its configured default", async () => {
    const graph = testGraph();
    graph.nodes[1] = condition("check", PASS_FAIL, "SUBMIT_ROUTE bogus; DEFAULT_ROUTE");
    await setup(graph);
    expect(await start("cond")).toBe(200);
    const v = await waitDone("cond");
    expect(v.nodes.check).toMatchObject({ status: "done", route: "fail" });
    expect(v.nodes.test.route).toBeUndefined();
    const items = (await engine!.items(v.nodes.check.conversationId!)).items as any[];
    const invalid = items.find((i) => i.kind === "tool" && i.name === "submit_route" && i.status === "error");
    expect(invalid?.result).toContain("bogus");
    expect(invalid?.result).toContain("pass, fail");
  });

  it("ends the path on a chosen route without an edge and skips its downstream paths", async () => {
    const graph = testGraph("fail");
    graph.edges = graph.edges.filter((e) => e.from !== "check" || e.route !== "fail");
    graph.nodes = graph.nodes.filter((n) => n.id !== "fail");
    graph.edges = graph.edges.filter((e) => e.from !== "fail");
    await setup(graph);
    expect(await start("cond")).toBe(200);
    const v = await waitDone("cond");
    expect(v.nodes.check).toMatchObject({ status: "done", route: "fail" });
    expect(v.nodes.pass.status).toBe("skipped");
    expect(v.nodes.final.status).toBe("skipped");
  });

  it("publishes the lane to the graph branch when the chosen route ends the path", async () => {
    const run = deliveryFixture(graphOf([
      laneAgent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      laneAgent("c", "ROUTE stop|path ends", [], {
        kind: "condition",
        condition: { routes: [{ name: "go", description: "continue" }, { name: "stop", description: "stop here" }] },
      }),
      laneAgent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
    ], [laneEdge("a", "c"), { ...laneEdge("c", "b"), route: "go" }]));
    try {
      await run.open();
      await run.start();
      const v = await run.done();
      expect(v.nodes.c).toMatchObject({ status: "done", route: "stop" });
      expect(v.nodes.b.status).toBe("skipped");
      expect(run.git(["show", "gv/delivery/l/a:a.txt"])).toBe("A");
      expect(run.git(["show", `${run.branch}:a.txt`])).toBe("A");
    } finally { await run.dispose(); vi.unstubAllEnvs(); }
  });

  it("merges if/else paths into one node that runs once", async () => {
    await setup(testGraph("pass"));
    expect(await start("cond")).toBe(200);
    const v = await waitDone("cond");
    expect(v.nodes.final.status).toBe("done");
    expect(v.nodes.final.attempt).toBe(1);
    expect(v.nodes.final.summary).toBe("done: SUBMIT");
    expect([v.nodes.pass.status, v.nodes.fail.status]).toContain("skipped");
  });

  it("propagates a skip through a whole chain", async () => {
    await setup(testGraph("pass"));
    expect(await start("cond")).toBe(200);
    await until("fail path skipped", async () => (await view("cond"))?.nodes.fail.status === "skipped" ? true : null);
    // The final node has two parents: one live, one skipped. It still runs, once.
    const v = await waitDone("cond");
    expect(v.nodes.final.status).toBe("done");
    const chain: Graph = {
      name: "chain", goal: "skip chain", version: 1, 
      nodes: [
        agent("test", "WRITE report.txt|finished; SUBMIT", ["report.txt"]), condition("check", PASS_FAIL, "SUBMIT_ROUTE fail"),
        agent("pass", "WRITE pass.md|pass; SUBMIT", ["pass.md"]),
        agent("p2", "WRITE p2.md|p2; SUBMIT", ["p2.md"], ["pass.md"]),
        agent("p3", "WRITE p3.md|p3; SUBMIT", ["p3.md"], ["p2.md"]),
        agent("after", "WRITE after.md|after; SUBMIT", ["after.md"], ["p3.md"]),
      ],
      edges: [edge("test", "check"), edge("check", "pass", "pass"), edge("check", "after", "fail"), edge("pass", "p2"), edge("p2", "p3"), edge("p3", "after")],
    };
    await engine!.close();
    engine = undefined;
    chain.nodes.reverse(); // skip propagation must not depend on node order
    await setup(chain);
    expect(await start("chain")).toBe(200);
    const w = await waitDone("chain");
    expect(w.status).toBe("done");
    for (const id of ["pass", "p2", "p3"]) expect(w.nodes[id].status, id).toBe("skipped");
    expect(w.nodes.check.route).toBe("fail");
  });

  it("evaluates the condition once when the server restarts between parent done and evaluation", async () => {
    await setup(testGraph("pass"));
    const first = await startWorker("run-restart-worker.ts", {
      PROJECT_DIR: dir, GRAPHVIEW_DATA_DIR: dataDir, GV_TEST_CRASH_AT: "after-done", GV_TEST_CRASH_NODE: "test",
    });
    try {
      const res = await fetch(`http://127.0.0.1:${first.port}/api/graphs/cond/run`, { method: "POST" });
      expect(res.status).toBe(200);
      await until("crashed worker to exit", () => first.proc.exitCode !== null || first.proc.signalCode !== null, 60_000);
    } finally { await stopWorker(first.proc); }
    await engine!.close();
    engine = undefined;
    const second = await startWorker("run-restart-worker.ts", { PROJECT_DIR: dir, GRAPHVIEW_DATA_DIR: dataDir });
    try {
      const v = await until("worker run finished", async () => {
        const r = await fetch(`http://127.0.0.1:${second.port}/api/graphs/cond`).then((x) => x.json() as any);
        return r?.live?.status === "done" || r?.live?.status === "attention" ? r.live as LiveRunState : null;
      }, 90_000);
      expect(v.status).toBe("done");
      expect(v.nodes.test.route).toBeUndefined();
      expect(v.nodes.check.status).toBe("done");
      expect(v.nodes.check.route).toBe("pass");
      expect(v.nodes.check.summary).toBe("faux condition decision");
      expect(v.nodes.fail.status).toBe("skipped");
    } finally { await stopWorker(second.proc); }
  }, 180_000);

  it("manual retry of a condition's parent re-evaluates routing without resetting done nodes", async () => {
    // The first attempt passes; the retry reads the (edited) graph and takes the other path.
    await setup(testGraph("pass"));
    expect(await start("cond")).toBe(200);
    const first = await waitDone("cond");
    expect(first.status).toBe("done");
    expect(first.nodes.check.route).toBe("pass");
    expect(first.nodes.fail.status).toBe("skipped");
    const donePass = first.nodes.pass.conversationId;
    const edited = JSON.parse(readFileSync(join(dir, ".graph", "cond", "graph.json"), "utf8"));
    edited.nodes[1] = testGraph("fail").nodes[1];
    writeFileSync(join(dir, ".graph", "cond", "graph.json"), JSON.stringify(edited, null, 2));
    expect((await engine!.run.retryNode("cond", "test", { fresh: true })).ok).toBe(true);
    const second = await until("fail path to run after retry", async () => {
      const v = await view("cond");
      return v?.nodes.fail.status === "done" && v.nodes.check.route === "fail" ? v : null;
    });
    expect(second.nodes.pass.status).toBe("done"); // completed work is never replayed
    expect(second.nodes.pass.conversationId).toBe(donePass);
    expect(second.nodes.test.attempt).toBe(2);
    expect(second.nodes.check.status).toBe("done");
    expect(second.nodes.check.summary).toBe("faux condition decision");
  });

  it("manual retry aborts a child condition's live conversation before dropping its id", async () => {
    // A done condition whose conversation is live again (a follow-up turn is running) is reopened by
    // retrying its parent; the retry must stop that conversation before it drops the id.
    const g = testGraph("pass");
    g.nodes[1] = condition("check", PASS_FAIL, "SUBMIT_ROUTE pass; HANG");
    await setup(g);
    expect(await start("cond")).toBe(200);
    const done = await waitDone("cond");
    const oldId = done.nodes.check.conversationId!;
    expect((await engine!.sendMessage(oldId, "keep going")).ok).toBe(true);
    await until("the condition conversation to be busy again", async () => (await engine!.items(oldId)).busy);
    expect((await engine!.run.retryNode("cond", "test")).ok).toBe(true);
    await until("the old condition conversation to be aborted", async () => {
      const items = (await engine!.items(oldId)).items as any[];
      return items.some((i) => i.kind === "sys" && /Run stopped: aborted/.test(i.text ?? ""));
    }, 15_000);
  });

  it("routes inside a fork branch and joins the surviving branch", async () => {
    const g: Graph = {
      name: "forked", goal: "condition in a branch", version: 1, 
      nodes: [
        agent("root", "WRITE seed.md|seed; SUBMIT", ["seed.md"]),
        agent("left", "WRITE left.md|left; SUBMIT", ["left.md"], ["seed.md"]),
        agent("right", "WRITE right.md|right; SUBMIT", ["right.md"], ["seed.md"]),
        agent("branchtest", "WRITE cmd.txt|ok; SUBMIT", ["cmd.txt"], ["left.md"]),
        condition("branchcheck", PASS_FAIL),
        agent("pass", "WRITE pass.md|pass; SUBMIT", ["pass.md"], ["cmd.txt"]),
        agent("fail", "WRITE fail.md|fail; SUBMIT", ["fail.md"], ["cmd.txt"]),
        { id: "join", title: "join", kind: "join", join: { mode: "merge-all" }, prompt: "", input: { files: ["left.md", "right.md", "pass.md"] }, output: { files: ["left.md", "right.md", "pass.md"], summary: true } },
      ],
      edges: [
        fork("root", "left"), fork("root", "right"),
        edge("left", "branchtest"), edge("branchtest", "branchcheck"),
        edge("branchcheck", "pass", "pass"), edge("branchcheck", "fail", "fail"),
        edge("pass", "join"), edge("fail", "join"), edge("right", "join"),
      ],
    };
    await setup(g, true);
    expect(await start("forked")).toBe(200);
    const v = await waitDone("forked");
    expect(v.status).toBe("done");
    expect(v.nodes.branchcheck.status).toBe("done");
    expect(v.nodes.branchcheck.route).toBe("pass");
    expect(v.nodes.branchcheck.workspace).toBe("root/left");
    expect(v.nodes.fail.status).toBe("skipped");
    expect(v.nodes.pass.status).toBe("done");
    expect(v.nodes.join.status).toBe("done");
    expect(v.nodes.join.mergedBranches).toEqual(["left", "right"]);
  });
});
