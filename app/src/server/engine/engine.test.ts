import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../app.ts";
import { createProposeHandler, readArchitect } from "../architect.ts";
import { createEngine, type Engine } from "./engine.ts";
import { proposalModels } from "../testing/faux.ts";

const appDir = fileURLToPath(new URL("../../../", import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 20_000): Promise<T> {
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
let engine: Engine;
let app: ReturnType<typeof createApp>;
let modelRef: { provider: string; modelId: string };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "graphview-engine-"));
  mkdirSync(join(dir, ".graph"), { recursive: true });
  dataDir = mkdtempSync(join(tmpdir(), "graphview-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  const { models, model } = proposalModels("g");
  modelRef = model;
  engine = await createEngine({ projectDir: dir, models, onPropose: createProposeHandler(dir) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
});

afterEach(async () => {
  await engine?.close();
  delete process.env.GRAPHVIEW_DATA_DIR;
});

const json = async (p: string, init?: RequestInit) => {
  const res = await app.request(p, init);
  return { status: res.status, body: (await res.json()) as any };
};
const createGraph = (name: string, goal = "Build the thing") =>
  json("/api/graphs", { method: "POST", body: JSON.stringify({ name, goal }), headers: { "content-type": "application/json" } });
const getGraph = (name: string) => json(`/api/graphs/${name}`);

/** Runtime state lives in the data dir, under the single <project-hash> folder. */
const stateFile = (data: string, name: string, file: string) => {
  const hash = readdirSync(data, { withFileTypes: true }).find((d) => d.isDirectory())!.name;
  return join(data, hash, "graphs", name, file);
};

function initRepo() {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Graphview Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "tiny project\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

async function pendingProposal(name: string) {
  return until("a pending proposal", async () => (await getGraph(name)).body.proposal);
}

async function conversationItems(name: string) {
  const meta = await readArchitect(dir, name);
  return (await engine.items(meta!.conversationId)).items;
}

describe("Architect proposals", () => {
  it("rejects an invalid proposal, accepts the retry, then applies and commits only graph.json", async () => {
    initRepo();

    expect((await createGraph("g")).status).toBe(201);
    const proposal = await pendingProposal("g");

    // Invalid first, valid retry: two propose_graph calls, the first with errors.
    const calls = (await conversationItems("g")).filter((i: any) => i.kind === "tool" && i.name === "propose_graph") as any[];
    expect(calls.map((c) => c.status)).toEqual(["error", "done"]);
    expect(calls[0].result).toMatch(/not produced by any upstream node/);
    expect(calls[0].result).toMatch(/may both write/);
    expect(calls[1].result).toMatch(/proposal shown to the user/);

    expect(proposal.graph.version).toBe(1);
    expect(proposal.graph.name).toBe("g");
    expect(proposal.graph.nodes.map((n: any) => n.id)).toEqual(["a", "b"]);
    expect(proposal.graph.defaultModel).toBe(`${modelRef.provider}/${modelRef.modelId}`);
    expect(proposal.diff.join("\n")).toMatch(/\+ node "a"/);
    expect(existsSync(join(dir, ".graph/g/graph.json"))).toBe(false); // never written by propose_graph
    // Runtime state is outside the project: only the design lands in .graph/<name>/.
    expect(existsSync(stateFile(dataDir, "g", "proposal.json"))).toBe(true);
    expect(existsSync(join(dir, ".graph/g/proposal.json"))).toBe(false);
    expect(existsSync(join(dir, ".graph/g/architect.json"))).toBe(false);

    const approved = await json("/api/graphs/g/proposal/approve", { method: "POST" });
    expect(approved.status).toBe(200);
    expect(approved.body.committed).toBe(true);

    const saved = JSON.parse(readFileSync(join(dir, ".graph/g/graph.json"), "utf8"));
    expect(saved.version).toBe(1);
    expect(saved.nodes).toHaveLength(2);
    expect(existsSync(stateFile(dataDir, "g", "proposal.json"))).toBe(false);
    expect(readdirSync(join(dir, ".graph/g"))).toEqual(["graph.json"]);

    const files = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: dir, encoding: "utf8" }).trim().split("\n").filter(Boolean);
    expect(files).toEqual([".graph/g/graph.json"]);
    expect(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: dir, encoding: "utf8" }).trim()).toBe("graphview: g v1");
  });

  it("discards the proposal, tells the Architect, and leaves graph.json absent", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");

    const res = await json("/api/graphs/g/proposal/discard", { method: "POST" });
    expect(res.status).toBe(200);
    expect(existsSync(stateFile(dataDir, "g", "proposal.json"))).toBe(false);
    expect(existsSync(join(dir, ".graph/g/graph.json"))).toBe(false);

    // notify() submits an input, so the Architect actually answers the discard.
    const answer = await until("the Architect's answer to the discard", async () =>
      (await conversationItems("g")).find((i: any) => i.kind === "ai" && /Understood/.test(i.text)));
    expect(answer).toBeTruthy();
    const note = (await conversationItems("g")).find((i: any) => i.kind === "sys" && /discarded your proposal/.test(i.text));
    expect(note).toBeTruthy();
  });

  it("saves without a commit when the project is not a git repo", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const res = await json("/api/graphs/g/proposal/approve", { method: "POST" });
    expect(res.status).toBe(200);
    expect(res.body.committed).toBe(false);
    expect(res.body.reason).toMatch(/not a git repository/);
    expect(existsSync(join(dir, ".graph/g/graph.json"))).toBe(true);
  });

  it("returns 404 for approve/discard of a graph that does not exist", async () => {
    expect((await json("/api/graphs/nope/proposal/approve", { method: "POST" })).status).toBe(404);
    expect((await json("/api/graphs/nope/proposal/discard", { method: "POST" })).status).toBe(404);
  });

  it("serializes concurrent approves: one write, one commit, the other gets 409", async () => {
    initRepo();
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");

    const [a, b] = await Promise.all([
      json("/api/graphs/g/proposal/approve", { method: "POST" }),
      json("/api/graphs/g/proposal/approve", { method: "POST" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a.body.committed, b.body.committed].filter(Boolean)).toHaveLength(1);
    expect((b.status === 409 ? b.body.errors : a.body.errors).join(" ")).toMatch(/no pending proposal/);

    const commits = execFileSync("git", ["log", "--format=%s"], { cwd: dir, encoding: "utf8" })
      .split("\n").filter((l) => l.startsWith("graphview:"));
    expect(commits).toEqual(["graphview: g v1"]);
    expect(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: dir, encoding: "utf8" }).trim()).toBe("2");
  });

  it("refuses a stale approve (graph.json edited meanwhile) with 409 and keeps the graph", async () => {
    initRepo();
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    expect((await json("/api/graphs/g/proposal/approve", { method: "POST" })).status).toBe(200);
    const saved = JSON.parse(readFileSync(join(dir, ".graph/g/graph.json"), "utf8"));

    // A second proposal, based on v1.
    const meta = await readArchitect(dir, "g");
    await engine.sendMessage(meta!.conversationId, "improve the graph");
    const second = await until("a second proposal", async () => {
      const p = (await getGraph("g")).body.proposal;
      return p && p.graph.version === 2 ? p : null;
    });
    expect(second.base.hash).toBeTruthy();

    // Someone edits the design through the UI while the proposal is pending.
    const edited = { ...saved, goal: "edited while a proposal was pending" };
    const put = await json("/api/graphs/g", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(edited),
    });
    expect(put.status).toBe(200);

    const res = await json("/api/graphs/g/proposal/approve", { method: "POST" });
    expect(res.status).toBe(409);
    expect(res.body.errors.join(" ")).toMatch(/graph changed since this proposal/);
    expect(JSON.parse(readFileSync(join(dir, ".graph/g/graph.json"), "utf8")).goal).toBe(edited.goal);
    expect(existsSync(stateFile(dataDir, "g", "proposal.json"))).toBe(true); // still pending
  });

  it("drops the watcher when the SSE client disconnects", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");

    const res = await app.request("/api/graphs/g/architect/stream");
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read(); // the snapshot
    await until("the watch to register", () => engine.activeWatches() === 1);

    await reader.cancel();
    await until("the watcher to be removed", () => engine.activeWatches() === 0);
  });
});

