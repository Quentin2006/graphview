// Race (best-of-N) tests: a real git repo plus fake-podman lanes and a faux model
// that writes attempt-specific content and plays the pick-one picker.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { resetTestFakePodman } from "./run.ts";
import { resetPodmanCache } from "./podman.ts";
import { runSettings, setRunSettings } from "./settings.ts";
import { validateGraph } from "../../shared/validate.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

/** out.txt content per race attempt suffix ("r1" | "r2" | "r3"); set per test. */
let attemptContents: Record<string, string> = {};
/** Attempt suffix that submits without its declared output, to park it on a contract raise. */
let attemptSkipOutput: string | null = null;
/** Attempt suffix that ends its session without submitting, burning its attempts to needs-user. */
let attemptNoSubmit: string | null = null;

function raceModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const textOf = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c)
    ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const outputsOf = (first: string) => (/^# Your output contract\n([\s\S]*?)(?=\nPlus a written)/m.exec(first)?.[1] ?? "")
    .split("\n").map((s) => s.trim().replace(/^- /, "")).filter((s) => s && !s.startsWith("Plus a written"));
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const first = textOf(msgs.find((m) => m.role === "user")?.content);
    const sys = msgs.find((m) => m.role === "system");
    const both = `${sys ? getSystemMessageText(sys as any) : ""}\n${first}`;
    const toolResults = msgs.filter((m) => m.role === "toolResult");
    if (toolResults.some((m) => /restarts the node automatically|no longer active/.test(textOf((m as any).content))))
      return fauxAssistantMessage("Waiting for the next attempt.");
    if (first.includes("Join picker")) {
      const roots = [...first.matchAll(/root id: (\S+)/g)].map((m) => m[1]);
      if (toolResults.length === 0)
        return fauxAssistantMessage(fauxToolCall("ask_user", { question: "Pick the winning race attempt", options: roots }), { stopReason: "toolUse" });
      if (toolResults.length === 1) {
        const answer = textOf((toolResults[0] as any).content).trim();
        const branch = roots.find((r) => answer.includes(r)) ?? roots[0];
        return fauxAssistantMessage(fauxToolCall("pick_branch", { branch, reason: "user picked" }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputsOf(first), summary: "race picked" }), { stopReason: "toolUse" });
    }
    const nodeId = /Node "([^"]+)"/.exec(both)?.[1] ?? "node";
    const outputs = outputsOf(first);
    const suffix = /--(r\d+)$/.exec(nodeId)?.[1];
    if (suffix && suffix === attemptNoSubmit) return fauxAssistantMessage("I did not submit.");
    if (toolResults.length < outputs.length) {
      const path = outputs[toolResults.length]!;
      // The designated attempt writes elsewhere, so its declared output is missing at submit time.
      const written = suffix && suffix === attemptSkipOutput ? "wrong.txt" : path;
      const content = suffix ? (attemptContents[suffix] ?? `attempt-${suffix}`) : path === "base.txt" ? "base" : "down";
      return fauxAssistantMessage(fauxToolCall("write", { path: written, content }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs, summary: `summary-${nodeId}` }), { stopReason: "toolUse" });
  };
  faux.appendResponses(Array.from({ length: 3000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
  process.env.GV_TEST_HOST_ISOLATION = "0";
  process.env.GV_TEST_FAKE_PODMAN = "1";
  resetTestFakePodman();
  resetPodmanCache();
  attemptContents = {};
  attemptSkipOutput = null;
  attemptNoSubmit = null;
  dataDir = mkdtempSync(join(tmpdir(), "graphview-race-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  for (const k of ["GRAPHVIEW_DATA_DIR", "GV_TEST_HOST_ISOLATION", "GV_TEST_FAKE_PODMAN"]) delete process.env[k];
});

function raceGraph(check: string): Graph {
  const up: GraphNode = { id: "up", title: "up", prompt: "seed", input: { files: [] }, output: { files: ["base.txt"], summary: true } };
  const work: GraphNode = {
    id: "work", title: "work", prompt: "race work", race: 3,
    // Host isolation so output.check really executes (the fake podman exec never runs commands).
    isolation: "host",
    input: { files: ["base.txt"] }, output: { files: ["out.txt"], summary: true, check },
  };
  const down: GraphNode = { id: "down", title: "down", prompt: "down", input: { files: ["out.txt"] }, output: { files: ["down.txt"], summary: true } };
  return {
    name: "g", goal: "race test", version: 1, nodes: [up, work, down],
    edges: [
      { from: "up", to: "work", label: "base" },
      { from: "work", to: "down", label: "out" },
    ],
  };
}

async function setup(graph: Graph) {
  setRunSettings({ ...runSettings(), parallelCap: 6 });
  const { models, model } = raceModels();
  dir = mkdtempSync(join(tmpdir(), "graphview-race-"));
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
  const gitCmd = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: {
    ...process.env, GIT_AUTHOR_NAME: "Example", GIT_AUTHOR_EMAIL: "example@example.invalid",
    GIT_COMMITTER_NAME: "Example", GIT_COMMITTER_EMAIL: "example@example.invalid",
  } });
  gitCmd("init", "-q");
  gitCmd("config", "user.name", "Example");
  gitCmd("config", "user.email", "example@example.invalid");
  writeFileSync(join(dir, "seed.txt"), "seed\n");
  gitCmd("add", "seed.txt");
  gitCmd("commit", "-q", "-m", "initial");
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
}
const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: await res.json() as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string) => (await json(`/api/graphs/${name}`)).body.live as LiveRunState | null;
const waitDone = (name: string) => until(`run ${name} to finish`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
});
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const mainFile = (f: string) => execFileSync("git", ["show", `gv/g/main:${f}`], { cwd: dir, encoding: "utf8" });

