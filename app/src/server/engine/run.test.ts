// Phase 3: exercise the real run engine, git branch prep and HTTP routes against a throwaway git project.
// Node conversations use the deterministic faux provider; the HTTP server test uses a spawned worker so SIGKILL
// really kills the process holding SQLite.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";

const appDir = fileURLToPath(new URL("../../../", import.meta.url));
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

// The log lives outside the project: a check artifact is not a node output and must not dirty the tree.
const CHECK_JS = `const fs = require('fs');
const log = process.env.GV_CHECK_LOG;
fs.appendFileSync(log, 'START ' + Date.now() + ' ' + process.pid + '\\n');
setTimeout(() => fs.appendFileSync(log, 'END ' + Date.now() + ' ' + process.pid + '\\n'), 1000);
`;

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-runtest-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
  delete process.env.GV_CHECK_LOG;
  delete process.env.GV_TEST_CRASH_AT;
  delete process.env.GV_TEST_CRASH_NODE;
});

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

/** Throwaway project: a tiny Node package, a check script with a 1s window, and the graph design committed. */
function initProject(graph: Graph): void {
  dir = mkdtempSync(join(tmpdir(), "graphview-runtest-"));
  process.env.GV_CHECK_LOG = join(tmpdir(), `graphview-checks-${process.pid}-${Date.now()}.log`);
  writeFileSync(process.env.GV_CHECK_LOG, "");
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0", scripts: { test: "node check.js" } }, null, 2));
  writeFileSync(join(dir, "check.js"), CHECK_JS);
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify(graph, null, 2) + "\n");
  git(["init", "-q"]);
  git(["config", "user.name", "Graphview Test"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial"]);
}

const node = (id: string, title: string, directive: string, outputs: string[], check?: string, inputs: string[] = []): GraphNode => ({
  id, title, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs },
  output: { files: outputs, summary: true, ...(check ? { check } : {}) }, checkpoint: false,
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
const view = async (name: string) => (await json(`/api/graphs/${name}`)).body.live as import("../../shared/runstate.ts").LiveRunState | null;
const waitDone = (name: string, ms = 60_000) => until(`run ${name} to finish`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
}, ms);

/** Every npm-test invocation in checks.log as a non-overlapping-by-pid time interval. */
function checkIntervals(): Array<{ start: number; end: number; pid: string }> {
  const raw = readFileSync(process.env.GV_CHECK_LOG!, "utf8");
  if (!raw.trim()) return [];
  const lines = raw.trim().split("\n");
  const open = new Map<string, number>();
  const out: Array<{ start: number; end: number; pid: string }> = [];
  for (const line of lines) {
    const [, kind, ts, pid] = /^(START|END) (\d+) (\d+)$/.exec(line) ?? [];
    if (kind === "START") open.set(pid, Number(ts));
    else if (kind === "END" && open.has(pid)) {
      out.push({ start: open.get(pid)!, end: Number(ts), pid });
      open.delete(pid);
    }
  }
  return out;
}
const overlapping = (ivs: Array<{ start: number; end: number }>) => ivs.some((a, i) => ivs.some((b, j) => i !== j && a.start < b.end && b.start < a.end));
// Nodes commit on their own branches; the app applies each commit onto graph/<name>.
const nodeCommits = () => git(["log", "--format=%s", "graph/g"]).split("\n").filter((s) => s.startsWith("graphview: "));
const dataRoot = () => join(dataDir, readdirSync(dataDir, { withFileTypes: true }).find((d) => d.isDirectory())!.name);
const worktreeOf = (id: string, name = "g") => join(dataRoot(), "worktrees", name, id);
function commitsBySubject(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of git(["log", "--format=%H%x1f%s", "graph/g"]).split("\n").filter(Boolean)) {
    const [hash, subject] = line.split("\x1f");
    if (subject.startsWith("graphview: ")) out.set(subject, git(["show", "--name-only", "--format=", hash]).trim().split("\n").filter(Boolean));
  }
  return out;
}
/** Runtime state is outside the project, in the single <project-hash> folder of GRAPHVIEW_DATA_DIR. */
const stateFile = (name: string, file: string) => {
  const hash = readdirSync(dataDir, { withFileTypes: true }).find((d) => d.isDirectory())!.name;
  return join(dataDir, hash, "graphs", name, file);
};

