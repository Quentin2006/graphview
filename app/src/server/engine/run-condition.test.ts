// Condition / route-end-to-end tests: deterministic faux agents and real bash commands in a temp folder.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { startWorker, stopWorker } from "../testing/worker.ts";
import { nodeModels } from "../testing/nodemodels.ts";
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
const command = (id: string, cmd: string, files: string[] = [], inputs: string[] = []): GraphNode => ({
  id, title: id, kind: "command", command: cmd, prompt: "", input: { files: inputs }, output: { files, summary: true },
});
const condition = (id: string, spec: ConditionSpec): GraphNode => ({
  id, title: id, kind: "condition", condition: spec, prompt: "", input: { files: [] }, output: { files: [], summary: true },
});
const edge = (from: string, to: string, route?: string) => ({ from, to, label: from, ...(route ? { route } : {}) });
const fork = (from: string, to: string) => ({ from, to, label: from, fork: true });

/** Write a graph and start an engine with the faux model. */
async function setup(g: Graph, withDirectiveModel = false, gitRepo = false): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), "graphview-cond-"));
  mkdirSync(join(dir, ".graph", g.name), { recursive: true });
  const { models, model } = withDirectiveModel ? routeModels() : nodeModels();
  writeFileSync(join(dir, ".graph", g.name, "graph.json"), JSON.stringify({ ...g, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
  if (gitRepo) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Example"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "example@example.invalid"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: dir });
  }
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

/** Faux model with extra directive actions: SUBMIT_ROUTE <name>, BAD_ROUTE (an invalid route). */
function routeModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const textOf = (c: unknown): string => typeof c === "string" ? c
    : Array.isArray(c) ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const sys = msgs.find((m) => m.role === "system") ? getSystemMessageText(msgs.find((m) => m.role === "system") as any) : "";
    const plan = (/DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "");
    const actions = plan.split(";").map((s) => s.trim()).filter(Boolean);
    const action = actions[msgs.filter((m) => m.role === "toolResult").length];
    const first = textOf(msgs.find((m) => m.role === "user")?.content);
    const files = (/^# Your output contract([\s\S]*?)(?=\n\n|$)/m.exec(first)?.[1] ?? "")
      .split("\n").map((s) => s.trim().replace(/^- /, "")).filter((s) => s && !s.startsWith("Plus a written"));
    if (!action) return fauxAssistantMessage("node finished.");
    if (action === "WRITE") return fauxAssistantMessage(fauxToolCall("write", { path: files[0] ?? "review.md", content: "review" }), { stopReason: "toolUse" });
    if (action.startsWith("WRITE ")) {
      const rest = action.slice(6), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action === "BAD_ROUTE") return fauxAssistantMessage(fauxToolCall("submit_output", { files, summary: "reviewed", route: "bogus" }), { stopReason: "toolUse" });
    if (action === "NO_ROUTE") return fauxAssistantMessage(fauxToolCall("submit_output", { files, summary: "reviewed" }), { stopReason: "toolUse" });
    if (action.startsWith("SUBMIT_ROUTE ")) return fauxAssistantMessage(fauxToolCall("submit_output", { files, summary: "reviewed", route: action.slice("SUBMIT_ROUTE ".length) }), { stopReason: "toolUse" });
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files, summary: "reviewed" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 1000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}

const PASS_FAIL: ConditionSpec = { routes: [
  { name: "pass", description: "tests pass", exitCodes: [0] },
  { name: "fail", description: "tests fail" },
], default: "fail" };

/** test → condition → pass/fail → final join node. */
function testGraph(spec = PASS_FAIL, cmd = "printf 'GREEN\\n' | tee report.txt"): Graph {
  return {
    name: "cond", goal: "route on command result", version: 1, parallelCap: 2,
    nodes: [
      command("test", cmd, ["report.txt"]),
      condition("check", spec),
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
  it("command exit 0 takes the pass path, skips the fail path, and the run completes", async () => {
    await setup(testGraph());
    expect(await start("cond")).toBe(200);
    const v = await waitDone("cond");
    expect(v.status).toBe("done");
    expect(v.nodes.test.status).toBe("done");
    expect(v.nodes.test.exitCode).toBe(0);
    expect(v.nodes.check.status).toBe("done");
    expect(v.nodes.check.route).toBe("pass");
    expect(v.nodes.check.summary).toContain("route: pass (exit 0)");
    expect(v.nodes.pass.status).toBe("done");
    expect(v.nodes.fail.status).toBe("skipped");
    expect(v.nodes.final.status).toBe("done");
    expect(v.inbox.filter((i) => i.kind === "failed")).toEqual([]);
  });

  it("command exit 1 completes the command (no failure/retry) and routes through the default", async () => {
    await setup(testGraph(PASS_FAIL, "printf 'RED\\n' > report.txt; exit 1"));
    expect(await start("cond")).toBe(200);
    const v = await waitDone("cond");
    expect(v.status).toBe("done");
    expect(v.nodes.test.status).toBe("done");
    expect(v.nodes.test.exitCode).toBe(1);
    expect(v.nodes.test.attempt).toBe(1);
    expect(v.nodes.test.summary).toContain("exit 1");
    expect(v.inbox.filter((i) => i.kind === "failed")).toEqual([]);
    expect(v.nodes.check.route).toBe("fail");
    expect(v.nodes.pass.status).toBe("skipped");
    expect(v.nodes.fail.status).toBe("done");
  });

  it("matches a regex against the command's captured output", async () => {
    const spec: ConditionSpec = { routes: [
      { name: "pass", match: "GREEN" },
      { name: "fail", description: "anything else" },
    ], default: "fail" };
    await setup(testGraph(spec, "printf 'GREEN\\n' | tee report.txt"));
    expect(await start("cond")).toBe(200);
    const v = await waitDone("cond");
    expect(v.nodes.check.route).toBe("pass");
    expect(v.nodes.fail.status).toBe("skipped");
  });

  it("fails the condition with a readable message when no route matches and there is no default", async () => {
    const spec: ConditionSpec = { routes: [
      { name: "pass", exitCodes: [0] },
      { name: "other", exitCodes: [7] },
    ] };
    await setup(testGraph(spec, "printf 'oops\\n' > report.txt; exit 1"));
    expect(await start("cond")).toBe(200);
    const v = await waitDone("cond");
    expect(v.status).toBe("attention");
    expect(v.nodes.test.status).toBe("done");
    expect(v.nodes.check.status).toBe("failed");
    expect(v.nodes.check.failure).toContain("No route matched");
    expect(v.nodes.check.failure).toContain("exit 1");
    expect(v.inbox.find((i) => i.kind === "failed" && i.node === "check")?.text).toContain("Add a default route");
  });

  it("faux agent routes via submit_output; an invalid route is rejected with the valid names", async () => {
    const g: Graph = {
      name: "review", goal: "route a review", version: 1, parallelCap: 2,
      nodes: [
        agent("reviewer", "WRITE; BAD_ROUTE; SUBMIT_ROUTE approve", ["review.md"]),
        condition("verdict", { routes: [
          { name: "approve", description: "ship it" }, { name: "rework", description: "needs work" },
        ], default: "rework" }),
        agent("ship", "WRITE ship.md|ship; SUBMIT", ["ship.md"]),
        agent("fix", "WRITE fix.md|fix; SUBMIT", ["fix.md"], ["review.md"]),
        agent("done", "WRITE done.md|done; SUBMIT", ["done.md"], ["ship.md", "fix.md"]),
      ],
      edges: [
        edge("reviewer", "verdict"), edge("verdict", "ship", "approve"), edge("verdict", "fix", "rework"),
        edge("ship", "done"), edge("fix", "done"),
      ],
    };
    await setup(g, true);
    expect(await start("review")).toBe(200);
    const v = await waitDone("review");
    expect(v.status).toBe("done");
    expect(v.nodes.reviewer.route).toBe("approve");
    expect(v.nodes.verdict.route).toBe("approve");
    expect(v.nodes.verdict.summary).toContain("chosen by reviewer");
    expect(v.nodes.ship.status).toBe("done");
    expect(v.nodes.fix.status).toBe("skipped");
    // The tool error is readable and lists the choices, so the model can retry.
    const convId = v.nodes.reviewer.conversationId!;
    const items = (await engine!.items(convId)).items as any[];
    const rejected = items.find((i) => i.kind === "tool" && i.name === "submit_output" && i.status === "error");
    expect(rejected?.result).toContain("approve, rework");
    expect(rejected?.result).toContain("bogus");
  });

  it("requires a route for an agent feeding a condition and rejects a route on other nodes", async () => {
    const g: Graph = {
      name: "noproute", goal: "route required", version: 1, parallelCap: 2,
      nodes: [
        agent("reviewer", "WRITE; NO_ROUTE; SUBMIT_ROUTE rework", ["review.md"]),
        condition("verdict", { routes: [{ name: "approve" }, { name: "rework" }], default: "approve" }),
        agent("ship", "WRITE ship.md|ship; SUBMIT", ["ship.md"]),
        agent("fix", "WRITE fix.md|fix; SUBMIT", ["fix.md"], ["review.md"]),
      ],
      edges: [edge("reviewer", "verdict"), edge("verdict", "ship", "approve"), edge("verdict", "fix", "rework")],
    };
    await setup(g, true);
    expect(await start("noproute")).toBe(200);
    const v = await waitDone("noproute");
    expect(v.status).toBe("done");
    expect(v.nodes.reviewer.route).toBe("rework");
    expect(v.nodes.verdict.route).toBe("rework");
    expect(v.nodes.ship.status).toBe("skipped");
    const items = (await engine!.items(v.nodes.reviewer.conversationId!)).items as any[];
    expect(items.some((i) => i.kind === "tool" && i.name === "submit_output" && i.status === "error" &&
      /requires a `route`/i.test(i.result ?? ""))).toBe(true);
  });

  it("merges if/else paths into one node that runs once", async () => {
    await setup(testGraph());
    expect(await start("cond")).toBe(200);
    const v = await waitDone("cond");
    expect(v.nodes.final.status).toBe("done");
    expect(v.nodes.final.attempt).toBe(1);
    expect(v.nodes.final.summary).toBe("done: SUBMIT");
    expect([v.nodes.pass.status, v.nodes.fail.status]).toContain("skipped");
  });

  it("propagates a skip through a whole chain", async () => {
    await setup(testGraph());
    expect(await start("cond")).toBe(200);
    await until("fail path skipped", async () => (await view("cond"))?.nodes.fail.status === "skipped" ? true : null);
    // The final node has two parents: one live, one skipped. It still runs, once.
    const v = await waitDone("cond");
    expect(v.nodes.final.status).toBe("done");
    const chain: Graph = {
      name: "chain", goal: "skip chain", version: 1, parallelCap: 2,
      nodes: [
        command("test", "exit 1"), condition("check", PASS_FAIL),
        agent("pass", "WRITE pass.md|pass; SUBMIT", ["pass.md"]),
        agent("p2", "WRITE p2.md|p2; SUBMIT", ["p2.md"], ["pass.md"]),
        agent("p3", "WRITE p3.md|p3; SUBMIT", ["p3.md"], ["p2.md"]),
        agent("after", "WRITE after.md|after; SUBMIT", ["after.md"], ["p3.md"]),
      ],
      edges: [edge("test", "check"), edge("check", "pass", "pass"), edge("pass", "p2"), edge("p2", "p3"), edge("p3", "after")],
    };
    await engine!.close();
    engine = undefined;
    await setup(chain);
    expect(await start("chain")).toBe(200);
    const w = await waitDone("chain");
    expect(w.status).toBe("done");
    for (const id of ["pass", "p2", "p3", "after"]) expect(w.nodes[id].status, id).toBe("skipped");
    expect(w.nodes.check.route).toBe("fail");
  });

  it("evaluates the condition once when the server restarts between parent done and evaluation", async () => {
    await setup(testGraph());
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
      expect(v.nodes.test.exitCode).toBe(0);
      expect(v.nodes.check.status).toBe("done");
      expect(v.nodes.check.route).toBe("pass");
      expect(v.nodes.check.summary).toBe("route: pass (exit 0)");
      expect(v.nodes.fail.status).toBe("skipped");
    } finally { await stopWorker(second.proc); }
  }, 180_000);

  it("manual retry of a condition's parent re-evaluates routing without resetting done nodes", async () => {
    await setup(testGraph(PASS_FAIL, "bash run.sh"));
    // The command reads a marker file so its second attempt can take a different path.
    writeFileSync(join(dir, "run.sh"), "printf 'GREEN\\n' | tee report.txt\n");
    expect(await start("cond")).toBe(200);
    const first = await waitDone("cond");
    expect(first.status).toBe("done");
    expect(first.nodes.check.route).toBe("pass");
    expect(first.nodes.fail.status).toBe("skipped");
    const donePass = first.nodes.pass.conversationId;
    writeFileSync(join(dir, "run.sh"), "printf 'RED\\n' > report.txt; exit 1\n");
    expect((await engine!.run.retryNode("cond", "test")).ok).toBe(true);
    const second = await until("fail path to run after retry", async () => {
      const v = await view("cond");
      return v?.nodes.fail.status === "done" && v.nodes.check.route === "fail" ? v : null;
    });
    expect(second.nodes.pass.status).toBe("done"); // completed work is never replayed
    expect(second.nodes.pass.conversationId).toBe(donePass);
    expect(second.nodes.test.attempt).toBe(2);
    expect(second.nodes.check.status).toBe("done");
    expect(second.nodes.check.summary).toContain("route: fail (exit 1)");
  });

  it("routes inside a fork branch and joins the surviving branch", async () => {
    const g: Graph = {
      name: "forked", goal: "condition in a branch", version: 1, parallelCap: 5,
      nodes: [
        agent("root", "WRITE seed.md|seed; SUBMIT", ["seed.md"]),
        agent("left", "WRITE left.md|left; SUBMIT", ["left.md"], ["seed.md"]),
        agent("right", "WRITE right.md|right; SUBMIT", ["right.md"], ["seed.md"]),
        command("branchtest", "printf 'OK\\n' | tee cmd.txt", ["cmd.txt"], ["left.md"]),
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
    await setup(g, false, true);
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
