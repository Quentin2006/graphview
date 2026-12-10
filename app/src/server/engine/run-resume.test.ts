// Transient model-error resumes, pause/resume, manual Retry and milestone tool-filter preservation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { classifyModelFailure, isAuthModelFailure } from "./run.ts";
import { setRunSettings } from "./settings.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const CONNECT_TIMEOUT = "Connect Timeout Error (attempted address: opencode.ai:443, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)";
/** Pi Durable retries the CONNECT_TIMEOUT text itself; this UND error settles at once but is still transient to us. */
const MODEL_ERROR = "UND_ERR_SOCKET";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}

/**
 * A faux model driven by `DIRECTIVE: a;b;c` in the node prompt. `failFirst(count)` makes the first `count` calls
 * fail with a transient model error; the rest replay actions from the durable transcript, so a continuation after a
 * resume picks up exactly where the previous call stopped.
 */
function flakyModels(failFirst = 0, errorText = CONNECT_TIMEOUT, onlyWhenPrompt?: RegExp) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  let calls = 0;
  let routeOverride: string | undefined;
  let failed = 0;
  const textOf = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c)
    ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const outputs = (first: string): string[] => (/^# Your output contract([\s\S]*?)(?=\n\n|$)/m.exec(first)?.[1] ?? "")
    .split("\n").map((s) => s.trim().replace(/^- /, "")).filter((s) => s && !s.startsWith("Plus a written"));
  const reply = (ctx: { messages: Message[] }) => {
    calls++;
    const msgs = ctx.messages;
    const system = msgs.find((m) => m.role === "system");
    const sys = system ? getSystemMessageText(system as any) : "";
    // `onlyWhenPrompt` limits the injected failures to the node whose instructions match it.
    if (failed < failFirst && (!onlyWhenPrompt || onlyWhenPrompt.test(sys))) { failed++; return fauxAssistantMessage("", { stopReason: "error", errorMessage: errorText }); }
    const actions = (/DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "").split(";").map((s) => s.trim()).filter(Boolean);
    const first = textOf(msgs.find((m) => m.role === "user")?.content);
    const files = outputs(first);
    const action = actions[msgs.filter((m) => m.role === "toolResult").length];
    const userIndex = msgs.findLastIndex((m) => m.role === "user");
    if (msgs.slice(userIndex + 1).some((m) => m.role === "toolResult" && textOf(m.content).includes("This node is held.")))
      return fauxAssistantMessage("Held.");
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files, summary: "done" }), { stopReason: "toolUse" });
    if (action?.startsWith("WRITE ")) {
      const rest = action.slice(6), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action?.startsWith("ASK ")) return fauxAssistantMessage(fauxToolCall("ask_user", { question: action.slice(4) }), { stopReason: "toolUse" });
    if (action?.startsWith("BASH ")) return fauxAssistantMessage(fauxToolCall("bash", { command: action.slice(5) }), { stopReason: "toolUse" });
    if (action === "HANG") return new Promise<any>((resolve) => { setTimeout(() => resolve(fauxAssistantMessage(fauxToolCall("submit_output", { files, summary: "done" }), { stopReason: "toolUse" })), 3_000); });
    if (action === "APPROVE") return fauxAssistantMessage(fauxToolCall("submit_output", { files: [], summary: "Looks good", verdict: "approve" }), { stopReason: "toolUse" });
    if (action?.startsWith("SUBMIT_ROUTE ")) {
      const tail = msgs.slice(msgs.findLastIndex((m) => m.role === "user") + 1).filter((m) => m.role === "toolResult");
      if (!tail.length) return fauxAssistantMessage(fauxToolCall("submit_route", { route: routeOverride ?? action.slice(13).trim(), reason: "test route" }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 2000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id }, state: () => calls, setRoute: (route?: string) => { routeOverride = route; } };
}

let dir: string, dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;
let flaky: ReturnType<typeof flakyModels>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-resume-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GV_RESUME_DELAYS_MS = "[10,10,10,10,10]";
});
afterEach(async () => {
  vi.restoreAllMocks();
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  for (const k of ["GRAPHVIEW_DATA_DIR", "GV_RESUME_DELAYS_MS", "GV_TEST_HOST_ISOLATION"]) delete process.env[k];
});

