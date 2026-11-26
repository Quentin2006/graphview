// Review fixes: stale-checkpoint Skip semantics, serialized git writes, crash recovery after a revert.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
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
let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-fix-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
  delete process.env.GV_TEST_CRASH_AT;
});
const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const node = (id: string, title: string, directive: string, outputs: string[], inputs: string[] = [], checkpoint = false): GraphNode => ({
  id, title, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs },
  output: { files: outputs, summary: true }, checkpoint,
});
function initProject(g: Graph) {
  dir = mkdtempSync(join(tmpdir(), "graphview-fix-"));
  mkdirSync(join(dir, ".graph", g.name), { recursive: true });
  writeFileSync(join(dir, ".graph/g/graph.json"), JSON.stringify(g, null, 2) + "\n");
  git(["init", "-q"]);
  git(["config", "user.name", "Graphview Test"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial"]);
}
async function setup(g: Graph) {
  const { models, model } = nodeModels();
  initProject({ ...g, defaultModel: `${model.provider}/${model.modelId}` });
  engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine });
}
const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async () => (await json("/api/graphs/g")).body.live as LiveRunState | null;
const done = (ms = 60_000) => until("run to finish", async () => {
  const v = await view(); return v && (v.status === "done" || v.status === "attention") ? v : null;
}, ms);
const writeGraph = (g: Graph) => writeFileSync(join(dir, ".graph/g/graph.json"), JSON.stringify(g, null, 2) + "\n");
const currentGraph = (): Graph => JSON.parse(readFileSync(join(dir, ".graph/g/graph.json"), "utf8"));
const revertCommits = () => git(["log", "--format=%s", "graph/g"]).split("\n").filter((s) => s === "graphview: revert stale outputs").length;
const show = (path: string, branch = "graph/g") => {
  try { return git(["show", `${branch}:${path}`]); } catch { return ""; }
};
const chain = (): Graph => ({
  name: "g", goal: "fix demo", version: 1, parallelCap: 4,
  nodes: [node("a", "A", "WRITE src/a.ts|v1; SUBMIT", ["src/a.ts"]),
          node("b", "B", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], ["src/a.ts"], true),
          node("c", "C", "WRITE src/c.ts|c; SUBMIT", ["src/c.ts"], ["src/b.ts"])],
  edges: [{ from: "a", to: "b", label: "a" }, { from: "b", to: "c", label: "b" }],
});
async function reachFirstStaleCheckpoint() {
  expect((await post("/api/graphs/g/run")).status).toBe(200);
  await until("B checkpoint", async () => {
    const v = await view(); return v?.nodes.b?.status === "checkpoint" ? v : null;
  });
  expect((await post("/api/graphs/g/nodes/b/checkpoint/approve")).status).toBe(200);
  await done();
  const g = currentGraph();
  g.nodes.find((n) => n.id === "a")!.prompt = "DIRECTIVE: WRITE src/a.ts|v2; SUBMIT";
  writeGraph(g);
  expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
  return until("B stale checkpoint", async () => {
    const v = await view();
    return v?.nodes.b?.status === "stale" && v.inbox.some((i: any) => i.kind === "rerun" && i.node === "b" && !i.resolved) ? v : null;
  });
}

