// Deterministic task nodes and predicate conditions, end to end with the faux model.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { runSettings, setRunSettings } from "./settings.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import type { ConditionSpec, Graph, GraphNode } from "../../shared/types.ts";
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
  dataDir = mkdtempSync(join(tmpdir(), "graphview-task-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
  setRunSettings({ ...runSettings(), maxAttempts: 10 });
});

const agent = (id: string, directive: string, files: string[] = [], inputs: string[] = []): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs }, output: { files, summary: true },
});
const task = (id: string, command: string, files: string[] = [], inputs: string[] = [], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, kind: "task", task: { command }, prompt: "", input: { files: inputs }, output: { files, summary: true }, ...extra,
});
const condition = (id: string, spec: ConditionSpec): GraphNode => ({
  id, title: id, kind: "condition", condition: spec, prompt: "", input: { files: [] }, output: { files: [], summary: true },
});
const edge = (from: string, to: string, route?: string) => ({ from, to, label: from, ...(route ? { route } : {}) });

async function setup(g: Graph): Promise<void> {
  setRunSettings({ ...runSettings(), parallelCap: 5 });
  dir = mkdtempSync(join(tmpdir(), "graphview-task-"));
  mkdirSync(join(dir, ".graph", g.name), { recursive: true });
  const { models, model } = nodeModels();
  writeFileSync(join(dir, ".graph", g.name, "graph.json"), JSON.stringify({ ...g, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Example"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "example@example.invalid"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "initial"], { cwd: dir });
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
}

const view = async (name: string): Promise<LiveRunState | null> =>
  (await (await app!.request(`/api/graphs/${name}`)).json() as any).live as LiveRunState | null;
const waitDone = (name: string) => until(`run ${name} to finish`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
});
const start = async (name: string) => (await app!.request(`/api/graphs/${name}/run`, { method: "POST" })).status;

function taskGraph(name: string, build: GraphNode, spec: ConditionSpec): Graph {
  return {
    name, goal: "route on the task's result", version: 1,
    nodes: [
      build,
      condition("check", spec),
      agent("pass", "WRITE pass.md|pass; SUBMIT", ["pass.md"], ["result.json"]),
      agent("retry", "WRITE retry.md|retry; SUBMIT", ["retry.md"], ["result.json"]),
    ],
    edges: [edge("build", "check"), edge("check", "pass", "pass"), edge("check", "retry", "retry")],
  };
}

const ROUTES: ConditionSpec = { routes: [
  { name: "pass", description: "the task succeeded", when: { exitCode: 0, matches: "STATUS=ok", json: { file: "result.json", path: "tests[0].ok", equals: true } } },
  { name: "retry", description: "the task failed", when: { exitCode: 3 } },
] };

describe("task nodes and predicate conditions", { timeout: 90_000 }, () => {
  it("runs a command with no LLM and routes on exit code, regex and JSON", async () => {
    const build = task("build",
      "printf 'STATUS=ok\\n'; printf '{\"status\":\"ok\",\"tests\":[{\"ok\":true}]}' > result.json",
      ["result.json"]);
    await setup(taskGraph("task-ok", build, ROUTES));
    expect(await start("task-ok")).toBe(200);
    const v = await waitDone("task-ok");
    expect(v.status).toBe("done");
    expect(v.nodes.build).toMatchObject({ status: "done", exitCode: 0, conversationId: null });
    expect(v.nodes.build.summary).toContain("STATUS=ok");
    expect(v.nodes.check).toMatchObject({ status: "done", route: "pass", conversationId: null });
    expect(v.nodes.check.routeReason).toContain("predicate:");
    expect(v.nodes.pass.status).toBe("done");
    expect(v.nodes.retry.status).toBe("skipped");
  });

  it("routes a non-zero exit when the task continues on error", async () => {
    const build = task("build", "printf 'broken\\n'; exit 3", [], [], { task: { command: "printf 'broken\\n'; exit 3", continueOnError: true } });
    await setup(taskGraph("task-fail", build, ROUTES));
    expect(await start("task-fail")).toBe(200);
    const v = await waitDone("task-fail");
    expect(v.status).toBe("done");
    expect(v.nodes.build).toMatchObject({ status: "done", exitCode: 3, conversationId: null });
    expect(v.nodes.check).toMatchObject({ status: "done", route: "retry", conversationId: null });
    expect(v.nodes.retry.status).toBe("done");
    expect(v.nodes.pass.status).toBe("skipped");
  });

  it("keeps a continueOnError task done when its output contract is unmet", async () => {
    const build = task("build", "printf 'oops\\n'; exit 4", ["missing.txt"], [], { task: { command: "printf 'oops\\n'; exit 4", continueOnError: true } });
    await setup({ name: "task-continue", goal: "keep going", version: 1,
      nodes: [build, agent("pass", "WRITE pass.md|pass; SUBMIT", ["pass.md"])],
      edges: [edge("build", "pass")] });
    expect(await start("task-continue")).toBe(200);
    const v = await waitDone("task-continue");
    expect(v.status).toBe("done");
    expect(v.nodes.build).toMatchObject({ status: "done", exitCode: 4, conversationId: null });
    expect(v.nodes.build.failure).toContain("missing.txt");
    expect(v.nodes.pass.status).toBe("done");
  });

  it("does not route on a skipped node's stale exit code", async () => {
    setRunSettings({ ...runSettings(), maxAttempts: 1 });
    const build = task("build", "exit 5");
    const check = condition("check", { routes: [
      { name: "stale", description: "the old exit code", when: { exitCode: 5 } },
      { name: "fresh", description: "no exit code", when: { exitCode: 0 } },
    ], default: "fresh" });
    await setup({ name: "task-skip", goal: "ignore a skipped node's old exit code", version: 1,
      nodes: [build, agent("helper", "WRITE helper.md|helper; SUBMIT", ["helper.md"]), check,
        agent("stale", "WRITE stale.md|stale; SUBMIT", ["stale.md"]), agent("fresh", "WRITE fresh.md|fresh; SUBMIT", ["fresh.md"])],
      edges: [edge("build", "check"), edge("helper", "check"), edge("check", "stale", "stale"), edge("check", "fresh", "fresh")] });
    expect(await start("task-skip")).toBe(200);
    const failed = await waitDone("task-skip");
    expect(failed.nodes.build).toMatchObject({ status: "needs-user", exitCode: 5 });
    expect((await app!.request("/api/graphs/task-skip/nodes/build/skip", { method: "POST" })).status).toBe(200);
    const v = await until("check to route after the skip", async () => {
      const now = await view("task-skip");
      return now?.nodes.check.status === "done" ? now : null;
    });
    expect(v.nodes.build).toMatchObject({ status: "skipped" });
    expect(v.nodes.build.exitCode).toBeUndefined();
    expect(v.nodes.check.route).toBe("fresh");
  });

  it("clears a task's exit code when a loop reset makes it run again", async () => {
    const build = task("build",
      "n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; if [ $n -eq 1 ]; then exit 3; fi; sleep 1; exit 0",
      [], [], { task: { command: "n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; if [ $n -eq 1 ]; then exit 3; fi; sleep 1; exit 0", continueOnError: true } });
    const gate = condition("gate", { routes: [
      { name: "again", description: "run it once more", when: { exitCode: 3 } },
      { name: "pass", description: "the rerun passed", when: { exitCode: 0 } },
    ] });
    await setup({ name: "task-loop-reset", goal: "rerun the task", version: 1,
      nodes: [build, gate, agent("publish", "WRITE publish.md|published; SUBMIT", ["publish.md"])],
      edges: [edge("build", "gate"), edge("gate", "build", "again"), edge("gate", "publish", "pass")] });
    expect(await start("task-loop-reset")).toBe(200);
    const rerunning = await until("the task's second run", async () => {
      const now = await view("task-loop-reset");
      const count = (() => { try { return readFileSync(join(dir, "count"), "utf8").trim(); } catch { return "0"; } })();
      return now?.nodes.build.status === "running" && count === "2" ? now : null;
    });
    expect(rerunning.nodes.build.exitCode).toBeUndefined();
    const v = await waitDone("task-loop-reset");
    expect(v.nodes.gate).toMatchObject({ status: "done", route: "pass" });
    expect(v.nodes.publish.status).toBe("done");
  });

  it("retries a failing task and ends in attention when attempts run out", async () => {
    setRunSettings({ ...runSettings(), maxAttempts: 2 });
    const build = task("build", "exit 5");
    await setup(taskGraph("task-retry", build, ROUTES));
    expect(await start("task-retry")).toBe(200);
    const v = await waitDone("task-retry");
    expect(v.status).toBe("attention");
    expect(v.nodes.build.status).toBe("needs-user");
    expect(v.nodes.build.exitCode).toBe(5);
    expect(v.nodes.build.attempt).toBe(2);
    expect(v.inbox.some((i) => i.kind === "raise" && i.node === "build" && !i.resolved)).toBe(true);
  });
});