const agent = (id: string, directive: string, outputs: string[], check?: string): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: [] },
  output: { files: outputs, summary: true, ...(check ? { check } : {}) },
});
const graphOf = (nodes: GraphNode[], cap = 2): Graph => { setRunSettings({ maxAttempts: 5, parallelCap: cap }); return { name: "g", goal: "resume", version: 1, nodes, edges: [] }; };

async function setup(graph: Graph, failFirst = 0, git = false, errorText = MODEL_ERROR, onlyWhenPrompt?: RegExp) {
  flaky = flakyModels(failFirst, errorText, onlyWhenPrompt);
  dir = mkdtempSync(join(tmpdir(), "graphview-resume-"));
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${flaky.model.provider}/${flaky.model.modelId}` }, null, 2));
  if (git) {
    process.env.GV_TEST_HOST_ISOLATION = "0";
    const gitCmd = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: {
      ...process.env, GIT_AUTHOR_NAME: "Example", GIT_AUTHOR_EMAIL: "example@example.invalid",
      GIT_COMMITTER_NAME: "Example", GIT_COMMITTER_EMAIL: "example@example.invalid",
    } });
    gitCmd("init", "-qb", "main");
    gitCmd("config", "user.name", "Example");
    gitCmd("config", "user.email", "example@example.invalid");
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    gitCmd("add", "seed.txt");
    gitCmd("commit", "-q", "-m", "initial");
  }
  engine = await createEngine({ projectDir: dir, dataDir, models: flaky.models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: flaky.model });
}
const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: await res.json() as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string) => (await json(`/api/graphs/${name}`)).body.live as LiveRunState | null;
const waitDone = (name: string, ms = 30_000) => until(`run ${name} to finish`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
}, ms);

describe("classifyModelFailure", () => {
  it("recognises transient network, timeout and provider errors", () => {
    for (const s of [
      `model_error: ${CONNECT_TIMEOUT}`,
      "model_error: ECONNRESET", "model_error: ECONNREFUSED", "model_error: ENOTFOUND", "model_error: EAI_AGAIN",
      "model_error: socket hang up", "model_error: UND_ERR_SOCKET", "model_error: HTTP 429 rate limit exceeded",
      "model_error: HTTP 503 service unavailable", "model_error: overloaded_error", "model_error: temporary failure",
    ]) expect(classifyModelFailure("model_error", s)).not.toBeNull();
    expect(classifyModelFailure("model_error", CONNECT_TIMEOUT)).toBe(CONNECT_TIMEOUT);
  });
  it("rejects auth, model, context and invalid-request errors", () => {
    for (const s of [
      "model_error: invalid API key (401)", "model_error: 403 Forbidden", "model_error: model not found",
      "model_error: maximum context length exceeded", "model_error: prompt is too long", "model_error: invalid request",
    ]) expect(classifyModelFailure("model_error", s)).toBeNull();
    expect(classifyModelFailure("aborted", "the run was paused")).toBeNull();
    expect(classifyModelFailure("no_model", "faux/faux-1")).toBeNull();
  });
  it("isAuthModelFailure matches only conservative auth patterns", () => {
    for (const s of [
      "401 Unauthorized", "403 Forbidden", "invalid API key (401)", "authentication failed",
      "invalid credentials", "API key is invalid", "invalid_credential",
    ]) expect(isAuthModelFailure("model_error", s), s).toBe(true);
    for (const s of [
      "UND_ERR_SOCKET", "HTTP 429 rate limit exceeded", "model not found", "Connect Timeout Error",
      "your api key was mentioned in a prompt", "4030 widgets made",
    ]) expect(isAuthModelFailure("model_error", s), s).toBe(false);
  });
});

describe("node conversation resume", () => {
  it("first model call errors transiently, then succeeds in ONE conversation with attempt still 1", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 1);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const started = await until("node started", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "running" && v.nodes.a.conversationId ? v : null;
    });
    const id = started.nodes.a.conversationId!;
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.conversationId).toBe(id);
    expect(done.nodes.a.attempt).toBe(1);
    expect(done.nodes.a.resumes).toBe(1);
    expect(done.nodes.a.maxResumes).toBe(5);
    expect(done.nodes.a.lastModelError).toContain("UND_ERR_SOCKET");
    const items = (await engine!.items(id)).items as any[];
    expect(items.some((i) => i.kind === "user" && /previous model call failed/.test(i.text ?? ""))).toBe(true);
    expect(readFileSync(join(dir, "result.txt"), "utf8")).toBe("ok");
  }, 60_000);

  it("exhausted resumes fail the node and name the model error", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])], 1), 100);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await waitDone("g");
    expect(failed.nodes.a.status).toBe("needs-user");
    expect(failed.nodes.a.failure).toMatch(/Model error:.*UND_ERR_SOCKET/s);
    expect(failed.inbox).toMatchObject([{ kind: "raise", reason: "max-attempts" }]);
  }, 60_000);

  it("an auth model error fails terminally at attempt 1 (no resume/attempt loop) with the Settings hint", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 100, false, "401 Unauthorized: invalid API key");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await until("node terminally failed", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "failed" ? v : null;
    });
    const callsAtFail = flaky.state();
    await sleep(250); // a retry loop would happily spend attempts here
    const settled = (await view("g"))!;
    expect(settled.nodes.a.status).toBe("failed");
    expect(settled.nodes.a.attempt).toBe(1);
    expect(settled.nodes.a.resumes ?? 0).toBe(0);
    expect(settled.nodes.a.failure).toMatch(/401.*Check your API key in Settings/s);
    expect(flaky.state()).toBe(callsAtFail);
    expect(callsAtFail).toBeLessThan(5);
    expect(failed.nodes.a.status).toBe("failed");
  }, 60_000);

  it("pause then Run continues the same conversation", async () => {
    await setup(graphOf([agent("a", "BASH sleep 3; WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 0);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const id = await until("node started", async () => (await view("g"))?.nodes.a?.conversationId ?? null);
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    const paused = (await view("g"))!;
    expect(paused.status).toBe("paused");
    expect(paused.nodes.a.conversationId).toBe(id);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.conversationId).toBe(id);
    const items = (await engine!.items(id)).items as any[];
    expect(items.some((i) => i.kind === "user" && /run was paused and has resumed/i.test(i.text ?? ""))).toBe(true);
  }, 60_000);

  it("Retry resumes the conversation, Retry with fresh:true creates a new one", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT; SUBMIT", ["result.txt"], "node bad-check.js")]), 0);
    setRunSettings({ raiseAfter: 1 });
    writeFileSync(join(dir, "bad-check.js"), "process.exit(1);\n");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await waitDone("g");
    expect(failed.nodes.a.status).toBe("held");
    const id = failed.nodes.a.conversationId!;
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    await until("retry submitted", async () => (await view("g"))?.nodes.a?.checkFailures === 2 ? true : null);
    const failedAgain = (await view("g"))!;
    expect(failedAgain.nodes.a.conversationId).toBe(id);
    const items = (await engine!.items(id)).items as any[];
    expect(items.some((i) => i.kind === "user" && /The output check failed/.test(i.text ?? ""))).toBe(true);
    expect(items.filter((i) => i.kind === "user" && /Node "a" — A — of graph/.test(i.text ?? "")).length).toBeLessThanOrEqual(1); // no full first message replay

    expect((await post("/api/graphs/g/nodes/a/retry", { fresh: true })).status).toBe(200);
    writeFileSync(join(dir, "bad-check.js"), "process.exit(0);\n");
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.conversationId).not.toBe(id);
  }, 60_000);

  it("the retry route rejects a non-boolean fresh and accepts an empty body", async () => {
    await setup(graphOf([agent("a", "ASK why?; WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 0);
    expect((await post("/api/graphs/g/nodes/a/retry", { fresh: "yes" })).status).toBe(400);
    expect((await post("/api/graphs/g/nodes/a/retry", { fresh: 1 })).status).toBe(400);
    // A run must exist before a node can be retried.
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("retry route node started", async () => (await view("g"))?.nodes.a?.status === "running" ? true : null);
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    expect((await post("/api/graphs/g/nodes/a/retry", { fresh: true })).status).toBe(200);
  });

  it("run-from-here re-runs the node and its downstream only (upstream untouched)", async () => {
    const graph = graphOf([
      agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
      agent("c", "WRITE c.txt|C; SUBMIT", ["c.txt"]),
    ]);
    graph.edges = [{ from: "a", to: "b", label: "a.txt" }, { from: "b", to: "c", label: "b.txt" }];
    await setup(graph);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    for (const id of ["a", "b", "c"]) expect(done.nodes[id]).toMatchObject({ status: "done", attempt: 1 });
    const firstRunCalls = flaky.state();
    const res = await post("/api/graphs/g/nodes/b/run-from-here", {});
    expect(res.status).toBe(200);
    expect(res.body.reset).toEqual(["b", "c"]);
    const again = await waitDone("g");
    // A untouched; B re-ran as a retry (attempt 2, fresh conversation); C as invalidated downstream (attempt back to 1).
    expect(again.nodes.a).toMatchObject({ status: "done", attempt: 1, conversationId: done.nodes.a.conversationId });
    expect(again.nodes.b).toMatchObject({ status: "done", attempt: 2 });
    expect(again.nodes.b.conversationId).not.toBe(done.nodes.b.conversationId);
    expect(again.nodes.c).toMatchObject({ status: "done", attempt: 1 });
    expect(again.nodes.c.conversationId).not.toBe(done.nodes.c.conversationId);
    // Symmetric directives: re-running B+C costs exactly 2/3 of the first run's model calls — A never ran again.
    expect((flaky.state() - firstRunCalls) * 3).toBe(firstRunCalls * 2);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("A");
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("C");
  }, 60_000);

  it("run-from-here aborts the discarded node's live conversation instead of leaving it running", async () => {
    // The blocked check raises the node to held (graph attention) while its conversation is still
    // live: the model is mid-call (HANG resolves after 3s with another submit). Run-from-here must
    // abort that conversation like retryNode does, so the pending submit never lands in it.
    await setup(graphOf([
      agent("a", "WRITE a.txt|ok; SUBMIT; HANG", ["a.txt"], "git commit -m x"),
    ]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const held = await until("node held with a live conversation", async () => {
      const v = await view("g");
      return v?.status === "attention" && v.nodes.a?.status === "held" && v.nodes.a.conversationId ? v : null;
    });
    const oldId = held.nodes.a.conversationId!;
    // The re-run completes cleanly: no hang, benign check.
    const graphPath = join(dir, ".graph", "g", "graph.json");
    const graphJson = JSON.parse(readFileSync(graphPath, "utf8"));
    graphJson.nodes[0].prompt = "DIRECTIVE: WRITE a.txt|v2; SUBMIT";
    graphJson.nodes[0].output.check = "test -f a.txt";
    writeFileSync(graphPath, JSON.stringify(graphJson, null, 2));
    const res = await post("/api/graphs/g/nodes/a/run-from-here", {});
    expect(res.status).toBe(200);
    expect(res.body.reset).toEqual(["a"]);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.conversationId).not.toBe(oldId);
    await sleep(5_000); // past the 3s hang: an unaborted old conversation would submit again by now
    const oldItems = (await engine!.items(oldId)).items as any[];
    expect(oldItems.filter((i) => i.kind === "tool" && i.name === "submit_output")).toHaveLength(1);
    expect(oldItems.some((i) => i.kind === "sys" && /Run stopped: aborted/.test(i.text ?? ""))).toBe(true);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("v2");
  }, 60_000);

  it("run-from-here: 404 for unknown graph/node and 409 while the graph is running", async () => {
    await setup(graphOf([agent("a", "BASH sleep 3; WRITE result.txt|ok; SUBMIT", ["result.txt"])]));
    expect((await post("/api/graphs/g/nodes/nope/run-from-here", {})).status).toBe(404);
    expect((await post("/api/graphs/nope/nodes/a/run-from-here", {})).status).toBe(404);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("run-from-here node running", async () => (await view("g"))?.nodes.a?.status === "running" ? true : null);
    expect((await post("/api/graphs/g/nodes/a/run-from-here", {})).status).toBe(409);
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
  });

  it("run-from-here on a never-run graph behaves like Run", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]));
    const res = await post("/api/graphs/g/nodes/a/run-from-here", {});
    expect(res.status).toBe(200);
    expect(res.body.reset).toEqual([]);
    const done = await waitDone("g");
    expect(done.nodes.a).toMatchObject({ status: "done", attempt: 1 });
  }, 60_000);

  it("stop stops ONE running node (others untouched), it stays stopped until retry, and the action is logged", async () => {
    const graph = graphOf([
      agent("a", "BASH sleep 3; WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
    ]);
    graph.edges = [{ from: "a", to: "b", label: "a.txt" }];
    await setup(graph);
    expect((await post("/api/graphs/g/nodes/nope/stop", {})).status).toBe(404);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("a running", async () => (await view("g"))?.nodes.a?.status === "running" ? true : null);
    expect((await post("/api/graphs/g/nodes/a/stop", {})).status).toBe(200);
    const stopped = (await view("g"))!;
    expect(stopped.nodes.a).toMatchObject({ status: "waiting", stopped: true });
    expect(stopped.nodes.b.status).toBe("waiting");
    expect(stopped.actions).toEqual(expect.arrayContaining([expect.objectContaining({ tool: "stop_node", title: "Stopped node a" })]));
    // Not restarted by the still-running scheduler, and not stoppable twice.
    await sleep(400);
    expect((await view("g"))?.nodes.a).toMatchObject({ status: "waiting", stopped: true });
    expect((await post("/api/graphs/g/nodes/a/stop", {})).status).toBe(409);
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.b.status).toBe("done");
    expect((await post("/api/graphs/g/nodes/a/stop", {})).status).toBe(409);
    expect((await post("/api/graphs/g/nodes/a/skip", {})).status).toBe(409);
  }, 60_000);

  it("two running nodes: stopping one keeps the other running and the run stays running, until retry finishes both", async () => {
    const graph = graphOf([
      agent("a", "BASH sleep 3; WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "BASH sleep 5; WRITE b.txt|B; SUBMIT", ["b.txt"]),
    ], 2);
    await setup(graph);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("both running", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "running" && v.nodes.b?.status === "running" ? true : null;
    });
    expect((await post("/api/graphs/g/nodes/a/stop", {})).status).toBe(200);
    await sleep(500);
    const mid = (await view("g"))!;
    expect(mid.status).toBe("running");
    expect(mid.nodes.a).toMatchObject({ status: "waiting", stopped: true });
    expect(mid.nodes.b.status).toBe("running");
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.status).toBe("done");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.b.status).toBe("done");
  }, 60_000);

  it("resume run after stopping the last running node clears stopped and finishes (finding 1)", async () => {
    const graph = graphOf([
      agent("a", "BASH sleep 3; WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
    ]);
    graph.edges = [{ from: "a", to: "b", label: "a.txt" }];
    await setup(graph);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("a running", async () => (await view("g"))?.nodes.a?.status === "running" ? true : null);
    expect((await post("/api/graphs/g/nodes/a/stop", {})).status).toBe(200);
    const attention = await waitDone("g");
    expect(attention.status).toBe("attention");
    expect(attention.nodes.a).toMatchObject({ status: "waiting", stopped: true });
    // Run-level Resume (POST /run), not per-node Retry, must clear the stopped flag.
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.status).toBe("done");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.stopped).toBeFalsy();
    expect(done.nodes.b.status).toBe("done");
  }, 60_000);

  it("route-skip settle and reopen clear stopped: a stopped branch node re-routed away settles skipped unstopped, and re-routed back runs again (finding 2)", async () => {
    const cond = {
      ...agent("c", "SUBMIT_ROUTE yes", []),
      kind: "condition" as const,
      condition: { routes: [{ name: "yes", description: "take w" }, { name: "no", description: "take z" }], default: "no" },
    };
    const graph = graphOf([
      agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      cond,
      agent("w", "BASH sleep 3; WRITE w.txt|W; SUBMIT; BASH sleep 3; WRITE w.txt|W; SUBMIT", ["w.txt"]),
      agent("z", "WRITE z.txt|Z; SUBMIT", ["z.txt"]),
    ]);
    graph.edges = [
      { from: "a", to: "c", label: "a.txt" },
      { from: "c", to: "w", label: "w.txt", route: "yes" },
      { from: "c", to: "z", label: "z.txt", route: "no" },
    ];
    await setup(graph);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("w running", async () => (await view("g"))?.nodes.w?.status === "running" ? true : null);
    expect((await post("/api/graphs/g/nodes/w/stop", {})).status).toBe(200);
    expect((await view("g"))?.nodes.w).toMatchObject({ status: "waiting", stopped: true });
    // Retry the condition (fresh conversation, routed the other way): the scheduler route-skip settles w.
    flaky.setRoute("no");
    expect((await post("/api/graphs/g/nodes/c/retry", { fresh: true })).status).toBe(200);
    const skipped = await until("w route-skipped and z done", async () => {
      const v = await view("g");
      return v?.nodes.w?.status === "skipped" && v.nodes.z?.status === "done" ? v : null;
    });
    expect(skipped.nodes.w.stopped).toBeFalsy();
    expect(skipped.nodes.z.status).toBe("done");
    // Retry the condition back to w's route: reopenSkipped reopens w and it must be startable.
    flaky.setRoute("yes");
    expect((await post("/api/graphs/g/nodes/c/retry", { fresh: true })).status).toBe(200);
    const done = await waitDone("g");
    expect(done.status).toBe("done");
    expect(done.nodes.w.status).toBe("done");
    expect(done.nodes.w.stopped).toBeFalsy();
    expect(done.nodes.z.status).toBe("done");
  }, 60_000);

  it("skip skips a waiting node and propagates skipped down the branch, logged in actions", async () => {
    const graph = graphOf([
      agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "BASH sleep 3; WRITE b.txt|B; SUBMIT", ["b.txt"]),
      agent("c", "WRITE c.txt|C; SUBMIT", ["c.txt"]),
    ]);
    graph.edges = [{ from: "a", to: "b", label: "a.txt" }, { from: "b", to: "c", label: "b.txt" }];
    await setup(graph);
    expect((await post("/api/graphs/g/nodes/nope/skip", {})).status).toBe(404);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("b running", async () => (await view("g"))?.nodes.b?.status === "running" ? true : null);
    // A running node cannot be skipped (stop it first).
    expect((await post("/api/graphs/g/nodes/b/skip", {})).status).toBe(409);
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    const res = await post("/api/graphs/g/nodes/b/skip", {});
    expect(res.status).toBe(200);
    expect(res.body.skipped).toEqual(["b", "c"]);
    const v = (await view("g"))!;
    expect(v.nodes.a.status).toBe("done");
    expect(v.nodes.b).toMatchObject({ status: "skipped" });
    expect(v.nodes.b.summary).toMatch(/user skipped/);
    expect(v.nodes.c).toMatchObject({ status: "skipped" });
    expect(v.actions).toEqual(expect.arrayContaining([expect.objectContaining({ tool: "skip_node", title: "Skipped node b" })]));
    expect((await post("/api/graphs/g/nodes/b/skip", {})).status).toBe(409);
  }, 60_000);

  it("a transient milestone review error resumes in the visible conversation and delivers only once", async () => {
    const up = { ...agent("up", "WRITE a.txt|A; SUBMIT", ["a.txt"]), isolation: "host" as const };
    const m: GraphNode = { ...agent("m", "APPROVE", []), kind: "milestone" };
    const graph = graphOf([up, m]);
    graph.edges = [{ from: "up", to: "m", label: "a.txt" }];
    setRunSettings({ mergeNeedsApproval: false });
    await setup(graph, 1, true, MODEL_ERROR, /DIRECTIVE: APPROVE/);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.m).toMatchObject({ status: "done", resumes: 1, attempt: 1 });
    const items = (await engine!.items(done.nodes.m.conversationId!)).items;
    const continuation = items.findLast((i) => i.kind === "user");
    expect(continuation && "text" in continuation && continuation.text).toMatch(/previous model call failed/);
    expect(execFileSync("git", ["rev-list", "--count", "main"], { cwd: dir, encoding: "utf8" }).trim()).toBe("2");
  });

});