let workerOut = "";
async function startWorker(extraEnv: Record<string, string> = {}): Promise<{ proc: ChildProcess; port: number }> {
  workerOut = "";
  const proc = spawn(process.execPath, ["src/server/testing/run-restart-worker.ts"], {
    cwd: appDir,
    env: { ...process.env, NODE_ENV: "test", VITEST: "1", PROJECT_DIR: dir, GRAPHVIEW_DATA_DIR: dataDir, PORT: "0", ...extraEnv },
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

describe("P1: stale checkpoint Skip/Yes semantics", () => {
  it("Skip keeps the checkpoint's applied files on graph/<name>, records the skip and finishes the run", async () => {
    await setup(chain());
    await reachFirstStaleCheckpoint();
    expect(git(["show", "graph/g:src/b.ts"])).toBe("b");
    expect((await post("/api/graphs/g/nodes/b/rerun", { yes: false })).status).toBe(200);
    const finished = await until("run to finish after Skip", async () => {
      const v = await view();
      return v && v.status === "done" && v.nodes.b?.status === "done" && v.nodes.c?.status === "done" ? v : null;
    }, 20_000);
    expect(finished.nodes.b.skipNote).toMatch(/skipped re-run \(kept output from /);
    expect(git(["show", "graph/g:src/b.ts"])).toBe("b");
    expect(git(["show", "graph/g:src/c.ts"])).toBe("c");
    expect(git(["show", "graph/g:src/a.ts"])).toBe("v2");
    expect(revertCommits()).toBe(1); // A only, never B or C
  }, 120_000);

  it("Yes reverts the checkpoint's output and re-runs it and its consumer", async () => {
    await setup(chain());
    await reachFirstStaleCheckpoint();
    expect(git(["show", "graph/g:src/b.ts"])).toBe("b"); // still applied until the user answers
    expect((await post("/api/graphs/g/nodes/b/rerun", { yes: true })).status).toBe(200);
    await until("B checkpoint again", async () => {
      const v = await view(); return v?.nodes.b?.status === "checkpoint" ? v : null;
    });
    expect(revertCommits()).toBe(2); // A at invalidation; B and C on the Yes answer
    expect(show("src/b.ts")).toBe(""); // reverted; B's new commit is still on its node branch
    expect((await post("/api/graphs/g/nodes/b/checkpoint/approve")).status).toBe(200);
    const finished = await done();
    expect(finished.nodes.b.status).toBe("done");
    expect(finished.nodes.c.status).toBe("done");
    expect(git(["show", "graph/g:src/b.ts"])).toBe("b");
    expect(git(["show", "graph/g:src/c.ts"])).toBe("c");
  }, 120_000);

  it("Skip un-stales a consumer with no other cause but keeps a consumer also downstream of the changed node stale", async () => {
    const g = chain();
    g.nodes.find((n) => n.id === "c")!.input.files = ["src/a.ts", "src/b.ts"];
    g.edges.push({ from: "a", to: "c", label: "a" });
    await setup(g);
    await reachFirstStaleCheckpoint();
    expect((await post("/api/graphs/g/nodes/b/rerun", { yes: false })).status).toBe(200);
    const finished = await until("C to re-run from its remaining cause", async () => {
      const v = await view();
      return v && v.status === "done" && v.nodes.b?.status === "done" && v.nodes.c?.status === "done" ? v : null;
    }, 30_000);
    expect(finished.nodes.c.staleReason).toMatch(/Retry/);
    expect(finished.nodes.b.skipNote).toMatch(/skipped re-run/);
    expect(git(["show", "graph/g:src/a.ts"])).toBe("v2");
    expect(git(["show", "graph/g:src/b.ts"])).toBe("b");
    expect(git(["show", "graph/g:src/c.ts"])).toBe("c");
  }, 120_000);
});

describe("P2: serialized graph writes", () => {
  it("two concurrent invalidations land one revert commit each and leave no temp worktrees", async () => {
    const g: Graph = {
      name: "g", goal: "concurrent invalidations", version: 1, parallelCap: 4,
      nodes: [node("a", "A", "WRITE src/a.ts|v1; SUBMIT", ["src/a.ts"]),
              node("b", "B", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], ["src/a.ts"]),
              node("d", "D", "WRITE src/d.ts|v1; SUBMIT", ["src/d.ts"]),
              node("e", "E", "WRITE src/e.ts|e; SUBMIT", ["src/e.ts"], ["src/d.ts"])],
      edges: [{ from: "a", to: "b", label: "a" }, { from: "d", to: "e", label: "d" }],
    };
    await setup(g);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await done();
    const next = currentGraph();
    next.nodes.find((n) => n.id === "a")!.prompt = "DIRECTIVE: WRITE src/a.ts|v2; SUBMIT";
    next.nodes.find((n) => n.id === "d")!.prompt = "DIRECTIVE: WRITE src/d.ts|v3; SUBMIT";
    writeGraph(next);
    const [ra, rd] = await Promise.all([
      post("/api/graphs/g/nodes/a/retry"), post("/api/graphs/g/nodes/d/retry"),
    ]);
    expect([ra.status, rd.status]).toEqual([200, 200]);
    const finished = await until("both chains to land again", async () => {
      const v = await view();
      return v && v.status === "done" && git(["show", "graph/g:src/a.ts"]) === "v2" && git(["show", "graph/g:src/d.ts"]) === "v3" ? v : null;
    }, 60_000);
    expect(finished.nodes.b.status).toBe("done");
    expect(finished.nodes.e.status).toBe("done");
    expect(revertCommits()).toBe(2);
    expect(git(["worktree", "list", "--porcelain"])).not.toMatch(/_apply-|_revert-|_apply\b|_revert\b/);
  }, 150_000);
});

describe("P3: crash recovery after a revert", () => {
  it("a crash right after the revert commit lands leaves a stale node that re-runs, with exactly one revert", async () => {
    const g: Graph = {
      name: "g", goal: "revert crash", version: 1, parallelCap: 3,
      nodes: [node("a", "A", "WRITE src/a.ts|v1; SUBMIT", ["src/a.ts"]),
              node("b", "B", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], ["src/a.ts"])],
      edges: [{ from: "a", to: "b", label: "a" }],
    };
    initProject({ ...g, defaultModel: "faux/faux-1" });
    const first = await startWorker();
    try {
      expect((await postApi(first.port, "/api/graphs/g/run")).status).toBe(200);
      await until("first run done", async () => {
        const v = (await api(first.port, "/api/graphs/g")).body?.live;
        return v?.status === "done" ? v : null;
      });
      const next = currentGraph();
      next.nodes.find((n) => n.id === "a")!.prompt = "DIRECTIVE: WRITE src/a.ts|v2; SUBMIT";
      writeGraph(next);
    } finally { await stopWorker(first.proc); }
    const crashed = await startWorker({ GV_TEST_CRASH_AT: "after-revert" });
    try {
      try { await postApi(crashed.port, "/api/graphs/g/nodes/a/retry"); } catch { /* the crash kills the response */ }
      await until("revert commit to land", () => revertCommits() === 1 ? true : null, 60_000);
      await until("the worker to die", () => crashed.proc.exitCode !== null || crashed.proc.signalCode !== null ? true : null, 30_000);
    } finally { await stopWorker(crashed.proc); }
    const second = await startWorker();
    try {
      const v = await until("recovered run to finish", async () => {
        const live = (await api(second.port, "/api/graphs/g")).body?.live;
        return live?.status === "done" && git(["show", "graph/g:src/a.ts"]) === "v2" ? live : null;
      }, 90_000);
      expect(v.nodes.b.status).toBe("done");
      expect(v.nodes.b.staleReason).toMatch(/Retry/);
      expect(revertCommits()).toBe(1);
      expect(git(["show", "graph/g:src/b.ts"])).toBe("b");
    } finally { await stopWorker(second.proc); }
  }, 240_000);
});
