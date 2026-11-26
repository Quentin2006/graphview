// Phase 4: checkpoints, spec-issue resolution, stale re-runs and live edits. Faux node model + temp git repos.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const appDir = fileURLToPath(new URL("../../../", import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 40_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content
    : Array.isArray(content) ? content.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
const declaredOutputs = (first: string) =>
  [...(/^# Your output contract([\s\S]*?)(?=\n\n|$)/m.exec(first)?.[1] ?? "").matchAll(/^- (.+)$/gm)].map((m) => m[1].trim())
    .filter((f) => !f.startsWith("Plus a written"));

/** Faux node model with two extra actions: SPEC flags an issue, WAIT ends the turn. Notes skip one action. */
function phase4Models() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const reply = (ctx: { messages: any[] }) => {
    const msgs = ctx.messages;
    const sysm = msgs.find((m) => m.role === "system");
    const sys = sysm ? getSystemMessageText(sysm) : "";
    const actions = (/DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "").split(";").map((s: string) => s.trim()).filter(Boolean);
    const users = msgs.filter((m) => m.role === "user");
    const first = textOf(users[0]?.content);
    const outputs = declaredOutputs(first);
    const noted = users.some((m) => /\[Graphview notes\]/i.test(textOf(m.content)));
    const idx = msgs.filter((m) => m.role === "toolResult").length + (noted ? 1 : 0);
    const action = actions[idx];
    if (!action) return fauxAssistantMessage("node finished.");
    if (action === "WAIT") return fauxAssistantMessage("waiting for the user.");
    if (action.startsWith("SPEC ")) return fauxAssistantMessage(fauxToolCall("flag_spec_issue", { message: action.slice(5) }), { stopReason: "toolUse" });
    if (action.startsWith("WRITE ")) {
      const rest = action.slice(6), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs, summary: `done: ${action}` }), { stopReason: "toolUse" });
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 2000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-p4-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
});

const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const node = (id: string, title: string, directive: string, outputs: string[], opts: { check?: string; inputs?: string[]; checkpoint?: boolean } = {}): GraphNode => ({
  id, title, prompt: `DIRECTIVE: ${directive}`, input: { files: opts.inputs ?? [] },
  output: { files: outputs, summary: true, ...(opts.check ? { check: opts.check } : {}) }, checkpoint: opts.checkpoint ?? false,
});
function initProject(graph: Graph) {
  dir = mkdtempSync(join(tmpdir(), "graphview-p4-"));
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify(graph, null, 2) + "\n");
  writeFileSync(join(dir, "README.md"), "tiny\n");
  git(["init", "-q"]);
  git(["config", "user.name", "Graphview Test"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial"]);
}
const dataRoot = () => join(dataDir, readdirSync(dataDir, { withFileTypes: true }).find((d) => d.isDirectory())!.name);
const stateFile = (name: string, file: string) => join(dataRoot(), "graphs", name, file);
async function setup(graph: Graph) {
  const { models, model } = phase4Models();
  initProject({ ...graph, defaultModel: `${model.provider}/${model.modelId}` });
  engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine });
  return model;
}
const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name = "g") => (await json(`/api/graphs/${name}`)).body.live as LiveRunState | null;
const waitDone = (name = "g", ms = 60_000) => until(`run ${name} to settle`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
}, ms);
const nodeCommits = (name = "g") => git(["log", "--format=%s", `graph/${name}`]).split("\n")
  .filter((s) => s.startsWith("graphview: ") && s !== "graphview: revert stale outputs").sort();
const writeGraph = (g: Graph) => writeFileSync(join(dir, ".graph", g.name, "graph.json"), JSON.stringify(g, null, 2) + "\n");
const currentGraph = (): Graph => JSON.parse(readFileSync(join(dir, ".graph/g/graph.json"), "utf8"));

