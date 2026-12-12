// Lifecycle hooks (v1): project `.graph/hooks.json` fired by the run engine, exercised end-to-end with the faux model.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { resetHooksCacheForTests } from "./hooks.ts";
import { startWorker, stopWorker } from "../testing/worker.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false>, ms = 60_000): Promise<T> {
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
  dataDir = mkdtempSync(join(tmpdir(), "graphview-hooks-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  resetHooksCacheForTests();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
});

const agent = (directive: string): GraphNode => ({
  id: "a", title: "A", prompt: `DIRECTIVE: ${directive}`,
  input: { files: [] }, output: { files: ["src/a.ts"], summary: true },
});

/** Write a one-node graph, the given hooks.json body (object or raw string), and start an engine with the faux model. */
async function setup(directive: string, hooks: unknown, check?: string): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), "graphview-hooks-"));
  mkdirSync(join(dir, ".graph", "g"), { recursive: true });
  const a = agent(directive);
  if (check !== undefined) a.output.check = check;
  const graph: Graph = { name: "g", goal: "hooks demo", version: 1, nodes: [a], edges: [] };
  const { models, model } = nodeModels();
  writeFileSync(join(dir, ".graph", "g", "graph.json"), JSON.stringify({ ...graph, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
  writeFileSync(join(dir, ".graph", "hooks.json"), typeof hooks === "string" ? hooks : JSON.stringify(hooks));
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
}

/** A hook script in the project: record the stdin payload to `hook-<event>.json` in the project dir. */
function writeRecorder(): void {
  writeFileSync(join(dir, ".graph", "record.js"), `
    const fs = require("fs");
    let d = "";
    process.stdin.on("data", (c) => { d += c; });
    process.stdin.on("end", () => {
      const p = JSON.parse(d);
      fs.writeFileSync("hook-" + p.event + ".json", JSON.stringify(p));
      console.log("hook out " + p.event); // noisy on purpose: exercises the action-log recording seam
    });
  `);
}

const view = async (): Promise<LiveRunState | null> =>
  (await (await app!.request(`/api/graphs/g`)).json() as any).live as LiveRunState | null;
const waitDone = () => until("run to finish", async () => {
  const v = await view();
  return v && (v.status === "done" || v.status === "attention") ? v : null;
});
const startRun = async () => (await app!.request(`/api/graphs/g/run`, { method: "POST" })).status;

describe("lifecycle hooks", () => {
  it("fires run_started and run_finished with graph lifecycle payloads", async () => {
    await setup("WRITE src/a.ts|ok; SUBMIT", {
      events: {
        run_started: [{ command: "node .graph/record.js" }],
        run_finished: [{ command: "node .graph/record.js" }],
      },
    });
    writeRecorder();
    expect(await startRun()).toBe(200);
    await waitDone();
    await until("run_started hook", async () => existsSync(join(dir, "hook-run_started.json")) ? true : null);
    const started = JSON.parse(readFileSync(join(dir, "hook-run_started.json"), "utf8"));
    expect(started).toMatchObject({ event: "run_started", graph: "g", status: "running" });
    expect((await engine!.run.finishGraph("g", true)).ok).toBe(true);
    await until("run_finished hook", async () => existsSync(join(dir, "hook-run_finished.json")) ? true : null);
    const finished = JSON.parse(readFileSync(join(dir, "hook-run_finished.json"), "utf8"));
    expect(finished).toMatchObject({ event: "run_finished", graph: "g", status: "finished" });
    expect(finished.finishedAt).toEqual(expect.any(String));
  });

  it("fires run_paused and run_resumed when a paused run is started again", async () => {
    await setup("HANG; WRITE src/a.ts|ok; SUBMIT", {
      events: {
        run_paused: [{ command: "touch hook-run_paused.txt" }],
        run_resumed: [{ command: "touch hook-run_resumed.txt" }],
      },
    });
    writeRecorder();
    expect(await startRun()).toBe(200);
    await until("run running", async () => (await view())?.status === "running" ? true : null);
    expect((await engine!.run.pauseRun("g")).ok).toBe(true);
    await until("run_paused hook", async () => existsSync(join(dir, "hook-run_paused.txt")) ? true : null);
    await until("run paused", async () => (await view())?.status === "paused" ? true : null);
    expect(await startRun()).toBe(200);
    await until("run_resumed hook", async () => existsSync(join(dir, "hook-run_resumed.txt")) ? true : null);
    await engine!.run.pauseRun("g");
  }, 120_000);

  it("fires run_started, not run_resumed, after reopening a finished run", async () => {
    await setup("WRITE src/a.ts|ok; SUBMIT", {
      events: {
        run_started: [{ command: "node .graph/record-run-event.js" }],
        run_resumed: [{ command: "node .graph/record-run-event.js" }],
      },
    });
    writeFileSync(join(dir, ".graph", "record-run-event.js"), `
      const fs = require("fs");
      let d = "";
      process.stdin.on("data", (c) => { d += c; });
      process.stdin.on("end", () => {
        const p = JSON.parse(d);
        fs.appendFileSync("hook-run-events.jsonl", JSON.stringify({ event: p.event, runId: p.runId }) + "\\n");
      });
    `);
    const events = (): Array<{ event: string; runId: string }> => existsSync(join(dir, "hook-run-events.jsonl"))
      ? readFileSync(join(dir, "hook-run-events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    expect(await startRun()).toBe(200);
    await waitDone();
    expect((await engine!.run.finishGraph("g", true)).ok).toBe(true);
    expect((await engine!.run.reopenGraph("g")).ok).toBe(true);
    expect(await startRun()).toBe(200);
    await until("second run lifecycle hook", async () => events().length >= 2 ? true : null);
    expect(events().map((e) => e.event)).toEqual(["run_started", "run_started"]);
    expect(events()[0]!.runId).not.toBe(events()[1]!.runId);
    await waitDone();
  }, 120_000);

  it("fires node_needs_input for multiple questions in one node seq", async () => {
    await setup("ASK first?; ASK second?; WRITE src/a.ts|ok; SUBMIT", {
      events: { node_needs_input: [{ command: "node .graph/record-needs-input.js" }] },
    });
    writeFileSync(join(dir, ".graph", "record-needs-input.js"), `
      const fs = require("fs");
      let d = "";
      process.stdin.on("data", (c) => { d += c; });
      process.stdin.on("end", () => fs.appendFileSync("hook-needs-input.jsonl", d.trim() + "\\n"));
    `);
    const events = (): any[] => existsSync(join(dir, "hook-needs-input.jsonl"))
      ? readFileSync(join(dir, "hook-needs-input.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    expect(await startRun()).toBe(200);
    for (const [index, question] of ["first?", "second?"].entries()) {
      const item = await until(`question ${question}`, async () =>
        (await view())?.inbox.find((i) => i.kind === "question" && !i.resolved && i.text.includes(question)));
      await until(`needs-input hook ${question}`, async () => events().length > index ? true : null);
      expect(await engine!.run.answerQuestion("g", "a", item.taskId!, "ready")).toBe(true);
    }
    expect(events().map((event) => event.event)).toEqual(["node_needs_input", "node_needs_input"]);
    await waitDone();
  }, 120_000);

  it("node_start and node_done shell hooks receive the node payload", async () => {
    await setup("WRITE src/a.ts|ok; SUBMIT", {
      events: {
        node_start: [{ command: "node .graph/record.js" }],
        node_done: [{ command: "node .graph/record.js" }],
      },
    });
    writeRecorder();
    expect(await startRun()).toBe(200);
    const done = await waitDone();
    expect(done.nodes.a.status).toBe("done");
    const start = JSON.parse(readFileSync(join(dir, "hook-node_start.json"), "utf8"));
    expect(start).toMatchObject({ event: "node_start", graph: "g", node: "a", kind: "agent", status: "running", attempt: 1 });
    const donePayload = JSON.parse(readFileSync(join(dir, "hook-node_done.json"), "utf8"));
    expect(donePayload).toMatchObject({ event: "node_done", graph: "g", node: "a", kind: "agent", status: "done" });
    expect(donePayload.files).toContain("src/a.ts");
    // The noisy handlers' stdout landed in the run's action log as `hook` entries.
    const actions = (await view())?.actions ?? [];
    expect(actions.some((a) => a.tool === "hook" && /hook out node_done/.test(a.details))).toBe(true);
  }, 120_000);

  it("terminal hook dedupe persists across a restart (no re-fire for the same seq)", async () => {
    await setup("WRITE src/a.ts|ok; SUBMIT", {
      events: { node_done: [{ command: "node .graph/record.js" }] },
    });
    writeRecorder();
    expect(await startRun()).toBe(200);
    const done = await waitDone();
    expect(done.nodes.a.status).toBe("done");
    expect(existsSync(join(dir, "hook-node_done.json"))).toBe(true);
    await engine!.close();
    engine = undefined;
    // The dedupe marker is durable in the run store, not just in-memory.
    expect(readFileSync(join(dataDir, "graphview.sqlite"), "utf8")).toContain("terminalHook");
    rmSync(join(dir, "hook-node_done.json"));
    // New engine instance on the same project/data dirs: starting the (already done) run must not re-fire.
    const { models, model } = nodeModels();
    engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: model });
    resetHooksCacheForTests();
    expect(await startRun()).toBe(200);
    await waitDone();
    await sleep(500);
    expect(existsSync(join(dir, "hook-node_done.json"))).toBe(false);
  }, 120_000);

  it("node_start hook dedupe persists across a crash-heal restart (same seq does not re-fire)", async () => {
    dir = mkdtempSync(join(tmpdir(), "graphview-hooks-"));
    mkdirSync(join(dir, ".graph", "g"), { recursive: true });
    const { model } = nodeModels();
    const graph: Graph = { name: "g", goal: "hooks demo", version: 1, nodes: [agent("WRITE src/a.ts|ok; SUBMIT")], edges: [] };
    writeFileSync(join(dir, ".graph", "g", "graph.json"), JSON.stringify({ ...graph, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
    writeFileSync(join(dir, ".graph", "hooks.json"), JSON.stringify({
      events: { node_start: [{ command: "node .graph/record-slow.js", timeoutMs: 60_000 }] },
    }));
    // Record every fire as a line; while the marker exists, hang — so the kill lands after the
    // hook fired but before conv.submit / the submitted commit (the crash-heal window).
    writeFileSync(join(dir, ".graph", "record-slow.js"), `
      const fs = require("fs");
      let d = "";
      process.stdin.on("data", (c) => { d += c; });
      process.stdin.on("end", () => {
        fs.appendFileSync("hook-fires.jsonl", d.trim() + "\\n");
        if (fs.existsSync("slow-start")) setTimeout(() => {}, 30_000);
      });
    `);
    writeFileSync(join(dir, "slow-start"), "");
    const fires = (): any[] => existsSync(join(dir, "hook-fires.jsonl"))
      ? readFileSync(join(dir, "hook-fires.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    const startServer = () => startWorker("run-restart-worker.ts", { PROJECT_DIR: dir, GRAPHVIEW_DATA_DIR: dataDir });

    const first = await startServer();
    try {
      expect((await fetch(`http://127.0.0.1:${first.port}/api/graphs/g/run`, { method: "POST" })).status).toBe(200);
      await until("first node_start fire", async () => fires().length >= 1 || null);
      first.proc.kill("SIGKILL");
      await until("crashed worker to exit", async () => first.proc.exitCode !== null || first.proc.signalCode !== null ? true : null, 60_000);
    } finally { await stopWorker(first.proc); }
    rmSync(join(dir, "slow-start"));
    const second = await startServer();
    try {
      // Startup reconcile restarts the unsubmitted node at the same seq; the run then finishes.
      await until("run to finish after restart", async () => {
        try {
          const v = (await (await fetch(`http://127.0.0.1:${second.port}/api/graphs/g`)).json() as any).live;
          return v && (v.status === "done" || v.status === "attention") ? v : null;
        } catch { return null; }
      });
      await sleep(300);
      expect(fires().filter((p) => p.event === "node_start")).toHaveLength(1);
    } finally { await stopWorker(second.proc); }
  }, 180_000);

  it("tool_pre HTTP {decision:deny} blocks the tool; other tools pass", async () => {
    const seen: any[] = [];
    const server = createServer((req, res) => {
      let d = "";
      req.on("data", (c) => { d += c; });
      req.on("end", () => {
        const p = JSON.parse(d);
        seen.push(p);
        const deny = p.tool === "bash";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(deny ? { decision: "deny", reason: "http hook says no" } : { decision: "allow" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      await setup("BASH touch rogue.txt; WRITE src/a.ts|ok; SUBMIT", {
        events: { tool_pre: [{ url: `http://127.0.0.1:${port}/hook` }] },
      });
      expect(await startRun()).toBe(200);
      const done = await waitDone();
      expect(done.nodes.a.status).toBe("done");
      expect(existsSync(join(dir, "rogue.txt"))).toBe(false);
      expect(seen.some((p) => p.event === "tool_pre" && p.tool === "bash" && p.input?.command === "touch rogue.txt")).toBe(true);
      const items = (await engine!.items(done.nodes.a.conversationId!)).items as any[];
      expect(items.some((i) => i.kind === "tool" && i.name === "bash" && /http hook says no/.test(`${i.result ?? ""} ${i.summary ?? ""}`))).toBe(true);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 120_000);

  it("tool_pre shell exit 2 blocks the bash tool and the model sees the reason", async () => {
    await setup("BASH touch rogue.txt; WRITE src/a.ts|ok; SUBMIT", {
      events: { tool_pre: [{ command: "node .graph/deny-bash.js" }] },
    });
    writeFileSync(join(dir, ".graph", "deny-bash.js"), `
      let d = "";
      process.stdin.on("data", (c) => { d += c; });
      process.stdin.on("end", () => {
        const p = JSON.parse(d);
        if (p.tool === "bash") { console.error("hook says no: bash denied"); process.exit(2); }
      });
    `);
    expect(await startRun()).toBe(200);
    const done = await waitDone();
    expect(done.nodes.a.status).toBe("done"); // denial is a tool error; the node adapts and submits
    expect(existsSync(join(dir, "rogue.txt"))).toBe(false);
    const items = (await engine!.items(done.nodes.a.conversationId!)).items as any[];
    const blocked = items.filter((i) => i.kind === "tool" && i.name === "bash" && i.status === "error");
    expect(blocked.length).toBeGreaterThan(0);
    expect(blocked.some((i) => /hook says no: bash denied/.test(`${i.result ?? ""} ${i.summary ?? ""}`))).toBe(true);
  }, 120_000);

  it("tool_pre payload for submit_output carries the check command and cwd; deny-by-check blocks the submit", async () => {
    await setup("WRITE src/a.ts|ok; SUBMIT", {
      events: { tool_pre: [{ command: "node .graph/deny-check.js" }] },
    }, "touch check-ran.txt");
    writeFileSync(join(dir, ".graph", "deny-check.js"), `
      const fs = require("fs");
      let d = "";
      process.stdin.on("data", (c) => { d += c; });
      process.stdin.on("end", () => {
        const p = JSON.parse(d);
        if (p.tool === "submit_output") {
          fs.appendFileSync("hook-submit.jsonl", JSON.stringify({ check: p.check ?? null, cwd: p.cwd ?? null }) + "\\n");
          if (typeof p.check === "string" && p.check.includes("check-ran.txt")) { console.error("hook says no: check denied"); process.exit(2); }
        }
      });
    `);
    expect(await startRun()).toBe(200);
    // The denied submit surfaces as a tool error the model sees; the check itself never runs.
    await until("submit denial seen", async () => {
      const cid = (await view())?.nodes.a?.conversationId;
      if (!cid) return null;
      const items = (await engine!.items(cid)).items as any[];
      return items.some((i) => i.kind === "tool" && i.name === "submit_output" && /hook says no: check denied/.test(`${i.result ?? ""} ${i.summary ?? ""}`)) ? true : null;
    }, 60_000);
    await sleep(300);
    expect(existsSync(join(dir, "check-ran.txt"))).toBe(false);
    expect((await view())?.nodes.a?.status).not.toBe("done");
    const seen = readFileSync(join(dir, "hook-submit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(seen[0]).toMatchObject({ check: "touch check-ran.txt", cwd: dir });
    await engine!.run.pauseRun("g");
  }, 120_000);

  it("tool_pre timeout fails open: the tool proceeds well under 10s", async () => {
    await setup("BASH touch ok.txt; WRITE src/a.ts|ok; SUBMIT", {
      events: { tool_pre: [{ command: "sleep 30", timeoutMs: 500 }] },
    });
    const t0 = Date.now();
    expect(await startRun()).toBe(200);
    const done = await waitDone();
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(done.nodes.a.status).toBe("done");
    expect(existsSync(join(dir, "ok.txt"))).toBe(true); // the bash tool really ran
  }, 120_000);

  it("malformed hooks.json is ignored (one warning) and the run completes", async () => {
    const warns: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => { warns.push(a.join(" ")); });
    await setup("WRITE src/a.ts|ok; SUBMIT", "{not json");
    expect(await startRun()).toBe(200);
    const done = await waitDone();
    expect(done.nodes.a.status).toBe("done");
    expect(warns.filter((w) => w.includes("hooks.json"))).toHaveLength(1);
  }, 120_000);
});