describe("race (best-of-N) validation", () => {
  const node = (over: Partial<GraphNode>): GraphNode => ({
    id: "a", title: "a", prompt: "p", input: { files: [] }, output: { files: ["a.txt"], summary: true }, ...over,
  });
  const graph = (nodes: GraphNode[], edges: Graph["edges"]): Graph => ({ name: "t", goal: "g", version: 1, nodes, edges });

  it("accepts a race node with one upstream", () => {
    const g = raceGraph("test -s out.txt");
    expect(validateGraph(g).ok).toBe(true);
  });

  const errs = (g: Graph): string => { const r = validateGraph(g); return r.ok ? "" : r.errors.join("\n"); };

  it("rejects race outside 2..5, on non-agents, without a parent, and on fork roots", () => {
    const up = node({ id: "up", output: { files: ["base.txt"], summary: true } });
    const work = (over: Partial<GraphNode>) => node({ id: "work", race: 3, input: { files: ["base.txt"] }, output: { files: ["out.txt"], summary: true }, ...over });
    const edge = [{ from: "up", to: "work", label: "x" }];
    expect(errs(graph([up, work({ race: 1 })], edge))).toMatch(/race must be an integer between 2 and 5/);
    expect(errs(graph([up, work({ race: 6 })], edge))).toMatch(/race must be an integer between 2 and 5/);
    expect(errs(graph([up, work({ kind: "join", race: 3, join: { mode: "merge-all" } })], edge))).toMatch(/race is only allowed on agent/);
    expect(errs(graph([work({})], []))).toMatch(/race needs at least one incoming edge/);
    expect(errs(graph([up, work({})], [{ from: "up", to: "work", label: "x", fork: true }]))).toMatch(/race is not allowed on a fork branch root/);
  });
});

