// Run-engine tests: a deterministic faux model in a plain temp folder (no git repo required).
// Spawned workers make SIGKILL real: the process holding SQLite really dies and a second one resumes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { startWorker, stopWorker } from "../testing/worker.ts";
import { classify } from "./run.ts";
import { setRunSettings } from "./settings.ts";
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

/** The check log lives outside the project: a check artifact must not be mistaken for a node output. */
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
  vi.restoreAllMocks();
  delete process.env.GV_TEST_ABORT_NODE;
  await engine?.close().catch(() => {});
  engine = undefined;
  for (const k of ["GRAPHVIEW_DATA_DIR", "GV_CHECK_LOG", "GV_TEST_CRASH_AT", "GV_TEST_CRASH_NODE"]) delete process.env[k];
});

/** A tiny Node package in a plain temp folder — deliberately NOT a git repo. */
function initProject(graph: Graph): void {
  dir = mkdtempSync(join(tmpdir(), "graphview-runtest-"));
  process.env.GV_CHECK_LOG = join(tmpdir(), `graphview-checks-${process.pid}-${Date.now()}.log`);
  writeFileSync(process.env.GV_CHECK_LOG, "");
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tiny", version: "1.0.0", scripts: { test: "node check.js" } }, null, 2));
  writeFileSync(join(dir, "check.js"), CHECK_JS);
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify(graph, null, 2) + "\n");
}

const node = (id: string, title: string, directive: string, outputs: string[], check?: string, inputs: string[] = []): GraphNode => ({
  id, title, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs },
  output: { files: outputs, summary: true, ...(check ? { check } : {}) },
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
const waitDone = (name: string, ms = 60_000) => until(`run ${name} to finish`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
}, ms);

function checkIntervals(): Array<{ start: number; end: number; pid: string }> {
  const raw = readFileSync(process.env.GV_CHECK_LOG!, "utf8");
  const open = new Map<string, number>();
  const out: Array<{ start: number; end: number; pid: string }> = [];
  for (const line of raw.trim().split("\n").filter(Boolean)) {
    const [, kind, ts, pid] = /^(START|END) (\d+) (\d+)$/.exec(line) ?? [];
    if (kind === "START") open.set(pid, Number(ts));
    else if (kind === "END" && open.has(pid)) { out.push({ start: open.get(pid)!, end: Number(ts), pid }); open.delete(pid); }
  }
  return out;
}
const overlapping = (ivs: Array<{ start: number; end: number }>) =>
  ivs.some((a, i) => ivs.some((b, j) => i !== j && a.start < b.end && b.start < a.end));
const startCount = () => readFileSync(process.env.GV_CHECK_LOG!, "utf8").split("\n").filter((l) => l.startsWith("START")).length;

// ---- spawned server (real SIGKILL) -----------------------------------------------------
const startRunWorker = (extra: Record<string, string> = {}) =>
  startWorker("run-restart-worker.ts", { PROJECT_DIR: dir, GRAPHVIEW_DATA_DIR: dataDir, ...extra });
