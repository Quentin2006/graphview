import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createProposeHandler, readArchitect } from "../architect.ts";
import { createEngine, HUB_MAX_SUBSCRIBERS, type Engine } from "./engine.ts";
import type { StreamEvent } from "../../shared/arch.ts";
import { proposalModels } from "../testing/faux.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { startWorker, stopWorker } from "../testing/worker.ts";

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
  it("rejects an invalid proposal, accepts the retry, then applies graph.json without a commit", async () => {
    initRepo();

    expect((await createGraph("g")).status).toBe(201);
    const proposal = await pendingProposal("g");

    // Invalid first, valid retry: two propose_graph calls, the first with errors.
    // The proposal is saved while the second call is still running, so wait for that call to settle.
    const calls = await until("both propose_graph calls to settle", async () => {
      const items = (await conversationItems("g")).filter((i: any) => i.kind === "tool" && i.name === "propose_graph") as any[];
      return items.length === 2 && items.every((c) => c.status !== "running") ? items : null;
    });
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

    const saved = JSON.parse(readFileSync(join(dir, ".graph/g/graph.json"), "utf8"));
    expect(saved.version).toBe(1);
    expect(saved.nodes).toHaveLength(2);
    expect(existsSync(stateFile(dataDir, "g", "proposal.json"))).toBe(false);
    expect(readdirSync(join(dir, ".graph/g")).sort()).toEqual(["graph.json", "meta.json"]);
    // The project's git history is untouched: no app commit.
    expect(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: dir, encoding: "utf8" }).trim()).toBe("initial");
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

  it("applies in a plain folder that is not a git repo", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const res = await json("/api/graphs/g/proposal/approve", { method: "POST" });
    expect(res.status).toBe(200);
    expect(existsSync(join(dir, ".graph/g/graph.json"))).toBe(true);
  });

  it("returns 404 for approve/discard of a graph that does not exist", async () => {
    expect((await json("/api/graphs/nope/proposal/approve", { method: "POST" })).status).toBe(404);
    expect((await json("/api/graphs/nope/proposal/discard", { method: "POST" })).status).toBe(404);
  });

  it("serializes concurrent approves: one write, the other gets 409", async () => {
    initRepo();
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");

    const [a, b] = await Promise.all([
      json("/api/graphs/g/proposal/approve", { method: "POST" }),
      json("/api/graphs/g/proposal/approve", { method: "POST" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((b.status === 409 ? b.body.errors : a.body.errors).join(" ")).toMatch(/no pending proposal/);
    expect(JSON.parse(readFileSync(join(dir, ".graph/g/graph.json"), "utf8")).version).toBe(1);
    expect(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: dir, encoding: "utf8" }).trim()).toBe("1");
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
    expect(second.base.sha256).toBeTruthy();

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

  it("the watch starts with the whole transcript, not only its newest window", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const meta = (await readArchitect(dir, "g"))!;
    // Push the transcript past the default window (newest 50 entries).
    let count = (await conversationItems("g")).length;
    for (let i = 0; count < 70 && i < 20; i++) {
      const before = count;
      await engine.sendMessage(meta.conversationId, `more ${i}`);
      count = await until(`turn ${i} to land`, async () => {
        const now = (await conversationItems("g")).length;
        return now > before + 2 ? now : 0;
      });
    }
    expect(count).toBeGreaterThan(50);

    const snapshot = await new Promise<any>((resolve) => {
      void engine.watch(meta.conversationId, (e) => { if (e.type === "snapshot") resolve(e); });
    });
    // The first thing the Architect was told is still there: it is older than the newest window.
    const users = snapshot.items.filter((i: any) => i.kind === "user").map((i: any) => i.text);
    expect(users[0]).toBe("Build the thing");
  }, 120_000);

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

  it("shares one upstream watch between subscribers and releases it with the last one", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const meta = (await readArchitect(dir, "g"))!;
    const a = await engine.watch(meta.conversationId, () => {});
    const b = await engine.watch(meta.conversationId, () => {});
    expect(engine.activeWatches()).toBe(1);
    await a();
    expect(engine.activeWatches()).toBe(1);
    await b();
    expect(engine.activeWatches()).toBe(0);
  });

  it("replays missed events from the ring and resets on a cursor it cannot bridge", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const meta = (await readArchitect(dir, "g"))!;
    const seen: StreamEvent[] = [];
    const stop = await engine.watch(meta.conversationId, (e) => seen.push(e));
    const snap = seen.find((e) => e.type === "snapshot") as Extract<StreamEvent, { type: "snapshot" }>;
    expect(snap.epoch).toBe(engine.epoch);
    await engine.sendMessage(meta.conversationId, "one more");
    await until("an event after the snapshot", () => seen.some((e) => e.seq > snap.seq));

    const replayed: StreamEvent[] = [];
    const stopReplay = await engine.watch(meta.conversationId, (e) => replayed.push(e), `${engine.epoch}:${snap.seq}`);
    expect(replayed.length).toBeGreaterThan(0);
    expect(replayed[0]!.seq).toBe(snap.seq + 1);
    expect(replayed.some((e) => e.type === "reset" || e.type === "snapshot")).toBe(false);

    const resynced: StreamEvent[] = [];
    const stopReset = await engine.watch(meta.conversationId, (e) => resynced.push(e), "another-epoch:1");
    expect(resynced.map((e) => e.type)).toEqual(["reset", "snapshot"]);

    await stop(); await stopReplay(); await stopReset();
  });

  it("gives reset and snapshot distinct seqs so a lost snapshot is replayed", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const meta = (await readArchitect(dir, "g"))!;
    const seen: StreamEvent[] = [];
    const stop = await engine.watch(meta.conversationId, (e) => seen.push(e));
    const reset = seen.find((e): e is Extract<StreamEvent, { type: "reset" }> => e.type === "reset")!;
    const snap = seen.find((e): e is Extract<StreamEvent, { type: "snapshot" }> => e.type === "snapshot")!;
    expect(snap.seq).toBe(reset.seq + 1);

    // A client that applied reset but lost the snapshot reconnects from reset's id: the snapshot is in the ring.
    const replayed: StreamEvent[] = [];
    const stopReplay = await engine.watch(meta.conversationId, (e) => replayed.push(e), `${engine.epoch}:${reset.seq}`);
    expect(replayed[0]?.type).toBe("snapshot");
    await stop(); await stopReplay();
  });

  it("awaits a replay listener, so a burst cannot outrun its backpressure", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const meta = (await readArchitect(dir, "g"))!;
    const seen: StreamEvent[] = [];
    const stop = await engine.watch(meta.conversationId, (e) => seen.push(e));
    const snap = seen.find((e) => e.type === "snapshot")!;
    await engine.sendMessage(meta.conversationId, "one more");
    await until("an event after the snapshot", () => seen.some((e) => e.seq > snap.seq));

    // No live events may interleave: wait for the turn to finish so only the replay feeds the listener.
    await until("the turn to finish", async () => !(await engine.items(meta.conversationId)).busy);

    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const pending = engine.watch(meta.conversationId, async () => { started += 1; await gate; }, `${engine.epoch}:${snap.seq}`);
    await new Promise((r) => setTimeout(r, 20)); // let the replay start
    expect(started).toBe(1);
    release();
    const stopReplay = await pending;
    await stop(); await stopReplay();
  });

  it("keeps seq monotonic across hub recreation so a stale cursor cannot skip the new snapshot", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const meta = (await readArchitect(dir, "g"))!;
    const first: StreamEvent[] = [];
    const stopFirst = await engine.watch(meta.conversationId, (e) => first.push(e));
    const snap = first.find((e) => e.type === "snapshot")!;
    await stopFirst(); // the hub is gone; only the seq floor remembers its head

    const second: StreamEvent[] = [];
    const stopSecond = await engine.watch(meta.conversationId, (e) => second.push(e));
    await engine.sendMessage(meta.conversationId, "one more");
    await until("the re-created hub past the old cursor", () => second.some((e) => e.seq > snap.seq));

    const replayed: StreamEvent[] = [];
    const stopReplay = await engine.watch(meta.conversationId, (e) => replayed.push(e), `${engine.epoch}:${snap.seq}`);
    // The cursor predates the new hub: replay must include its reset+snapshot, not only its later events.
    expect(replayed.some((e) => e.type === "snapshot")).toBe(true);
    await stopSecond(); await stopReplay();
  });

  it("sends a snapshot when the cursor sits exactly at a re-created hub's head", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const meta = (await readArchitect(dir, "g"))!;
    const first: StreamEvent[] = [];
    const stopFirst = await engine.watch(meta.conversationId, (e) => first.push(e));
    const head = Math.max(...first.map((e) => e.seq));
    await stopFirst(); // the hub is gone; only the seq floor remembers its head

    // Content lands while no hub exists, so nothing stamps a new seq: the cursor stays at the head.
    await engine.sendMessage(meta.conversationId, "written while nobody watched");
    await until("the message to land", async () =>
      (await conversationItems("g")).some((i: any) => i.kind === "user" && i.text === "written while nobody watched"));

    const replayed: StreamEvent[] = [];
    const stopReplay = await engine.watch(meta.conversationId, (e) => replayed.push(e), `${engine.epoch}:${head}`);
    // The empty replay must not be taken as "up to date": the client replaces its state from a snapshot.
    const snap = replayed.find((e) => e.type === "snapshot") as Extract<StreamEvent, { type: "snapshot" }> | undefined;
    expect(snap).toBeTruthy();
    expect(snap!.items.some((i: any) => i.kind === "user" && i.text === "written while nobody watched")).toBe(true);
    await stopReplay();
  });

  it("buffers live events while a replay is in flight, then delivers them in order", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const meta = (await readArchitect(dir, "g"))!;
    const seen: StreamEvent[] = [];
    const stop = await engine.watch(meta.conversationId, (e) => seen.push(e));
    const snap = seen.find((e) => e.type === "snapshot")!;
    await engine.sendMessage(meta.conversationId, "one more");
    await until("an event after the snapshot", () => seen.some((e) => e.seq > snap.seq));
    // No live events from the earlier turn may interleave: wait for it to finish.
    await until("the turn to finish", async () => !(await engine.items(meta.conversationId)).busy);
    const before = Math.max(...seen.map((e) => e.seq));

    const order: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started = false;
    const pending = engine.watch(meta.conversationId, async (e) => {
      order.push(e.seq);
      if (!started) { started = true; await gate; } // block the replay on its first event
    }, `${engine.epoch}:${snap.seq}`);
    await until("the replay to start", () => started);

    // Published while the replay is blocked: it must wait its turn in the backlog.
    await engine.sendMessage(meta.conversationId, "during the replay");
    await until("the live event to be published", () => seen.some((e) => e.seq > before));
    release();
    const stopReplay = await pending;

    expect(order.filter((seq) => seq <= before).length).toBeGreaterThan(1); // a real replay, not one event
    expect(order.some((seq) => seq > before)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b)); // strict seq order: no interleaving
    await stop(); await stopReplay();
  });

  it("reserves the last stream slot before the response starts", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const meta = (await readArchitect(dir, "g"))!;
    for (let i = 0; i < HUB_MAX_SUBSCRIBERS; i++) expect(engine.canWatch(meta.conversationId)).toBe(true);
    expect(engine.canWatch(meta.conversationId)).toBe(false);
    engine.releaseWatch(meta.conversationId);
    expect(engine.canWatch(meta.conversationId)).toBe(true);

    const stops = [];
    for (let i = 0; i < HUB_MAX_SUBSCRIBERS; i++) stops.push(await engine.watch(meta.conversationId, () => {}));
    await expect(engine.watch(meta.conversationId, () => {})).rejects.toThrow(/too many open streams/);
    for (const stop of stops) await stop();
    expect(engine.activeWatches()).toBe(0);
  });

  it("caps subscribers per conversation", async () => {
    expect((await createGraph("g")).status).toBe(201);
    await pendingProposal("g");
    const meta = (await readArchitect(dir, "g"))!;
    const stops = [];
    for (let i = 0; i < 8; i++) stops.push(await engine.watch(meta.conversationId, () => {}));
    await expect(engine.watch(meta.conversationId, () => {})).rejects.toThrow(/too many open streams/);
    for (const stop of stops) await stop();
    expect(engine.activeWatches()).toBe(0);
  });
});