// ---- kill and restart -----------------------------------------------------
function startWorker(projectDir: string, data: string): Promise<{ proc: ChildProcess; port: number }> {
  const proc = spawn(process.execPath, ["src/server/testing/restart-worker.ts"], {
    cwd: appDir,
    env: { ...process.env, PROJECT_DIR: projectDir, GRAPHVIEW_DATA_DIR: data, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let out = "";
    let settled = false;
    const onData = (d: Buffer) => {
      out += d.toString();
      const m = /LISTENING (\d+)/.exec(out);
      if (m && !settled) {
        settled = true;
        resolve({ proc, port: Number(m[1]) });
      }
    };
    proc.stdout!.on("data", onData);
    proc.stderr!.on("data", (d) => { out += d.toString(); });
    proc.on("exit", (code) => { if (!settled) reject(new Error(`worker exited ${code}: ${out}`)); });
    setTimeout(() => { if (!settled) reject(new Error(`worker did not start: ${out}`)); }, 20_000);
  });
}

async function stopWorker(proc: ChildProcess) {
  if (proc.exitCode !== null) return;
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  proc.kill("SIGKILL");
  await exited;
}

/** First SSE event of a given name from the stream. */
async function firstEvent(port: number, name: string, event: string, ms = 20_000): Promise<any> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/graphs/${name}/architect/stream`, { signal: ctl.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("stream ended before the event");
      buf += dec.decode(value, { stream: true });
      const blocks = buf.split("\n\n");
      buf = blocks.pop() ?? "";
      for (const b of blocks) {
        const ev = /^event: (.+)$/m.exec(b)?.[1];
        const data = /^data: (.+)$/m.exec(b)?.[1];
        if (ev === event && data) {
          ctl.abort();
          return JSON.parse(data);
        }
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

describe("restart with a proposal pending", () => {
  it("survives SIGKILL: proposal and transcript are still there", async () => {
    const project = mkdtempSync(join(tmpdir(), "graphview-restart-"));
    mkdirSync(join(project, ".graph"), { recursive: true });
    const data = mkdtempSync(join(tmpdir(), "graphview-restart-data-"));

    const first = await startWorker(project, data);
    const proposalPath = stateFile(data, "g", "proposal.json");
    try {
      const res = await fetch(`http://127.0.0.1:${first.port}/api/graphs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "g", goal: "Build the thing" }),
      });
      expect(res.status).toBe(201);
      await until("proposal.json on disk", () => existsSync(proposalPath), 25_000);
      // Wait for the valid proposal so the transcript holds both propose_graph calls.
      await until("valid proposal", () => {
        try {
          const p = JSON.parse(readFileSync(proposalPath, "utf8"));
          return p.graph.nodes.length === 2;
        } catch {
          return false;
        }
      }, 25_000);
    } finally {
      await stopWorker(first.proc);
    }

    const second = await startWorker(project, data);
    try {
      const g = await (await fetch(`http://127.0.0.1:${second.port}/api/graphs/g`)).json() as any;
      expect(g.proposal).toBeTruthy();
      // The project holds the design only; the Architect and proposal survive in the data dir.
      expect(existsSync(join(project, ".graph/g/architect.json"))).toBe(false);
      expect(existsSync(join(project, ".graph/g/proposal.json"))).toBe(false);
      expect(g.proposal.graph.nodes.map((n: any) => n.id)).toEqual(["a", "b"]);

      const snapshot = await firstEvent(second.port, "g", "snapshot");
      const texts = snapshot.items.filter((i: any) => i.kind === "user").map((i: any) => i.text);
      expect(texts).toContain("Build the thing");
      const tools = snapshot.items.filter((i: any) => i.kind === "tool" && i.name === "propose_graph");
      expect(tools.length).toBeGreaterThanOrEqual(2);
      expect(tools.some((t: any) => t.status === "error")).toBe(true);
    } finally {
      await stopWorker(second.proc);
    }
  }, 90_000);
});