let workerOut = "";
async function startWorker(projectDir: string): Promise<{ proc: ChildProcess; port: number }> {
  workerOut = "";
  const proc = spawn(process.execPath, ["src/server/testing/run-restart-worker.ts"], {
    cwd: appDir, env: { ...process.env, PROJECT_DIR: projectDir, GRAPHVIEW_DATA_DIR: dataDir, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const onData = (d: Buffer) => {
      workerOut += d.toString();
      const m = /LISTENING (\d+)/.exec(workerOut);
      if (m && !settled) { settled = true; resolve({ proc, port: Number(m[1]) }); }
    };
    proc.stdout!.on("data", onData);
    proc.stderr!.on("data", onData);
    proc.on("exit", (code) => { if (!settled) reject(new Error(`worker exited ${code}: ${workerOut}`)); });
    setTimeout(() => { if (!settled) reject(new Error(`worker did not start: ${workerOut}`)); }, 20_000);
  });
}
async function stopWorker(proc: ChildProcess) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  proc.kill("SIGKILL");
  await exited;
}
const api = async (port: number, path: string, init?: RequestInit): Promise<any> => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
  return { status: res.status, body: await res.json() as any };
};
const postApi = (port: number, path: string, body?: unknown) =>
  api(port, path, { method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const waitApi = (port: number, predicate: (v: any) => boolean, ms = 90_000) =>
  until("worker view", async () => {
    try { const v = (await api(port, "/api/graphs/g")).body?.live; return v && predicate(v) ? v : null; } catch { return null; }
  }, ms);

describe("Phase 4: checkpoints", () => {
  it("a passing checkpoint node stays unapplied with a diff card, then approval applies it and starts its consumer", async () => {
    await setup({ name: "g", goal: "checkpoint demo", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"], { checkpoint: true }),
              node("b", "B", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], { inputs: ["src/a.ts"] })],
      edges: [{ from: "a", to: "b", label: "src/a.ts" }] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const cp = await until("checkpoint status", async () => (await view())?.nodes.a?.status === "checkpoint" ? view() : null);
    expect(cp!.nodes.a.status).toBe("checkpoint");
    expect(cp!.nodes.b.status).toBe("waiting");
    expect(nodeCommits()).toEqual([]); // the commit stays on node/g/a
    expect(git(["show", "node/g/a:src/a.ts"])).toBe("a");
    const card = cp!.inbox.find((i: any) => i.kind === "checkpoint" && i.node === "a" && !i.resolved);
    expect(card).toBeTruthy();
    expect(card!.files).toContain("src/a.ts");
    expect(card!.text).toMatch(/done: SUBMIT/);
    expect((await post("/api/graphs/g/nodes/a/checkpoint/approve")).status).toBe(200);
    const done = await waitDone();
    expect(done!.nodes.a.status).toBe("done");
    expect(done!.nodes.b.status).toBe("done");
    expect(nodeCommits()).toEqual(["graphview: A", "graphview: B"]);
  }, 120_000);

  it("send back with notes re-runs the node in its kept worktree with the notes in its conversation, then approves", async () => {
    await setup({ name: "g", goal: "send-back demo", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|v1; SUBMIT; WAIT; WRITE src/a.ts|v2; SUBMIT", ["src/a.ts"], { checkpoint: true })], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("first checkpoint", async () => {
      const v = await view(); return v?.nodes.a?.status === "checkpoint" ? v : null;
    });
    const wt = join(dataRoot(), "worktrees/g/a");
    expect(existsSync(join(wt, "src/a.ts"))).toBe(true);
    expect((await post("/api/graphs/g/nodes/a/checkpoint/send-back", { notes: "[Graphview notes] use v2" })).status).toBe(200);
    const second = await until("second checkpoint", async () => {
      const v = await view(); return v?.nodes.a?.status === "checkpoint" ? v : null;
    });
    const convId = second!.nodes.a.conversationId!;
    const items = (await engine!.items(convId)).items as any[];
    expect(items.some((i) => i.kind === "user" && /\[Graphview notes\] use v2/.test(i.text))).toBe(true);
    expect(git(["show", "node/g/a:src/a.ts"])).toBe("v2");
    expect(nodeCommits()).toEqual([]);
    expect(existsSync(wt)).toBe(true);
    expect((await post("/api/graphs/g/nodes/a/checkpoint/approve")).status).toBe(200);
    await until("done after approval", async () => (await view())?.nodes.a?.status === "done");
    expect(nodeCommits()).toEqual(["graphview: A"]);
  }, 120_000);

  it("a node still waiting at a checkpoint after the worker is SIGKILLed and restarted", async () => {
    const graph: Graph = { name: "g", goal: "restart checkpoint", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"], { checkpoint: true })], edges: [] };
    initProject({ ...graph, defaultModel: "faux/faux-1" });
    const first = await startWorker(dir);
    try {
      expect((await postApi(first.port, "/api/graphs/g/run")).status).toBe(200);
      await waitApi(first.port, (v) => v.nodes.a?.status === "checkpoint");
    } finally { await stopWorker(first.proc); }
    const second = await startWorker(dir);
    try {
      const reopened = await waitApi(second.port, (v) => v.nodes.a?.status === "checkpoint");
      expect(reopened.inbox.some((i: any) => i.kind === "checkpoint" && !i.resolved)).toBe(true);
      expect(nodeCommits()).toEqual([]);
      expect((await postApi(second.port, "/api/graphs/g/nodes/a/checkpoint/approve")).status).toBe(200);
      await waitApi(second.port, (v) => v.nodes.a?.status === "done");
      expect(nodeCommits()).toEqual(["graphview: A"]);
    } finally { await stopWorker(second.proc); }
  }, 180_000);
});

describe("Phase 4: stale re-runs", () => {
  it("retrying an already-landed upstream reverts and re-runs its consumer, with a durable stale reason and exact commits", async () => {
    await setup({ name: "g", goal: "stale retry", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|v1; SUBMIT", ["src/a.ts"]),
              node("b", "B", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], { inputs: ["src/a.ts"] })],
      edges: [{ from: "a", to: "b", label: "src/a.ts" }] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await waitDone();
    expect(nodeCommits()).toEqual(["graphview: A", "graphview: B"]);
    const g = currentGraph();
    g.nodes.find((n) => n.id === "a")!.prompt = "DIRECTIVE: WRITE src/a.ts|v2; SUBMIT";
    writeGraph(g);
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    const done = await until("B to land again", async () => {
      const v = await view();
      return v && v.nodes.a?.status === "done" && v.nodes.b?.status === "done" && git(["show", "graph/g:src/a.ts"]) === "v2" ? v : null;
    });
    expect(done!.nodes.b.staleReason).toMatch(/Retry/);
    expect(git(["show", "graph/g:src/b.ts"])).toBe("b");
    expect(nodeCommits()).toEqual(["graphview: A", "graphview: A", "graphview: B", "graphview: B"]);
    expect(git(["log", "--format=%B", "graph/g"])).toMatch(/Graphview-Revert: /);
  }, 150_000);

  it("send-back after approval of an upstream marks its consumer stale and re-runs both", async () => {
    await setup({ name: "g", goal: "send-back after approval", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|v1; SUBMIT; WAIT; WRITE src/a.ts|v2; SUBMIT", ["src/a.ts"], { checkpoint: true }),
              node("b", "B", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], { inputs: ["src/a.ts"] })],
      edges: [{ from: "a", to: "b", label: "src/a.ts" }] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("checkpoint", async () => (await view())?.nodes.a?.status === "checkpoint");
    expect((await post("/api/graphs/g/nodes/a/checkpoint/approve")).status).toBe(200);
    await waitDone();
    expect(nodeCommits()).toEqual(["graphview: A", "graphview: B"]);
    expect((await post("/api/graphs/g/nodes/a/checkpoint/send-back", { notes: "[Graphview notes] use v2" })).status).toBe(200);
    const again = await until("the sent-back checkpoint to be ready again", async () => {
      const v = await view();
      return v && v.nodes.a?.status === "checkpoint" && v.inbox.some((i: any) => i.kind === "checkpoint" && i.id === "checkpoint-a.2" && !i.resolved) ? v : null;
    });
    expect(again!.nodes.b.staleReason).toMatch(/send-back/i);
    expect(git(["show", "node/g/a:src/a.ts"])).toBe("v2");
    expect((await post("/api/graphs/g/nodes/a/checkpoint/approve")).status).toBe(200);
    const done = await until("both nodes to land again", async () => {
      const v = await view();
      return v && v.nodes.a?.status === "done" && v.nodes.b?.status === "done" && git(["show", "graph/g:src/a.ts"]) === "v2" ? v : null;
    });
    expect(done!.nodes.b.staleReason).toMatch(/send-back/i);
    expect(nodeCommits()).toEqual(["graphview: A", "graphview: A", "graphview: B", "graphview: B"]);
  }, 150_000);

  it("a stale checkpoint node asks first with a Re-run inbox item instead of restarting", async () => {
    await setup({ name: "g", goal: "stale checkpoint", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|v1; SUBMIT", ["src/a.ts"]),
              node("b", "B", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], { checkpoint: true, inputs: ["src/a.ts"] })],
      edges: [{ from: "a", to: "b", label: "src/a.ts" }] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("B checkpoint", async () => (await view())?.nodes.b?.status === "checkpoint");
    const g = currentGraph();
    g.nodes.find((n) => n.id === "a")!.prompt = "DIRECTIVE: WRITE src/a.ts|v2; SUBMIT";
    writeGraph(g);
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    const stale = await until("B to become a stale checkpoint", async () => {
      const v = await view();
      return v && v.nodes.b?.status === "stale" ? v : null;
    });
    expect(stale!.nodes.b.staleReason).toMatch(/Retry/);
    const ask = stale!.inbox.find((i: any) => i.kind === "rerun" && i.node === "b" && !i.resolved);
    expect(ask).toBeTruthy();
    expect(ask!.text).toMatch(/Re-run/);
    await sleep(1000);
    expect((await view())!.nodes.b.status).toBe("stale"); // no automatic restart
    expect((await post("/api/graphs/g/nodes/b/rerun", { yes: true })).status).toBe(200);
    const again = await until("B checkpoint again", async () => (await view())?.nodes.b?.status === "checkpoint");
    expect(git(["show", "node/g/b:src/b.ts"])).toBe("b");
    expect((await post("/api/graphs/g/nodes/b/checkpoint/approve")).status).toBe(200);
    await until("done", async () => (await view())?.nodes.b?.status === "done");
    expect(nodeCommits()).toEqual(["graphview: A", "graphview: A", "graphview: B"]);
  }, 150_000);
});

describe("Phase 4: spec issues and live edits", () => {
  it("Resume with notes continues a node that flagged a spec issue", async () => {
    await setup({ name: "g", goal: "spec issue resume", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "SPEC wrong input; WAIT; WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"])], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const flagged = await until("spec issue", async () => {
      const v = await view();
      return v && v.nodes.a?.status === "needs-you" && v.inbox.some((i: any) => i.kind === "spec-issue" && !i.resolved) ? v : null;
    });
    const item = flagged!.inbox.find((i: any) => i.kind === "spec-issue")!;
    expect(item.text).toBe("wrong input");
    expect((await post("/api/graphs/g/nodes/a/resume", { notes: "[Graphview notes] the spec is fixed" })).status).toBe(200);
    const done = await until("node to finish after resume", async () => {
      const v = await view();
      return v && v.nodes.a?.status === "done" ? v : null;
    });
    const items = (await engine!.items(done!.nodes.a.conversationId!)).items as any[];
    expect(items.some((i) => i.kind === "user" && /the spec is fixed/.test(i.text))).toBe(true);
    expect(nodeCommits()).toEqual(["graphview: A"]);
  }, 120_000);

  it("a live proposal lists nodes that will go stale, and applying it re-runs the changed upstream and its consumer", async () => {
    await setup({ name: "g", goal: "live edit", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|v1; SUBMIT", ["src/a.ts"]),
              node("b", "B", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], { inputs: ["src/a.ts"] })],
      edges: [{ from: "a", to: "b", label: "src/a.ts" }] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await waitDone();
    const g = currentGraph();
    g.version += 1;
    g.nodes.find((n) => n.id === "a")!.prompt = "DIRECTIVE: WRITE src/a.ts|v3; SUBMIT";
    const proposalPath = stateFile("g", "proposal.json");
    mkdirSync(join(proposalPath, ".."), { recursive: true });
    writeFileSync(proposalPath, JSON.stringify({
      graph: g, diff: ["~ node \"a\" (prompt)"], createdAt: new Date().toISOString(),
      base: { version: g.version - 1, hash: createHash("sha256").update(readFileSync(join(dir, ".graph/g/graph.json"))).digest("hex") },
    }, null, 2));
    const withProposal = await json("/api/graphs/g");
    expect(withProposal.body.proposal.stale).toEqual(["b"]);
    expect((await post("/api/graphs/g/proposal/approve")).status).toBe(200);
    const done = await until("proposal re-run to land", async () => {
      const v = await view();
      return v && v.nodes.a?.status === "done" && v.nodes.b?.status === "done" && git(["show", "graph/g:src/a.ts"]) === "v3" ? v : null;
    });
    expect(done!.nodes.b.staleReason).toMatch(/Architect/);
    expect(nodeCommits()).toEqual(["graphview: A", "graphview: A", "graphview: B", "graphview: B"]);
  }, 150_000);

  it("PUT during a run edits an unstarted node but still refuses a started one", async () => {
    await setup({ name: "g", goal: "live put", version: 1, parallelCap: 1,
      nodes: [node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"]),
              node("b", "B", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"])], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("A to start", async () => (await view())?.nodes.a?.status === "running");
    const g = currentGraph();
    g.nodes.find((n) => n.id === "b")!.prompt = "DIRECTIVE: WRITE src/b.ts|edited; SUBMIT";
    expect((await json("/api/graphs/g", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(g) })).status).toBe(200);
    const g2 = currentGraph();
    g2.nodes.find((n) => n.id === "a")!.prompt = "DIRECTIVE: WRITE src/a.ts|edited; SUBMIT";
    const refused = await json("/api/graphs/g", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(g2) });
    expect(refused.status).toBe(409);
    await waitDone();
    expect(currentGraph().nodes.find((n) => n.id === "b")!.prompt).toMatch(/edited/);
  }, 120_000);
});