const api = async (port: number, path: string, init?: RequestInit): Promise<any> => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
  return { status: res.status, body: await res.json() as any };
};
const postApi = (port: number, path: string, body?: unknown) =>
  api(port, path, { method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const waitApiDone = (port: number, name: string, predicate: (v: any) => boolean, ms = 90_000) =>
  until(`worker run ${name}`, async () => {
    try {
      const v = (await api(port, `/api/graphs/${name}`)).body?.live;
      return v && predicate(v) ? v : null;
    } catch { return null; }
  }, ms);

/** A node of a test that must fail on its first attempt: the attempt limit is a global run setting now. */
const one = (n: GraphNode): GraphNode => { setRunSettings({ maxAttempts: 1, raiseAfter: 1 }); return n; };

const graph3 = (cap?: number): Graph => ({
  name: "g", goal: "parallel demo", version: 1, nodes: [
    node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"]),
    node("b", "B", "WRITE src/b.ts|b; BASH npm test; SUBMIT; SUBMIT", ["src/b.ts"], "npm test", ["src/a.ts"]),
    node("c", "C", "WRITE src/c.ts|c; BASH npm test; SUBMIT", ["src/c.ts"], "npm test", ["src/a.ts"]),
  ],
  edges: [{ from: "a", to: "b", label: "src/a.ts" }, { from: "a", to: "c", label: "src/a.ts" }],
});

describe("MVP run engine", () => {
  it("A→B and A→C with cap 2: B and C run together but their checks never overlap", async () => {
    await setup(graph3(2));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("B and C to run together", async () => {
      const v = await view("g");
      return v?.nodes.b?.status === "running" && v?.nodes.c?.status === "running" ? true : null;
    });
    const done = await waitDone("g");
    expect(Object.values(done.nodes).map((n) => n.status)).toEqual(["done", "done", "done"]);
    expect(checkIntervals()).toHaveLength(4); // a bash check and an app check for each of B and C
    expect(overlapping(checkIntervals())).toBe(false);
    for (const f of ["src/a.ts", "src/b.ts", "src/c.ts"]) expect(existsSync(join(dir, f))).toBe(true);
    expect(done.nodes.b.outputFiles).toContain("src/b.ts");
    expect(existsSync(join(dataDir, "worktrees"))).toBe(false); // no worktrees any more
  }, 180_000);

  it("defaults the parallel cap to 2", async () => {
    await setup({
      name: "g", goal: "cap demo", version: 1,  nodes: ["a", "b", "c"].map((id) =>
        node(id, id.toUpperCase(), `BASH sleep 3; WRITE src/${id}.ts|${id}; SUBMIT`, [`src/${id}.ts`])), edges: [],
    });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    let peak = 0, sawTwo = false;
    await until("all three done", async () => {
      const v = await view("g");
      const running = Object.values(v?.nodes ?? {}).filter((n) => n.status === "running").length;
      peak = Math.max(peak, running);
      if (running === 2) sawTwo = true;
      return Object.values(v?.nodes ?? {}).every((n) => n.status === "done") ? true : null;
    }, 60_000);
    expect(sawTwo).toBe(true);
    expect(peak).toBeLessThanOrEqual(2);
  }, 120_000);

  it("SIGKILL just before the done commit: restart re-submits that node and finishes", async () => {
    initProject({ ...graph3(2), defaultModel: "faux/faux-1" });
    const first = await startRunWorker({ GV_TEST_CRASH_AT: "before-done", GV_TEST_CRASH_NODE: "b" });
    let before: any;
    try {
      expect((await postApi(first.port, "/api/graphs/g/run")).status).toBe(200);
      await until("crashed worker to exit", () => first.proc.exitCode !== null || first.proc.signalCode !== null, 60_000);
      before = (await api(first.port, "/api/graphs/g").catch(() => ({ body: {} }))).body?.live;
    } finally { await stopWorker(first.proc); }
    const second = await startRunWorker();
    try {
      const done = await waitApiDone(second.port, "g", (v) => v.status === "done" || v.status === "attention");
      expect(Object.values(done.nodes).map((n: any) => n.status)).toEqual(["done", "done", "done"]);
      // A stayed done from before the kill; B re-ran its check and reached done after the restart.
      if (before?.nodes?.a) expect(done.nodes.a.conversationId).toBe(before.nodes.a.conversationId);
      expect(done.nodes.b.outputFiles).toContain("src/b.ts");
      expect(startCount()).toBeGreaterThanOrEqual(2);
    } finally { await stopWorker(second.proc); }
  }, 180_000);

  it("SIGKILL just after the done commit: restart does not re-run that node", async () => {
    initProject({ name: "g", goal: "after-done", version: 1,  defaultModel: "faux/faux-1",
      nodes: [node("b", "B", "WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], "npm test")], edges: [] });
    const first = await startRunWorker({ GV_TEST_CRASH_AT: "after-done", GV_TEST_CRASH_NODE: "b" });
    try {
      expect((await postApi(first.port, "/api/graphs/g/run")).status).toBe(200);
      await until("crashed worker to exit", () => first.proc.exitCode !== null || first.proc.signalCode !== null, 60_000);
    } finally { await stopWorker(first.proc); }
    const checksAfterCrash = startCount();
    const second = await startRunWorker();
    try {
      const done = await waitApiDone(second.port, "g", (v) => v.status === "done" || v.status === "attention");
      expect(Object.values(done.nodes).map((n: any) => n.status)).toEqual(["done"]);
      expect(done.nodes.b.outputFiles).toContain("src/b.ts");
      expect(startCount()).toBe(checksAfterCrash); // the done node's check was not re-run
    } finally { await stopWorker(second.proc); }
  }, 180_000);

  it("ask_user parks, survives a restart, and an API answer resumes the node", async () => {
    initProject({ name: "g", goal: "ask demo", version: 1, 
      nodes: [node("a", "A", "ASK why?; WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"])], edges: [],
      defaultModel: "faux/faux-1" });
    const first = await startRunWorker();
    let question: any;
    try {
      expect((await postApi(first.port, "/api/graphs/g/run")).status).toBe(200);
      question = await waitApiDone(first.port, "g", (v) => v.inbox.some((i: any) => i.kind === "question" && !i.resolved), 60_000)
        .then((v) => v.inbox.find((i: any) => i.kind === "question"));
      expect(question.text).toBe("why?");
    } finally { await stopWorker(first.proc); }
    const second = await startRunWorker();
    try {
      const reopened = (await api(second.port, "/api/graphs/g")).body.live;
      expect(reopened.inbox.some((i: any) => i.id === question.id && !i.resolved)).toBe(true);
      expect((await postApi(second.port, "/api/graphs/g/nodes/a/answer", { taskId: question.taskId, text: "because" })).status).toBe(200);
      const done = await waitApiDone(second.port, "g", (v) => v.status === "done" || v.status === "attention");
      expect(done.nodes.a.status).toBe("done");
      expect(existsSync(join(dir, "src/a.ts"))).toBe(true);
    } finally { await stopWorker(second.proc); }
  }, 180_000);

  it("blocks further work after a check holds the node, then Retry reuses its session", async () => {
    await setup({ name: "g", goal: "retry held check", version: 1,
      nodes: [one(node("a", "A", "WRITE src/a.ts|ok; SUBMIT; BASH touch rogue.txt; SUBMIT ON RETRY", ["src/a.ts"], "node check-strict.js"))], edges: [] });
    writeFileSync(join(dir, "check-strict.js"), "process.exit(1);\n");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const held = await waitDone("g");
    expect(held.nodes.a.status).toBe("held");
    const oldId = held.nodes.a.conversationId!;
    await until("post-hold command to be blocked", async () =>
      (await engine!.items(oldId)).items.some((i: any) => i.kind === "tool" && i.status === "error" && /rogue.txt/.test(i.summary ?? "")));
    expect(existsSync(join(dir, "rogue.txt"))).toBe(false);
    writeFileSync(join(dir, "check-strict.js"), "console.log('ok');\n");
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.conversationId).toBe(oldId);
  }, 120_000);

  it("Retry and completion resolve the node's stale fail item", async () => {
    await setup({ name: "g", goal: "fail item", version: 1, 
      nodes: [one(node("a", "A", "WRITE src/a.ts|ok; SUBMIT; SUBMIT ON RETRY", ["src/a.ts"], "node check-strict.js"))], edges: [] });
    writeFileSync(join(dir, "check-strict.js"), "process.exit(1);\n");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await waitDone("g");
    expect(failed.inbox.some((i) => i.kind === "raise" && !i.resolved)).toBe(true);
    await until("the failed conversation to become idle", async () => !(await engine!.items(failed.nodes.a.conversationId!)).busy);
    writeFileSync(join(dir, "check-strict.js"), "console.log('ok');\n");
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status, done.nodes.a.failure).toBe("done");
    expect(done.inbox.some((i) => i.kind === "raise" && !i.resolved)).toBe(false);
  }, 120_000);

  it("pause during a long check releases the lock only after the check process exits", async () => {
    await setup({ name: "g", goal: "lock abort", version: 1,  nodes: [
      node("a", "A", "WRITE src/a.ts|a; SUBMIT; SUBMIT", ["src/a.ts"], "node longcheck.js"),
      node("b", "B", "WRITE src/b.ts|b; SUBMIT; SUBMIT", ["src/b.ts"], "node bcheck.js"),
    ], edges: [] });
    writeFileSync(join(dir, "longcheck.js"), `const fs = require('fs');
const log = process.env.GV_CHECK_LOG;
fs.appendFileSync(log, 'ASTART ' + process.pid + '\\n');
const end = () => { fs.appendFileSync(log, 'AEND ' + process.pid + '\\n'); process.exit(0); };
process.on('SIGTERM', () => setTimeout(end, 3000));
setTimeout(end, 30000);
`);
    writeFileSync(join(dir, "bcheck.js"), `const fs = require('fs');
const cp = require('child_process');
let n = 0;
try { n = Number(cp.execSync("ps -eo args | grep -c '[l]ongcheck.js' || true").toString().trim()) || 0; } catch {}
fs.appendFileSync(process.env.GV_CHECK_LOG, 'BSTART ' + process.pid + ' ' + n + '\\n');
`);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("A's check to start", () => readFileSync(process.env.GV_CHECK_LOG!, "utf8").includes("ASTART"), 30_000);
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    // On resume A has no check, so B is the next lock holder.
    const path = join(dir, ".graph/g/graph.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    delete saved.nodes.find((n: any) => n.id === "a").output.check;
    writeFileSync(path, JSON.stringify(saved, null, 2));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("B's check to start", () => readFileSync(process.env.GV_CHECK_LOG!, "utf8").includes("BSTART"), 30_000);
    const line = /^BSTART (\d+) (\d+)$/m.exec(readFileSync(process.env.GV_CHECK_LOG!, "utf8"))!;
    expect(line[2]).toBe("0"); // the aborted check process had exited before B took the lock
  }, 120_000);

  it("runs shell compounds exactly: false && true fails", async () => {
    await setup({ name: "g", goal: "compound failure", version: 1, 
      nodes: [one(node("a", "A", "WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"], "false && true"))], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("held");
    expect(done.nodes.a.failure).toMatch(/Check command failed/);
  }, 120_000);

  it("runs cd sub && test -f x in the project subfolder", async () => {
    await setup({ name: "g", goal: "compound cwd", version: 1, 
      nodes: [node("a", "A", "WRITE sub/x|ok; SUBMIT", ["sub/x"], "cd sub && test -f x")], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
  }, 120_000);

  it("pause kills a check's background child process group", async () => {
    await setup({ name: "g", goal: "child group", version: 1,  nodes: [
      node("a", "A", "WRITE src/a.ts|a; SUBMIT; SUBMIT", ["src/a.ts"], "node childcheck.js"),
      node("b", "B", "WRITE src/b.ts|b; SUBMIT; SUBMIT", ["src/b.ts"], "node bcheck.js"),
    ], edges: [] });
    writeFileSync(join(dir, "childcheck.js"), `const fs = require('fs');
const cp = require('child_process');
const bg = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync('bg.pid', String(bg.pid));
setTimeout(() => { bg.kill(); process.exit(0); }, 30000);
`);
    writeFileSync(join(dir, "bcheck.js"), `const fs = require('fs');
let n = 0;
try { process.kill(Number(fs.readFileSync('bg.pid', 'utf8')), 0); n = 1; } catch {}
fs.appendFileSync(process.env.GV_CHECK_LOG, 'BGSTART ' + n + '\\n');
`);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("the background child", () => existsSync(join(dir, "bg.pid")), 30_000);
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    const path = join(dir, ".graph/g/graph.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    delete saved.nodes.find((n: any) => n.id === "a").output.check;
    writeFileSync(path, JSON.stringify(saved, null, 2));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("B's check", () => readFileSync(process.env.GV_CHECK_LOG!, "utf8").includes("BGSTART"), 30_000);
    expect(/^BGSTART 0$/m.test(readFileSync(process.env.GV_CHECK_LOG!, "utf8"))).toBe(true);
  }, 120_000);

  it("pause SIGKILLs a check that ignores SIGTERM and releases the lock after its group exits", async () => {
    await setup({ name: "g", goal: "ignore term", version: 1,  nodes: [
      node("a", "A", "WRITE src/a.ts|a; SUBMIT; SUBMIT", ["src/a.ts"], "node ignorecheck.js"),
      node("b", "B", "WRITE src/b.ts|b; SUBMIT; SUBMIT", ["src/b.ts"], "node bcheck.js"),
    ], edges: [] });
    writeFileSync(join(dir, "ignorecheck.js"), `const fs = require('fs');
const cp = require('child_process');
process.on('SIGTERM', () => {});
const group = cp.execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)]).toString().trim();
fs.writeFileSync('ignore.pid', group);
setTimeout(() => process.exit(0), 30000);
`);
    writeFileSync(join(dir, "bcheck.js"), `const fs = require('fs');
let n = 0;
try { process.kill(Number(fs.readFileSync('ignore.pid', 'utf8')), 0); n = 1; } catch {}
fs.appendFileSync(process.env.GV_CHECK_LOG, 'IGNORESTART ' + n + '\\n');
`);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("the TERM-ignoring check", () => existsSync(join(dir, "ignore.pid")), 30_000);
    const group = Number(readFileSync(join(dir, "ignore.pid"), "utf8"));
    const paused = post("/api/graphs/g/run/pause");
    await until("the TERM-ignoring check's process group to exit", () => {
      try { process.kill(-group, 0); return false; }
      catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
    }, 30_000);
    expect((await paused).status).toBe(200);
    const path = join(dir, ".graph/g/graph.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    delete saved.nodes.find((n: any) => n.id === "a").output.check;
    writeFileSync(path, JSON.stringify(saved, null, 2));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("B's check", () => readFileSync(process.env.GV_CHECK_LOG!, "utf8").includes("IGNORESTART"), 30_000);
    expect(/^IGNORESTART 0$/m.test(readFileSync(process.env.GV_CHECK_LOG!, "utf8"))).toBe(true);
  }, 120_000);

  it("releases the lock and fails when a check group cannot be confirmed stopped", async () => {
    await setup({ name: "g", goal: "unkillable check", version: 1,  nodes: [
      one(node("a", "A", "WRITE src/a.ts|a; SUBMIT", ["src/a.ts"], "node survives.js")),
      node("b", "B", "BASH sleep 1; WRITE src/b.ts|b; SUBMIT", ["src/b.ts"], "node bcheck.js"),
    ], edges: [] });
    writeFileSync(join(dir, "survives.js"), `const fs = require('fs');
const cp = require('child_process');
const group = cp.execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)]).toString().trim();
fs.writeFileSync('survives.pid', group);
console.error('check stderr before stop');
setTimeout(() => process.exit(0), 500);
`);
    writeFileSync(join(dir, "bcheck.js"), `require('fs').appendFileSync(process.env.GV_CHECK_LOG, 'SURVIVOR_NEXT\\n');\n`);
    let group = 0;
    const realKill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (group && pid === -group && signal === 0) return true; // the group never becomes ESRCH in this simulation
      return realKill(pid, signal);
    });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("the simulated surviving group", () => existsSync(join(dir, "survives.pid")), 10_000);
    group = Number(readFileSync(join(dir, "survives.pid"), "utf8"));
    await until("the next waiter to run", () => readFileSync(process.env.GV_CHECK_LOG!, "utf8").includes("SURVIVOR_NEXT"), 12_000);
    const done = await until("B to finish", async () => (await view("g"))?.nodes.b?.status === "done" ? view("g") : null, 10_000);
    const message = `check process could not be stopped (pid ${group}); kill it manually\ncheck stderr before stop\n`;
    expect(done!.nodes.a.status).toBe("held");
    expect(done!.nodes.a.failure).toBe(message);
    expect(done!.inbox.some((i) => i.kind === "raise" && i.node === "a" && !i.resolved && i.text === message)).toBe(true);
  }, 30_000);

  it("records the real failure when a tool task is aborted concurrently", async () => {
    await setup({ name: "g", goal: "concurrent abort", version: 1, 
      nodes: [one(node("a", "A", "WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"], "false"))], edges: [] });
    process.env.GV_TEST_ABORT_NODE = "a";
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("held");
    expect(done.nodes.a.failure).toMatch(/^Check command failed \(false,/);
    expect(done.inbox.some((i) => i.kind === "raise" && i.node === "a" && !i.resolved && /^Check command failed \(false,/.test(i.text))).toBe(true);
  }, 120_000);

  it("keeps the last 64 KiB of check output and shows its tail", async () => {
    await setup({ name: "g", goal: "output tail", version: 1, 
      nodes: [one(node("a", "A", "WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"], "node huge.js"))], edges: [] });
    writeFileSync(join(dir, "huge.js"), `process.stdout.write('A'.repeat(70000) + 'TAILMARK'); process.exit(1);\n`);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("held");
    const fail = done.nodes.a.failure!;
    expect(fail).toContain("TAILMARK");
    expect(fail.length).toBeGreaterThan(65_000);
    expect(fail.length).toBeLessThan(65_650);
  }, 120_000);

  it("keeps UTF-8 intact when multibyte output crosses the 64 KiB tail boundary", async () => {
    await setup({ name: "g", goal: "utf8 tail", version: 1, 
      nodes: [one(node("a", "A", "WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"], "node huge-utf8.js"))], edges: [] });
    // 65,538 bytes puts the 64 KiB window's first byte inside a three-byte € sequence.
    writeFileSync(join(dir, "huge-utf8.js"), `process.stdout.write('€'.repeat(21846) + 'UTF8TAIL'); process.exit(1);\n`);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("held");
    const fail = done.nodes.a.failure!;
    const output = fail.slice(fail.indexOf(":\n") + 2);
    expect(output.startsWith("€")).toBe(true);
    expect(output).not.toContain("\uFFFD");
    expect(output.endsWith("UTF8TAIL")).toBe(true);
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(64 * 1024);
  }, 120_000);

  it("check fail → Retry passes, keeping the node's edits and telling it to repair", async () => {
    await setup({ name: "g", goal: "check demo", version: 1, 
      nodes: [one(node("a", "A", "WRITE src/a.ts|ok; SUBMIT; SUBMIT ON RETRY", ["src/a.ts"], "node check-strict.js"))], edges: [] });
    writeFileSync(join(dir, "check-strict.js"), "console.error('intentional check failure'); process.exit(1);\n");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await waitDone("g");
    expect(failed.nodes.a.status).toBe("held");
    expect(failed.nodes.a.failure).toMatch(/Check command failed.*exit 1.*intentional check failure/s);

    // Fix the check in the same folder; no git branch to bring up to date.
    await until("the failed conversation to become idle", async () => !(await engine!.items(failed.nodes.a.conversationId!)).busy);
    writeFileSync(join(dir, "check-strict.js"), "console.log('check ok');\n");
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status, done.nodes.a.failure).toBe("done");
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe("ok");
    const items = (await engine!.items(done.nodes.a.conversationId!)).items as any[];
    const continuation = items.find((i) => i.kind === "user" && /The output check failed/.test(i.text ?? ""));
    expect(continuation?.text).toMatch(/repair/is);
  }, 120_000);

  it("fails a node whose literal output is missing", async () => {
    await setup({ name: "g", goal: "validation demo", version: 1, 
      nodes: [one(node("a", "A", "SUBMIT", ["src/missing.ts"]))], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await waitDone("g");
    expect(failed.nodes.a.failure).toMatch(/does not exist/);
  }, 120_000);

  it("fails a node whose output glob matches no safe file", async () => {
    await setup({ name: "g", goal: "glob demo", version: 1, 
      nodes: [one(node("a", "A", "SUBMIT", ["src/*.ts"])) ], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await waitDone("g");
    expect(failed.nodes.a.failure).toMatch(/did not match any file/);
  }, 120_000);

  it("fails a node when its check command is blocked by the gate", async () => {
    await setup({ name: "g", goal: "blocked check", version: 1, 
      nodes: [one(node("a", "A", "WRITE src/a.ts|ok; SUBMIT", ["src/a.ts"], "git commit -m evil"))], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("held");
    expect(done.nodes.a.failure).toMatch(/Check command blocked.*git history/s);
  }, 120_000);

  it("blocks git history commands hidden behind -C, GIT_DIR=, bash -c, clean, worktree and update-ref", async () => {
    await setup({ name: "g", goal: "gate demo", version: 1, 
      nodes: [node("a", "A", [
        "BASH git commit -m evil", "BASH git reset --hard", "BASH git clean -fd",
        "BASH git worktree add /tmp/evil", "BASH git update-ref refs/heads/x HEAD",
        "BASH git -C . commit -m evil", "BASH GIT_DIR=.git git commit -m evil",
        'BASH bash -c "git commit -m evil"', "WRITE src/a.ts|ok", "SUBMIT",
      ].join("; "), ["src/a.ts"])], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    const items = (await engine!.items(done.nodes.a.conversationId!)).items as any[];
    const blocked = items.filter((i) => i.kind === "tool" && i.name === "bash" && i.status === "error");
    expect(blocked).toHaveLength(8);
    expect(blocked.every((i) => /blocked: the user owns git history/.test(i.result ?? ""))).toBe(true);
  }, 120_000);

  it("checks raw and unwrapped commands for holds and locks, and holds a wrapped rm -rf", async () => {
    expect(classify('bash -c ":"; npm test').lock).toBe(true);
    expect(classify('bash -c ":"; rm -rf x').hold).toBe(true);
    expect(classify('bash -c "git clean -fd"').block).toMatch(/git history/);
    expect(classify('bash -c "npm test"').lock).toBe(true); // unwrapped LOCK
    expect(classify("rm x ../y").block).toMatch(/outside the project/); // raw OUTSIDE_WRITE
    expect(classify('bash -c "cp a /tmp/b"').block).toMatch(/outside the project/); // unwrapped OUTSIDE_WRITE
    expect(classify('cp a "/tmp/b"').block).toMatch(/outside the project/); // quoted absolute path
    expect(classify("cp a '/tmp/b'").block).toMatch(/outside the project/);
    expect(classify('mkdir "/tmp/b"').block).toMatch(/outside the project/);
    expect(classify('mv x "../y"').block).toMatch(/outside the project/); // quoted ../
    expect(classify("mv x '../y'").block).toMatch(/outside the project/);
    expect(classify('bash -c \'cp a "/tmp/b"\'').block).toMatch(/outside the project/); // unwrapped quoted
    expect(classify('cp --target-directory=/tmp/b a').block).toMatch(/outside the project/); // =-glued flag value
    expect(classify('cp --target-directory="/tmp/b" a').block).toMatch(/outside the project/); // =-glued quoted flag value
    expect(classify("mv x '..'/'y'").block).toMatch(/outside the project/); // closing quote between .. and /
    expect(classify('mv x ".."/y').block).toMatch(/outside the project/);
    expect(classify('cp a "local/b"').block).toBeUndefined(); // quoted relative path stays allowed
    expect(classify('touch "notes.txt"').block).toBeUndefined();
    expect(classify('cp a "my dir"/out.txt').block).toBeUndefined(); // closing quote before / is not a separator
    expect(classify('mkdir "src"/components').block).toBeUndefined();
    expect(classify('rm -rf "$BUILD_DIR"/dist').block).toBeUndefined();
    expect(classify('touch key=/tmp/x').block).toBeUndefined(); // = in a relative operand filename, not a flag value
    expect(classify('cp -t/tmp/x a').block).toMatch(/outside the project/); // attached -t directory argument
    expect(classify('mv -t/tmp/x a').block).toMatch(/outside the project/);
    expect(classify('ln -t/tmp/x a').block).toMatch(/outside the project/);
    expect(classify('cp -rt/tmp/x a').block).toMatch(/outside the project/); // bundled short flags ending in -t
    expect(classify('cp a /"tmp"/b').block).toMatch(/outside the project/); // quoted first path component
    expect(classify('cp a //tmp/b').block).toMatch(/outside the project/); // redundant leading slash
    expect(classify('cp a /./tmp/b').block).toMatch(/outside the project/); // redundant ./ after the slash
    expect(classify('mkdir //tmp/x').block).toMatch(/outside the project/);
    expect(classify('mv x ..').block).toMatch(/outside the project/); // parent directory, no trailing slash
    expect(classify('mv x ".."').block).toMatch(/outside the project/);
    // Interior .. escapes are normalised before deciding inside/outside.
    expect(classify('rm ./../x').block).toMatch(/outside the project/);
    expect(classify('cp a sub/../../b').block).toMatch(/outside the project/);
    expect(classify('mkdir a/b/../../../c').block).toMatch(/outside the project/);
    expect(classify('cp a sub/../b').block).toBeUndefined(); // stays inside after normalisation
    // mv consumes its source, so an outside source is flagged too (cp only reads its source).
    expect(classify('mv /tmp/a ./b').block).toMatch(/outside the project/);
    expect(classify('mv /tmp/a b').block).toMatch(/outside the project/);
    expect(classify('mv -t ./dir /tmp/a').block).toMatch(/outside the project/);
    expect(classify('mv a b').block).toBeUndefined();
    expect(classify('cp /tmp/a b').block).toBeUndefined();
    // cwd changes are tracked across separators, compounds and substitutions: after a cd that
    // may leave the project, relative writes count as outside. env -C is still not resolved.
    expect(classify('cd /tmp && rm x').block).toMatch(/outside the project/);
    expect(classify('cd /tmp && rm /tmp/x').block).toMatch(/outside the project/);
    expect(classify('cd sub && rm x').block).toBeUndefined(); // relative cd stays in the project
    expect(classify('cd /tmp; rm x').block).toMatch(/outside the project/); // ; instead of &&
    expect(classify('cd /tmp\nrm x').block).toMatch(/outside the project/); // newline separator
    expect(classify('cd /tmp \\\n&& rm x').block).toMatch(/outside the project/); // line continuation
    expect(classify('(cd /tmp; rm x)').block).toMatch(/outside the project/); // subshell
    expect(classify('cd /tmp; (rm x)').block).toMatch(/outside the project/); // compound after cd
    expect(classify('if true; then cd /tmp; fi; rm x').block).toMatch(/outside the project/);
    expect(classify('echo $(cd /tmp; rm x)').block).toMatch(/outside the project/); // substitution
    expect(classify('x=`cd /tmp && rm x`').block).toMatch(/outside the project/); // backticks
    expect(classify('cd ..; rm x').block).toMatch(/outside the project/); // parent directory
    expect(classify('cd ~; rm x').block).toMatch(/outside the project/); // home
    expect(classify('cd; rm x').block).toMatch(/outside the project/); // bare cd goes home
    expect(classify('pushd /tmp; rm x').block).toMatch(/outside the project/);
    // Writers come from the same table as the analyser, not a short regex list.
    expect(classify('cd /tmp; shred x').block).toMatch(/outside the project/);
    expect(classify('cd /tmp; chmod 600 x').block).toMatch(/outside the project/);
    expect(classify('cd /tmp; truncate -s 0 x').block).toMatch(/outside the project/);
    expect(classify('cd /tmp; dd of=x').block).toMatch(/outside the project/);
    expect(classify('cd /tmp; sed -i s/a/b/ x').block).toMatch(/outside the project/);
    expect(classify('cd /tmp; tar cf x .').block).toMatch(/outside the project/);
    expect(classify('cd /tmp; echo hi > x').block).toMatch(/outside the project/); // redirect
    expect(classify('cd sub; rm x').block).toBeUndefined(); // still inside
    expect(classify('env -C /tmp rm x').block).toBeUndefined();
    expect(classify('cp -tfoo/bar a').block).toBeUndefined(); // -t with a relative attached directory
    expect(classify('mkdir my-project/src').block).toBeUndefined(); // path component ending in t is not a -t flag
    expect(classify('touch my-first/file').block).toBeUndefined(); // path component ending in t is not a -t flag
    expect(classify('touch ..hidden').block).toBeUndefined(); // filename starting with two dots, not the parent directory
    // Writes that are not rm/cp/mv/... followed by a literal path.
    expect(classify("echo hi > /tmp/out").block).toMatch(/outside the project/); // redirection target
    expect(classify("echo hi >> ../out").block).toMatch(/outside the project/);
    expect(classify("echo hi 2> /tmp/err").block).toMatch(/outside the project/); // fd redirection
    expect(classify("echo hi &> /tmp/out").block).toMatch(/outside the project/);
    expect(classify("echo hi > out.txt").block).toBeUndefined(); // relative redirection stays allowed
    expect(classify("echo hi > /dev/null 2>&1").block).toBeUndefined(); // /dev/null and fd dup are not writes
    expect(classify("dd if=/dev/zero of=/tmp/x").block).toMatch(/outside the project/);
    expect(classify("sed -i s/a/b/ /etc/passwd").block).toMatch(/outside the project/);
    expect(classify("sed s/a/b/ /etc/passwd").block).toBeUndefined(); // no -i: reads only
    expect(classify("chmod 777 /etc/hosts").block).toMatch(/outside the project/);
    expect(classify("truncate -s 0 /etc/hosts").block).toMatch(/outside the project/);
    expect(classify("install x /usr/local/bin/y").block).toMatch(/outside the project/);
    expect(classify("tar -xf a.tgz -C /").block).toMatch(/outside the project/);
    expect(classify("tar -xf a.tgz").block).toBeUndefined();
    expect(classify("cp a $HOME/b").block).toMatch(/outside the project/); // variable prefix
    expect(classify("mv a ~/b").block).toMatch(/outside the project/); // tilde prefix
    expect(classify('cp a "$HOME/b"').block).toMatch(/outside the project/); // double quotes expand
    expect(classify('mv a "~/b"').block).toMatch(/outside the project/); // double quotes expand
    // Single quotes are literal: no $HOME or ~ expansion.
    expect(classify("rm '$HOME/x'").block).toBeUndefined();
    expect(classify("mv a '~/b'").block).toBeUndefined();
    expect(classify("cp a 'some dir/$HOME'").block).toBeUndefined();
    expect(classify("cp /etc/hosts ./h").block).toBeUndefined(); // absolute source, project destination
    expect(classify("cat /etc/hosts").block).toBeUndefined(); // reads are not writes
    expect(classify("echo ok\nrm /tmp/x").block).toMatch(/outside the project/); // newline separates commands
    // Wrapper commands are descended into.
    expect(classify("sudo rm -rf /tmp/x").block).toMatch(/outside the project/);
    expect(classify("env rm /tmp/x").block).toMatch(/outside the project/);
    expect(classify("time rm /tmp/x").block).toMatch(/outside the project/);
    expect(classify("xargs rm /tmp/x").block).toMatch(/outside the project/);
    expect(classify("nohup rm /tmp/x").block).toMatch(/outside the project/);
    expect(classify("command rm /tmp/x").block).toMatch(/outside the project/);
    expect(classify("builtin rm /tmp/x").block).toMatch(/outside the project/);
    expect(classify("exec rm /tmp/x").block).toMatch(/outside the project/);
    expect(classify("sudo -u root rm /tmp/x").block).toMatch(/outside the project/); // option value is not the command
    expect(classify("nice -n 10 rm /tmp/x").block).toMatch(/outside the project/);
    expect(classify("env FOO=bar rm /tmp/x").block).toMatch(/outside the project/); // env assignment
    // Leading assignments and more launcher wrappers still reach the real command.
    expect(classify("FOO=bar rm -r /tmp/x").block).toMatch(/outside the project/); // bare assignment prefix
    expect(classify("FOO=bar timeout 5 rm -r /tmp/x").block).toMatch(/outside the project/);
    expect(classify("timeout 5 rm /tmp/x").block).toMatch(/outside the project/);
    expect(classify("timeout -s KILL 5 rm /tmp/x").block).toMatch(/outside the project/); // option value is not the duration
    expect(classify("setsid rm /tmp/x").block).toMatch(/outside the project/);
    expect(classify("stdbuf -o0 rm /tmp/x").block).toMatch(/outside the project/);
    expect(classify("stdbuf -o 0 rm /tmp/x").block).toMatch(/outside the project/); // separate option value
    expect(classify("busybox rm /tmp/x").block).toMatch(/outside the project/); // applet is the command
    expect(classify("env FOO=bar timeout 5 nice -n 10 rm /tmp/x").block).toMatch(/outside the project/); // nested
    expect(classify("FOO=bar rm x").block).toBeUndefined(); // relative target stays allowed
    expect(classify("timeout 5 rm x").block).toBeUndefined();
    expect(classify("sudo rm x").block).toBeUndefined(); // relative target stays allowed
    // Compound commands and command substitution are still commands.
    expect(classify("{ rm /tmp/x; }").block).toMatch(/outside the project/);
    expect(classify("if true; then rm /tmp/x; fi").block).toMatch(/outside the project/);
    expect(classify("while true; do rm /tmp/x; done").block).toMatch(/outside the project/);
    expect(classify("echo $(rm /tmp/x)").block).toMatch(/outside the project/);
    expect(classify('echo "$(rm /tmp/x)"').block).toMatch(/outside the project/); // quoted substitution
    expect(classify("echo `rm /tmp/x`").block).toMatch(/outside the project/); // backticks
    expect(classify('echo "$(pwd)"').block).toBeUndefined();
    expect(classify("rm then /tmp/x").block).toMatch(/outside the project/); // reserved word as argument
    // Comments are stripped and never swallow the next line.
    expect(classify("echo hi #> /tmp/x").block).toBeUndefined(); // # after whitespace starts a comment
    expect(classify("echo hi # don't\nrm /tmp/x").block).toMatch(/outside the project/); // apostrophe in comment
    expect(classify("rm /tmp/x # comment").block).toMatch(/outside the project/);
    expect(classify("echo '#not a comment' > /tmp/x").block).toMatch(/outside the project/); // # inside quotes
    // Heredoc bodies are data; only the redirection target counts.
    expect(classify("cat > notes.md <<EOF\nrm /tmp/x\nEOF").block).toBeUndefined();
    expect(classify("cat > /tmp/notes.md <<EOF\nrm /tmp/x\nEOF").block).toMatch(/outside the project/);
    expect(classify("cat <<'EOF'\n$(rm /tmp/x)\nEOF").block).toBeUndefined(); // quoted delimiter: no expansion
    expect(classify("cat <<EOF\n$(rm /tmp/x)\nEOF").block).toMatch(/outside the project/); // unquoted: expands
    expect(classify("cat <<-EOF\n\trm /tmp/x\n\tEOF").block).toBeUndefined(); // <<- strips tabs
    expect(classify("cat <<EOF\nrm /tmp/x\nEOF\nrm /tmp/y").block).toMatch(/outside the project/); // command after body
    // A heredoc or here-string fed to an interpreter is a script, not data.
    expect(classify("bash <<EOF\nrm /tmp/x\nEOF").block).toMatch(/outside the project/);
    expect(classify("sh -s <<'EOF'\nrm /tmp/x\nEOF").block).toMatch(/outside the project/); // quoted delimiter still runs
    expect(classify("sudo bash <<EOF\nrm /tmp/x\nEOF").block).toMatch(/outside the project/); // wrapper
    expect(classify("bash <<EOF\nrm notes.txt\nEOF").block).toBeUndefined(); // relative stays allowed
    expect(classify("bash <<EOF\ncd /tmp && rm x\nEOF").block).toMatch(/outside the project/); // cd guard in the body
    expect(classify("bash <<< 'rm /tmp/x'").block).toMatch(/outside the project/);
    expect(classify("bash <<< 'rm notes.txt'").block).toBeUndefined();
    expect(classify("cat <<< 'rm /tmp/x'").block).toBeUndefined(); // here-string data to a non-interpreter
    // Backslash-newline is a line continuation, not a separator.
    expect(classify("rm \\\n/tmp/x").block).toMatch(/outside the project/);
    expect(classify("cp a \\\n/tmp/b").block).toMatch(/outside the project/);
    expect(classify("ech\\\no hi > /tmp/x").block).toMatch(/outside the project/); // joined command name
    // tar's classic dashless option word.
    expect(classify("tar czf /tmp/a.tgz .").block).toMatch(/outside the project/);
    expect(classify("tar xf a.tgz -C /tmp").block).toMatch(/outside the project/);
    expect(classify("tar czf a.tgz .").block).toBeUndefined();
    expect(classify("tar xf a.tgz").block).toBeUndefined();
    // rsync -t is --times, not --target-directory.
    expect(classify("rsync -at src/ /tmp/dest/").block).toMatch(/outside the project/);
    expect(classify("rsync -t src/ dest/").block).toBeUndefined();
    expect(classify("rsync --target-directory=/tmp/x a").block).toMatch(/outside the project/);
    await setup({ name: "g", goal: "wrapped hold", version: 1, 
      nodes: [node("a", "A", "WRITE src/a.ts|ok; BASH bash -c 'rm -rf x'; SUBMIT", ["src/a.ts"])], edges: [] });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("the node's output", () => existsSync(join(dir, "src/a.ts")), 30_000);
    mkdirSync(join(dir, "x"));
    const held = await until("held command", async () => (await view("g"))?.inbox.find((i) => i.kind === "held" && !i.resolved) ?? null);
    expect(held.text).toBe("bash -c 'rm -rf x'");
    expect((await post(`/api/graphs/g/nodes/a/held`, { taskId: held.taskId, allow: false })).status).toBe(200);
    await until("x survives the denial", () => existsSync(join(dir, "x")) ? true : null, 5_000);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
  }, 120_000);
});