// ---- kill and restart -----------------------------------------------------
const startRestartWorker = (projectDir: string, data: string) =>
  startWorker("restart-worker.ts", { PROJECT_DIR: projectDir, GRAPHVIEW_DATA_DIR: data });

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

describe("deleting a graph", () => {
  const del = (name: string) => json(`/api/graphs/${name}`, { method: "DELETE" });

  it("forgets the Architect conversation and proposal: a new graph of the same name starts clean", async () => {
    expect((await createGraph("g", "First goal")).status).toBe(201);
    await pendingProposal("g");
    const firstId = (await readArchitect(dir, "g"))!.conversationId;
    expect((await json("/api/graphs/g/proposal/approve", { method: "POST" })).status).toBe(200);
    const graphsDir = stateFile(dataDir, "g", "architect.json");
    expect(existsSync(graphsDir)).toBe(true);

    const res = await del("g");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, trashId: expect.any(String) });
    expect(existsSync(join(dir, ".graph/g"))).toBe(false);
    expect(existsSync(graphsDir)).toBe(false);
    expect(await readArchitect(dir, "g")).toBeNull();
    expect((await getGraph("g")).status).toBe(404);
    expect((await json("/api/graphs")).body.map((g: any) => g.name)).not.toContain("g");
    expect((await del("g")).status).toBe(404);

    expect((await createGraph("g", "Second goal")).status).toBe(201);
    const secondId = (await readArchitect(dir, "g"))!.conversationId;
    expect(secondId).not.toBe(firstId);
    const fresh = await getGraph("g");
    expect(fresh.body).toMatchObject({ draft: true, live: null });
    const users = (await conversationItems("g")).filter((i: any) => i.kind === "user").map((i: any) => i.text);
    expect(users).toEqual(["Second goal"]);
    await until("a fresh proposal", async () => (await getGraph("g")).body.proposal);
    expect(existsSync(join(dir, ".graph/g/graph.json"))).toBe(false); // the old applied design did not come back
  });

  it("forgets run status, inbox and node sessions of a finished run", async () => {
    await engine.close();
    const { models, model } = nodeModels();
    const graph = {
      name: "r", goal: "one node", version: 1,  defaultModel: `${model.provider}/${model.modelId}`,
      nodes: [{ id: "a", title: "A", prompt: "DIRECTIVE: WRITE out.txt|hi; SUBMIT", input: { files: [] }, output: { files: ["out.txt"], summary: true } }],
      edges: [],
    };
    mkdirSync(join(dir, ".graph/r"), { recursive: true });
    writeFileSync(join(dir, ".graph/r/graph.json"), JSON.stringify(graph, null, 2) + "\n");
    engine = await createEngine({ projectDir: dir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: model });

    expect((await json("/api/graphs/r/run", { method: "POST" })).status).toBe(200);
    const done = await until("run to finish", async () => {
      const v = (await getGraph("r")).body.live;
      return v && (v.status === "done" || v.status === "attention") ? v : null;
    }, 60_000);
    expect(done.status).toBe("done");
    expect(done.nodes.a.conversationId).not.toBeNull();

    expect((await del("r")).status).toBe(200);
    expect(await engine.run.runView("r")).toBeNull();
    expect(await engine.run.nodeConversation("r", "a")).toBeNull();
    expect((await getGraph("r")).status).toBe(404);

    // Re-create the same name: the design is new, the run state is not inherited.
    mkdirSync(join(dir, ".graph/r"), { recursive: true });
    writeFileSync(join(dir, ".graph/r/graph.json"), JSON.stringify(graph, null, 2) + "\n");
    const again = await getGraph("r");
    expect(again.status).toBe(200);
    expect(again.body.live).toBeNull();
    expect((await json("/api/graphs")).body.find((g: any) => g.name === "r")).toMatchObject({ status: "draft" });
    // And it can run again from scratch.
    expect((await json("/api/graphs/r/run", { method: "POST" })).status).toBe(200);
    const second = await until("second run to finish", async () => {
      const v = (await getGraph("r")).body.live;
      return v && (v.status === "done" || v.status === "attention") ? v : null;
    }, 60_000);
    expect(second.status).toBe("done");
    expect(second.nodes.a.conversationId).not.toBe(done.nodes.a.conversationId);
  }, 150_000);
});

describe("restart with a proposal pending", () => {
  it("survives SIGKILL: proposal and transcript are still there", async () => {
    const project = mkdtempSync(join(tmpdir(), "graphview-restart-"));
    mkdirSync(join(project, ".graph"), { recursive: true });
    const data = mkdtempSync(join(tmpdir(), "graphview-restart-data-"));

    const first = await startRestartWorker(project, data);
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

    const second = await startRestartWorker(project, data);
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