// ---- spawned server (real SIGKILL) -----------------------------------------------------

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
async function api(port: number, path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
  return { status: res.status, body: await res.json() as any };
}
const postApi = (port: number, path: string, body?: unknown) =>
  api(port, path, { method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
async function waitApiDone(port: number, name: string, predicate: (v: any) => boolean, ms = 90_000) {
  return until(`worker run ${name}`, async () => {
    try {
      const v = (await api(port, `/api/graphs/${name}`)).body?.live;
      return v && predicate(v) ? v : null;
    } catch { return null; }
  }, ms);
}

describe("Phase 3: running graphs", () => {
  it("three-node graph runs end to end: parallel sessions, serialized checks, one commit per node", async () => {
    const graph: Graph = {
      name: "g", goal: "parallel demo", version: 1, parallelCap: 3, nodes: [
        node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"]),
        node("b", "B", "WRITE src/b.ts|b; BASH npm test; SUBMIT", ["src/b.ts"], "npm test", ["src/a.ts"]),
        node("c", "C", "WRITE src/c.ts|c; BASH npm test; SUBMIT", ["src/c.ts"], "npm test", ["src/a.ts"]),
      ],
      edges: [{ from: "a", to: "b", label: "src/a.ts" }, { from: "a", to: "c", label: "src/a.ts" }],
    };
    await setup(graph);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    // B and C are alive at the same time; their checks are not.
    await until("B and C to run together", async () => {
      const v = await view("g");
      return v?.nodes.b?.status === "running" && v?.nodes.c?.status === "running" ? true : null;
    });
    const done = await waitDone("g");
    expect(Object.values(done.nodes).map((n) => n.status)).toEqual(["done", "done", "done"]);
    const ivs = checkIntervals();
    expect(ivs).toHaveLength(4); // one bash in each node + one app check on each submit
    expect(overlapping(ivs)).toBe(false);
    expect(nodeCommits().sort()).toEqual(["graphview: A", "graphview: B", "graphview: C"]);
    expect([...commitsBySubject().entries()].sort()).toEqual([
      ["graphview: A", ["src/a.ts"]], ["graphview: B", ["src/b.ts"]], ["graphview: C", ["src/c.ts"]],
    ]);
  }, 180_000);

  it("survives SIGKILL mid-run without redoing a finished node", async () => {
    const graph: Graph = {
      name: "g", goal: "restart demo", version: 1, parallelCap: 3, nodes: [
        node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"]),
        node("b", "B", "WRITE src/b.ts|b; BASH npm test; SUBMIT", ["src/b.ts"], "npm test", ["src/a.ts"]),
        node("c", "C", "WRITE src/c.ts|c; BASH npm test; SUBMIT", ["src/c.ts"], "npm test", ["src/a.ts"]),
      ],
      edges: [{ from: "a", to: "b", label: "src/a.ts" }, { from: "a", to: "c", label: "src/a.ts" }],
    };
    initProject({ ...graph, defaultModel: "faux/faux-1" });
    const first = await startWorker(dir);
    let before: any;
    try {
      expect((await postApi(first.port, "/api/graphs/g/run")).status).toBe(200);
      await waitApiDone(first.port, "g", (v) => v.nodes.a?.status === "done", 60_000);
      await until("a check to start before the kill", () => readFileSync(process.env.GV_CHECK_LOG!, "utf8").includes("START"), 60_000);
      before = await api(first.port, "/api/graphs/g").then((r) => r.body.live);
    } finally {
      await stopWorker(first.proc); // SIGKILL
    }
    const second = await startWorker(dir);
    try {
      const done = await waitApiDone(second.port, "g", (v) => v.status === "done" || v.status === "attention");
      expect(Object.values(done.nodes).map((n: any) => n.status)).toEqual(["done", "done", "done"]);
      // A was done before the kill: same conversation, still exactly one commit, no second session start.
      expect(done.nodes.a.conversationId).toBe(before.nodes.a.conversationId);
      expect(nodeCommits().sort()).toEqual(["graphview: A", "graphview: B", "graphview: C"]);
    } finally {
      await stopWorker(second.proc);
    }
  }, 180_000);

  it("ask_user parks, survives a restart, and answering via the API resumes the node", async () => {
    const graph: Graph = {
      name: "g", goal: "ask demo", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "ASK why?; WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"])], edges: [],
    };
    initProject({ ...graph, defaultModel: "faux/faux-1" });
    const first = await startWorker(dir);
    let question: any;
    try {
      expect((await postApi(first.port, "/api/graphs/g/run")).status).toBe(200);
      question = await waitApiDone(first.port, "g", (v) => v.inbox.some((i: any) => i.kind === "question" && !i.resolved), 60_000)
        .then((v) => v.inbox.find((i: any) => i.kind === "question"));
      expect(question.text).toBe("why?");
      expect(typeof question.taskId).toBe("number");
    } finally {
      await stopWorker(first.proc);
    }
    const second = await startWorker(dir);
    try {
      const reopened = (await api(second.port, "/api/graphs/g")).body.live;
      expect(reopened.inbox.some((i: any) => i.id === question.id && !i.resolved)).toBe(true);
      expect((await postApi(second.port, "/api/graphs/g/nodes/a/answer", { taskId: question.taskId, text: "because" })).status).toBe(200);
      const done = await waitApiDone(second.port, "g", (v) => v.status === "done" || v.status === "attention");
      expect(done.nodes.a.status).toBe("done");
      expect(nodeCommits()).toEqual(["graphview: A"]);
    } finally {
      await stopWorker(second.proc);
    }
  }, 180_000);

  it("fails a node that writes outside its output contract and commits nothing for it", async () => {
    await setup({ name: "g", goal: "contract demo", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|ok; WRITE evil.txt|oops; SUBMIT", ["src/a.ts"])], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("failed");
    expect(done.nodes.a.failure).toMatch(/Changes outside your output contract: evil\.txt/);
    expect(done.inbox.some((i) => i.kind === "failed" && i.node === "a")).toBe(true);
    expect(nodeCommits()).toEqual([]);
    expect(execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: worktreeOf("a"), encoding: "utf8" })).toContain("evil.txt");
  }, 120_000);

  it("blocks git commit from bash; the node continues and finishes", async () => {
    await setup({ name: "g", goal: "gate demo", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "BASH git commit -m evil; WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"])], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    const convId = (await engine!.run.nodeConversation("g", "a"))!;
    const items = (await engine!.items(convId)).items;
    const blocked = items.find((i: any) => i.kind === "tool" && i.name === "bash" && i.status === "error") as any;
    expect(blocked?.result).toMatch(/blocked: git history is the app's/);
    expect(nodeCommits()).toEqual(["graphview: A"]);
  }, 120_000);

  it("holds rm -rf: Deny returns a tool error and the node continues", async () => {
    await setup({ name: "g", goal: "deny demo", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|ok; BASH sleep 2; BASH rm -rf x; SUBMIT", ["src/a.ts"])], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("the node worktree", () => existsSync(join(worktreeOf("a"), "src/a.ts")), 30_000);
    mkdirSync(join(worktreeOf("a"), "x")); // untracked empty dir: invisible to git, but shows whether rm ran
    const held = await until("held command", async () => {
      const v = await view("g");
      return v?.inbox.find((i) => i.kind === "held" && !i.resolved) ?? null;
    });
    expect(held.text).toBe("rm -rf x");
    expect((await post(`/api/graphs/g/nodes/a/held`, { taskId: held.taskId, allow: false })).status).toBe(200);
    await until("x to survive the denial", () => existsSync(join(worktreeOf("a"), "x")) ? true : null, 5_000);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    const items = (await engine!.items(done.nodes.a.conversationId!)).items;
    expect(items.some((i: any) => i.kind === "tool" && i.name === "bash" && /user denied/.test(i.result ?? ""))).toBe(true);
    expect(nodeCommits()).toEqual(["graphview: A"]);
  }, 120_000);

  it("holds rm -rf: Allow once runs the command and the node finishes", async () => {
    await setup({ name: "g", goal: "allow demo", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|ok; BASH sleep 2; BASH rm -rf x; SUBMIT", ["src/a.ts"])], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("the node worktree", () => existsSync(join(worktreeOf("a"), "src/a.ts")), 30_000);
    mkdirSync(join(worktreeOf("a"), "x"));
    const held = await until("held command", async () => {
      const v = await view("g");
      return v?.inbox.find((i) => i.kind === "held" && !i.resolved) ?? null;
    });
    expect((await post(`/api/graphs/g/nodes/a/held`, { taskId: held.taskId, allow: true })).status).toBe(200);
    await until("x to be removed", () => !existsSync(join(worktreeOf("a"), "x")) ? true : null, 30_000);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(nodeCommits()).toEqual(["graphview: A"]);
  }, 120_000);

  it("fails on a bad check with its output; fixing the script and Retry commits", async () => {
    await setup({ name: "g", goal: "check demo", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"], "node check-strict.js")], edges: [] });
    writeFileSync(join(dir, "check-strict.js"), "console.error('intentional check failure'); process.exit(1);\n");
    git(["add", "check-strict.js"]);
    git(["commit", "-q", "-m", "strict check"]);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await waitDone("g");
    expect(failed.nodes.a.status).toBe("failed");
    expect(failed.nodes.a.failure).toMatch(/Check command failed.*intentional check failure/s);
    expect(nodeCommits()).toEqual([]);

    // User fixes the check script and commits it, then retries the node through the API.
    writeFileSync(join(dir, "check-strict.js"), "console.log('check ok');\n");
    git(["add", "check-strict.js"]);
    git(["commit", "-q", "-m", "fix check script"]);
    git(["branch", "-f", "graph/g", "HEAD"]); // the app's graph branch now carries the fixed check
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(nodeCommits()).toEqual(["graphview: A"]);
    expect(commitsBySubject().get("graphview: A")).toEqual(["src/a.ts"]);
  }, 120_000);

  it("runs with a dirty project tree and leaves the project untouched", async () => {
    await setup({ name: "g", goal: "refusal demo", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"])], edges: [] });
    writeFileSync(join(dir, "dirty.txt"), "dirty");
    const head = git(["rev-parse", "HEAD"]);
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    expect(git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe(branch);
    expect(git(["status", "--porcelain"]).trim()).toBe("?? dirty.txt");
    // The proposal store lives outside the project; write a pending proposal directly.
    const proposal = stateFile("g", "proposal.json");
    mkdirSync(join(proposal, ".."), { recursive: true });
    writeFileSync(proposal, JSON.stringify({ base: { hash: "x" }, graph: { name: "g", version: 1, nodes: [], edges: [] }, diff: [] }));
    const pending = await post("/api/graphs/g/run");
    expect(pending.status).toBe(409);
    expect(pending.body.errors.join(" ")).toMatch(/pending proposal/);
  }, 120_000);

  it("pause then resume completes, reusing the node worktree without touching the project", async () => {
    await setup({ name: "g", goal: "pause demo", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "BASH sleep 2; WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"])], edges: [] });
    const head = git(["rev-parse", "HEAD"]);
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("node a running", async () => (await view("g"))?.nodes.a?.status === "running");
    await until("the worktree to exist", () => existsSync(worktreeOf("a")));
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    expect((await view("g"))?.status).toBe("paused");
    expect(existsSync(worktreeOf("a"))).toBe(true); // pause keeps the worktree
    expect(git(["status", "--porcelain"])).toBe("");
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    expect(git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe(branch);

    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(git(["status", "--porcelain"])).toBe("");
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    expect(git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe(branch);
    expect(nodeCommits()).toEqual(["graphview: A"]);
  }, 180_000);

  it("fails a node that overwrites another node's declared output; the graph file is unchanged", async () => {
    await setup({ name: "g", goal: "overwrite demo", version: 1, parallelCap: 3,
      nodes: [
        node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"]),
        node("b", "B", "WRITE src/b.ts|b; WRITE src/a.ts|hijack; SUBMIT", ["src/b.ts"], undefined, ["src/a.ts"]),
      ],
      edges: [{ from: "a", to: "b", label: "src/a.ts" }] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.b.status).toBe("failed");
    expect(done.nodes.b.failure).toMatch(/Changes outside your output contract: src\/a\.ts/);
    expect(nodeCommits()).toEqual(["graphview: A"]);
    expect(git(["show", "graph/g:src/a.ts"]).trim()).toBe("a");
    expect(existsSync(worktreeOf("b"))).toBe(true); // failed worktree kept for Retry
  }, 120_000);

  it("a sibling's broken file in its own worktree cannot break another node's check", async () => {
    await setup({ name: "g", goal: "isolation demo", version: 1, parallelCap: 3,
      nodes: [
        node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"]),
        node("b", "B", "WRITE src/b.ts|b; BASH npm test; SUBMIT", ["src/b.ts"], "npm test", ["src/a.ts"]),
        node("c", "C", "WRITE check.js|process.exit(1); BASH sleep 3; SUBMIT", ["src/c.ts"], undefined, ["src/a.ts"]),
      ],
      edges: [{ from: "a", to: "b", label: "src/a.ts" }, { from: "a", to: "c", label: "src/a.ts" }] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("B and C to run together", async () => {
      const v = await view("g");
      return v?.nodes.b?.status === "running" && v?.nodes.c?.status === "running" ? true : null;
    });
    const done = await waitDone("g");
    expect(done.nodes.b.status).toBe("done");
    expect(done.nodes.c.status).toBe("failed");
    expect(overlapping(checkIntervals())).toBe(false);
    expect(checkIntervals()).toHaveLength(2); // B's bash plus B's submit check; C's broken check.js is isolated
    expect(nodeCommits().sort()).toEqual(["graphview: A", "graphview: B"]);
  }, 180_000);

  it("an approved npm publish still takes the command lock against a concurrent npm test", async () => {
    await setup({ name: "g", goal: "publish lock demo", version: 1, parallelCap: 3,
      nodes: [
        node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"]),
        node("b", "B", "BASH npm publish --dry-run || true && sleep 4 && node check.js; WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], undefined, ["src/a.ts"]),
        node("c", "C", "BASH sleep 3; BASH npm test; WRITE src/c.ts|c; SUBMIT", ["src/c.ts"], undefined, ["src/a.ts"]),
      ],
      edges: [{ from: "a", to: "b", label: "src/a.ts" }, { from: "a", to: "c", label: "src/a.ts" }] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const held = await until("held npm publish", async () => {
      const v = await view("g");
      return v?.inbox.find((i) => i.kind === "held" && !i.resolved) ?? null;
    });
    expect(held.text).toContain("npm publish");
    expect((await post("/api/graphs/g/nodes/b/held", { taskId: held.taskId, allow: true })).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.b.status).toBe("done");
    expect(done.nodes.c.status).toBe("done");
    expect(checkIntervals()).toHaveLength(2);
    expect(overlapping(checkIntervals())).toBe(false);
  }, 180_000);

  it("blocks git history commands hidden behind -C, --git-dir, env prefixes and bash -c", async () => {
    await setup({ name: "g", goal: "gate parsing demo", version: 1, parallelCap: 3,
      nodes: [node("a", "A",
        'BASH git -C . commit -m evil; BASH git --git-dir=.git commit -m evil; BASH GIT_DIR=.git git commit -m evil; BASH bash -c "git commit -m evil"; WRITE src/a.ts|ok; SUBMIT',
        ["src/a.ts"])], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    const convId = (await engine!.run.nodeConversation("g", "a"))!;
    const items = (await engine!.items(convId)).items as any[];
    const blocked = items.filter((i) => i.kind === "tool" && i.name === "bash" && i.status === "error");
    expect(blocked).toHaveLength(4);
    expect(blocked.every((i) => /blocked: git history is the app's/.test(i.result ?? ""))).toBe(true);
    expect(nodeCommits()).toEqual(["graphview: A"]);
  }, 120_000);

  it("recovers a crash after apply even when a sibling already moved the graph branch", async () => {
    const graph: Graph = {
      name: "g", goal: "idempotent apply", version: 1, parallelCap: 3, nodes: [
        node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"]),
        node("b", "B", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], undefined, ["src/a.ts"]),
        // B lands first; C is still working when the process is killed after its cherry-pick.
        node("c", "C", "BASH sleep 3; WRITE src/c.ts|c; SUBMIT", ["src/c.ts"], undefined, ["src/a.ts"]),
      ],
      edges: [{ from: "a", to: "b", label: "src/a.ts" }, { from: "a", to: "c", label: "src/a.ts" }],
    };
    initProject({ ...graph, defaultModel: "faux/faux-1" });
    process.env.GV_TEST_CRASH_AT = "after-apply";
    process.env.GV_TEST_CRASH_NODE = "c";
    const first = await startWorker(dir);
    try {
      expect((await postApi(first.port, "/api/graphs/g/run")).status).toBe(200);
      await until("B to land before C", () => git(["log", "--format=%s", "graph/g"]).includes("graphview: B"), 60_000);
      await until("C's apply to land", () => git(["log", "--format=%s", "graph/g"]).includes("graphview: C"), 60_000);
      await until("the crashed worker to exit", () => first.proc.exitCode !== null || first.proc.signalCode !== null, 10_000);
    } finally {
      await stopWorker(first.proc);
      delete process.env.GV_TEST_CRASH_AT;
      delete process.env.GV_TEST_CRASH_NODE;
    }
    const second = await startWorker(dir);
    try {
      const done = await waitApiDone(second.port, "g", (v) => v.status === "done" || v.status === "attention");
      expect(done.nodes.c.status).toBe("done");
      expect(Object.values(done.nodes).map((n: any) => n.status)).toEqual(["done", "done", "done"]);
      expect(nodeCommits().filter((s) => s === "graphview: C")).toHaveLength(1);
      expect(git(["log", "--format=%B", "graph/g"])).toMatch(/Graphview-Node: g\/c/);
      expect(nodeCommits().sort()).toEqual(["graphview: A", "graphview: B", "graphview: C"]);
    } finally {
      await stopWorker(second.proc);
    }
  }, 180_000);

  it("prunes worktrees and branches for nodes removed from the graph on the next run start", async () => {
    await setup({ name: "g", goal: "prune demo", version: 1, parallelCap: 3,
      nodes: [
        node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"]),
        node("b", "B", "WRITE src/b.ts|b; WRITE evil.txt|oops; SUBMIT", ["src/b.ts"]),
      ], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const first = await waitDone("g");
    expect(first.nodes.b.status).toBe("failed");
    expect(existsSync(worktreeOf("b"))).toBe(true);

    const path = join(dir, ".graph/g/graph.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...saved, nodes: saved.nodes.filter((n: any) => n.id === "a"), edges: [] }, null, 2));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    expect(existsSync(worktreeOf("b"))).toBe(false);
    expect(git(["branch", "--list", "node/g/b"]).trim()).toBe("");
    expect((await view("g"))?.nodes.b).toBeUndefined();
  }, 120_000);
});