describe("race (best-of-N) runs", () => {
  it("starts N attempts in separate lanes, discards check failures, auto-wins the single pass, cleans up losers", async () => {
    attemptContents = { r1: "bad", r2: "ok", r3: "bad" };
    await setup(raceGraph("grep -qx ok out.txt"));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.work.status).toBe("done");
    expect(v.nodes.work.race?.picked).toBe("work--r2");
    const attempts = v.nodes.work.race!.attempts;
    expect(attempts.map((a) => a.id)).toEqual(["work--r1", "work--r2", "work--r3"]);
    expect(attempts.map((a) => a.status)).toEqual(["failed", "done", "failed"]);
    expect(attempts.map((a) => a.checkPassed)).toEqual([false, true, false]);
    // Separate lanes: distinct lane ids and clone directories per attempt.
    expect(new Set(attempts.map((a) => a.lane)).size).toBe(3);
    expect(new Set(attempts.map((a) => a.workspaceDir)).size).toBe(3);
    // Winner published; downstream ran on it.
    expect(mainFile("out.txt").trim()).toBe("ok");
    expect(v.nodes.down.status).toBe("done");
    // Losers (and the winner lane) are cleaned up: dirs and branches gone.
    for (const a of attempts) expect(existsSync(a.workspaceDir!)).toBe(false);
    expect(git("branch", "--list", "gv/g/f/work--r*")).toBe("");
  }, 180_000);

  it("several passing attempts go to the user, and the answered attempt wins", async () => {
    attemptContents = { r1: "one", r2: "two", r3: "three" };
    await setup(raceGraph("test -s out.txt"));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("race picker question", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "work--racejoin" && i.kind === "question" && !i.resolved));
    const options = (item.options ?? []).map((o) => typeof o === "string" ? o : o.id);
    expect(options).toEqual(["work--r1", "work--r2", "work--r3"]);
    expect(await engine!.run.answerQuestion("g", "work--racejoin", item.taskId!, "work--r3")).toBe(true);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.work.race?.picked).toBe("work--r3");
    expect(mainFile("out.txt").trim()).toBe("three");
    for (const a of v.nodes.work.race!.attempts) expect(existsSync(a.workspaceDir!)).toBe(false);
  }, 180_000);

  it("all attempts failing the check fails the node, publishes nothing and says why", async () => {
    attemptContents = { r1: "bad", r2: "bad", r3: "bad" };
    await setup(raceGraph("grep -qx ok out.txt"));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("attention");
    expect(v.nodes.work.status).toBe("failed");
    expect(v.nodes.work.failure).toMatch(/All 3 race attempts failed/);
    expect(v.nodes.work.race?.attempts.map((a) => a.status)).toEqual(["failed", "failed", "failed"]);
    expect(v.nodes.work.race?.picked).toBeUndefined();
    expect(v.nodes.down.status).not.toBe("done");
    const files = git("ls-tree", "-r", "--name-only", "gv/g/main");
    expect(files).not.toContain("out.txt");
  }, 180_000);

  it("surfaces a held race attempt on the rollup instead of waiting silently", async () => {
    attemptContents = { r1: "one", r2: "two", r3: "three" };
    attemptSkipOutput = "r2";
    await setup(raceGraph("test -s out.txt"));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await until("held race attempt", async () => {
      const live = await view("g");
      return live?.inbox.some((i) => i.node === "work--r2" && i.kind === "raise" && !i.resolved) ? live : null;
    });
    expect(v.nodes.work.status).toBe("held");
    expect(v.nodes.work.race?.attempts.find((a) => a.id === "work--r2")?.status).toBe("held");
  }, 180_000);

  it("re-runs a race after cleanup with fresh attempt lanes", async () => {
    attemptContents = { r1: "bad", r2: "ok", r3: "bad" };
    await setup(raceGraph("grep -qx ok out.txt"));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const first = await waitDone("g");
    expect(first.nodes.work.race?.picked).toBe("work--r2");
    // Cleanup removed both the attempt branches and their durable mirror refs.
    expect(git("for-each-ref", "--format=%(refname)", "refs/graphview/gv/g/f/")).toBe("");
    attemptContents = { r1: "bad", r2: "still-bad", r3: "ok" };
    const res = await post("/api/graphs/g/nodes/work/run-from-here", {});
    expect(res.status).toBe(200);
    const again = await waitDone("g");
    expect(again.status).toBe("done");
    expect(again.nodes.work.race?.picked).toBe("work--r3");
    expect(mainFile("out.txt").trim()).toBe("ok");
    expect(git("for-each-ref", "--format=%(refname)", "refs/graphview/gv/g/f/")).toBe("");
  }, 180_000);

  it("cleans up every lane after a max-attempts (needs-user) loser while another attempt wins", async () => {
    attemptContents = { r2: "ok", r3: "bad" };
    attemptNoSubmit = "r1";
    setRunSettings({ ...runSettings(), maxAttempts: 1 });
    await setup(raceGraph("grep -qx ok out.txt"));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.work.race?.picked).toBe("work--r2");
    expect(v.nodes.work.race?.attempts.map((a) => a.status)).toEqual(["needs-user", "done", "failed"]);
    // The needs-user loser settled the join, so its lane is cleaned like every other attempt's.
    for (const a of v.nodes.work.race!.attempts) expect(existsSync(a.workspaceDir!)).toBe(false);
    expect(git("branch", "--list", "gv/g/f/work--r*")).toBe("");
    expect(git("for-each-ref", "--format=%(refname)", "refs/graphview/gv/g/f/")).toBe("");
  }, 180_000);
});
