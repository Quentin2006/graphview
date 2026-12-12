// Transient model-error resumes, pause/resume, manual Retry and milestone tool-filter preservation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { classifyModelFailure, classifyModelFailureKind, clearProviderCooldowns, graphReadsForTests, isAuthModelFailure, isQuotaModelFailure, jitteredDelayMs, MAX_PROVIDER_COOLDOWN_MS, MAX_QUOTA_PARK_MS, MAX_QUOTA_RESUMES, MIN_RETRY_AFTER_MS, parseRetryAfterMs, quotaCooldownMs, quotaParkLimitExceeded, resetGraphReadsForTests, resumeWaitMs, RunDoc } from "./run.ts";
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
function flakyModels(failFirst = 0, errorText: string | string[] = CONNECT_TIMEOUT, onlyWhenPrompt?: RegExp) {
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
    if (failed < failFirst && (!onlyWhenPrompt || onlyWhenPrompt.test(sys))) {
      const errors = Array.isArray(errorText) ? errorText : [errorText];
      const text = errors[failed] ?? errors[errors.length - 1];
      failed++;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: text });
    }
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
  // A second faux provider on a different id, for per-provider cooldown tests.
  const other = fauxProvider({ provider: "other-faux" });
  models.setProvider(other.provider);
  other.appendResponses(Array.from({ length: 2000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id }, otherModel: { provider: other.getModel().provider, modelId: other.getModel().id }, state: () => calls, setRoute: (route?: string) => { routeOverride = route; } };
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
  for (const k of ["GRAPHVIEW_DATA_DIR", "GV_RESUME_DELAYS_MS", "GV_TEST_HOST_ISOLATION", "GV_TEST_SUBMIT_HOLD_MS", "GV_TEST_SWITCH_HOLD_MS"]) delete process.env[k];
});

const agent = (id: string, directive: string, outputs: string[], check?: string): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: [] },
  output: { files: outputs, summary: true, ...(check ? { check } : {}) },
});
const graphOf = (nodes: GraphNode[], cap = 2): Graph => { setRunSettings({ maxAttempts: 5, parallelCap: cap }); return { name: "g", goal: "resume", version: 1, nodes, edges: [] }; };

async function setup(graph: Graph, failFirst = 0, git = false, errorText: string | string[] = MODEL_ERROR, onlyWhenPrompt?: RegExp) {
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
/** Mutate a graph's stored run doc directly (the engine does not own it while the run is paused). */
async function withRunDoc(name: string, edit: (doc: any) => void): Promise<void> {
  const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models: flaky.models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    await harness.commit(async (tx) => edit(await tx.doc(RunDoc, name, name)), BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
  }
}
/** The raw stored node record (submitted/seq are not part of the live view). */
async function storedNode(name: string, node: string): Promise<any> {
  const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models: flaky.models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    return (await harness.snapshot(RunDoc, name, BACKGROUND_CONTEXT))?.nodes[node];
  } finally {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}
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
  it("classifies quota separately from fatal and from short transients", () => {
    for (const s of [
      "insufficient quota", "insufficient_quota: billing", "quota exceeded", "quota_exhausted",
      "insufficient balance", "out of credits", "HTTP 429 insufficient quota",
      "HTTP 429 rate limit exceeded Retry-After: 30",
    ]) {
      expect(classifyModelFailureKind("model_error", s)?.kind, s).toBe("quota");
      expect(isQuotaModelFailure("model_error", s), s).toBe(true);
      expect(classifyModelFailure("model_error", s), s).toBeNull();
    }
    // A bare 429 is a short transient on the normal resume path.
    expect(classifyModelFailureKind("model_error", "HTTP 429 rate limit exceeded")).toEqual({ kind: "transient", text: "HTTP 429 rate limit exceeded" });
    // Quota/credit exhaustion wins over the fatal check (providers wrap it in 401/403/invalid-request).
    for (const s of ["401 insufficient quota", "403 insufficient_quota", "invalid request: insufficient credits"]) {
      expect(classifyModelFailureKind("model_error", s)?.kind, s).toBe("quota");
      expect(isQuotaModelFailure("model_error", s), s).toBe(true);
    }
    // Pure auth/context/model errors stay fatal.
    for (const s of ["401 Unauthorized: invalid API key", "maximum context length exceeded", "invalid request: prompt too long", "model not found"]) {
      expect(classifyModelFailureKind("model_error", s), s).toBeNull();
      expect(isQuotaModelFailure("model_error", s), s).toBe(false);
    }
  });
  it("parseRetryAfterMs reads seconds and HTTP-dates and caps at the maximum", () => {
    expect(parseRetryAfterMs("HTTP 429 Retry-After: 120")).toBe(120_000);
    expect(parseRetryAfterMs("retry_after=45")).toBe(45_000);
    expect(parseRetryAfterMs("retry after 2m")).toBe(120_000);
    const now = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT");
    expect(parseRetryAfterMs(`Retry-After: ${new Date(now + 90_000).toUTCString()}`, now)).toBe(90_000);
    expect(parseRetryAfterMs("Retry-After: 999999")).toBe(MAX_PROVIDER_COOLDOWN_MS);
    // Zero or past Retry-After clamps to the minimum instead of tight-looping / scheduling in the past.
    expect(parseRetryAfterMs("Retry-After: 0")).toBe(MIN_RETRY_AFTER_MS);
    expect(parseRetryAfterMs("retry_after=0s")).toBe(MIN_RETRY_AFTER_MS);
    expect(parseRetryAfterMs(`Retry-After: ${new Date(now - 90_000).toUTCString()}`, now)).toBe(MIN_RETRY_AFTER_MS);
    expect(quotaCooldownMs(0, "HTTP 429 Retry-After: 0", () => 0)).toBe(MIN_RETRY_AFTER_MS);
    expect(parseRetryAfterMs("no retry hint here")).toBeNull();
    expect(parseRetryAfterMs(undefined)).toBeNull();
  });
  it("jitteredDelayMs and quotaCooldownMs stay bounded and escalate", () => {
    expect(jitteredDelayMs(1000, () => 0)).toBe(1000);
    expect(jitteredDelayMs(1000, () => 1)).toBe(1250);
    expect(jitteredDelayMs(1000, () => 0.5)).toBe(1125);
    expect(jitteredDelayMs(0, () => 1)).toBe(0);
    // Retry-After wins verbatim over the escalating base.
    expect(quotaCooldownMs(3, "HTTP 429 Retry-After: 7", () => 1)).toBe(7000);
    // Test delays are [10,10,10,10,10]: base is the last delay, doubling per consecutive quota failure,
    // never below the minimum (a tiny or configured-zero delay must not tight-loop).
    expect(quotaCooldownMs(0, "insufficient quota", () => 0)).toBe(MIN_RETRY_AFTER_MS);
    expect(quotaCooldownMs(1, "insufficient quota", () => 0)).toBe(MIN_RETRY_AFTER_MS);
    expect(quotaCooldownMs(9, "insufficient quota", () => 0)).toBe(MIN_RETRY_AFTER_MS);
    for (let i = 0; i < 50; i++) {
      const d = quotaCooldownMs(2, "quota exceeded");
      expect(d).toBeGreaterThanOrEqual(MIN_RETRY_AFTER_MS);
      expect(d).toBeLessThanOrEqual(MIN_RETRY_AFTER_MS + 10);
    }
    // A user-configured zero delay is floored too, for both the quota and the transient path.
    process.env.GV_RESUME_DELAYS_MS = "[0]";
    expect(quotaCooldownMs(0, "insufficient quota", () => 0)).toBe(MIN_RETRY_AFTER_MS);
    expect(resumeWaitMs(0, null, () => 0)).toBe(MIN_RETRY_AFTER_MS);
    expect(resumeWaitMs(0, 0)).toBe(MIN_RETRY_AFTER_MS);
    expect(resumeWaitMs(0, 5_000)).toBe(5_000);
  });
  it("quota parking is bounded in parks and parked time, never in time spent working", () => {
    expect(quotaParkLimitExceeded(0, 0)).toBe(false);
    expect(quotaParkLimitExceeded(MAX_QUOTA_RESUMES - 1, 0)).toBe(false);
    expect(quotaParkLimitExceeded(MAX_QUOTA_RESUMES, 0)).toBe(true);
    expect(quotaParkLimitExceeded(1, MAX_QUOTA_PARK_MS)).toBe(true);
    expect(quotaParkLimitExceeded(1, MAX_QUOTA_PARK_MS - 1)).toBe(false);
    // Only parked time accumulates: a node that parked briefly and then worked for hours is not over the bound.
    expect(quotaParkLimitExceeded(1, 60_000)).toBe(false);
    expect(MAX_QUOTA_RESUMES).toBeGreaterThan(0);
    expect(MAX_QUOTA_PARK_MS).toBeGreaterThan(0);
  });
  it("clearProviderCooldowns removes only the given providers", () => {
    const cooldowns = { "p/a": "x", "q/b": "y" };
    expect(clearProviderCooldowns(cooldowns, ["p/a"])).toEqual({ "q/b": "y" });
    expect(clearProviderCooldowns(cooldowns, [null, undefined, ""])).toEqual(cooldowns);
    expect(clearProviderCooldowns(cooldowns, ["p/a", "q/b"])).toEqual({});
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
    // The resume succeeded, so the transient error must not linger for a later failure card.
    expect(done.nodes.a.lastModelError).toBeUndefined();
    const items = (await engine!.items(id)).items as any[];
    expect(items.some((i) => i.kind === "user" && /previous model call failed/.test(i.text ?? ""))).toBe(true);
    expect(readFileSync(join(dir, "result.txt"), "utf8")).toBe("ok");
  }, 60_000);

  it("a resume storm reads graph.json once per submitResumes call, not once per resuming node", async () => {
    const width = 40;
    flaky = flakyModels(0);
    const nodes = Array.from({ length: width }, (_, i) => agent(`n${i}`, "SUBMIT", []));
    const graph = graphOf(nodes, width);
    setRunSettings({ maxAttempts: 1, parallelCap: width });
    dir = mkdtempSync(join(tmpdir(), "graphview-resume-"));
    mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
    writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${flaky.model.provider}/${flaky.model.modelId}` }, null, 2));
    // Seed a running doc whose due resumes all point at a conversation that no longer exists: submitResumes
    // handles every one of them in one pass, without starting or submitting any node.
    const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
    const harness = await Harness.open(storage, { models: flaky.models, registry: createRegistry() }, BACKGROUND_CONTEXT);
    try {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(RunDoc, graph.name, graph.name) as any;
        doc.status = "running";
        doc.runTaskId = null;
        doc.nodes = Object.fromEntries(nodes.map((n) => [n.id, {
          kind: "agent", status: "running", seq: 1, conversationId: 999_999, attempt: 1, maxAttempts: 1,
          resumeAt: new Date(Date.now() - 1_000).toISOString(),
        }]));
      }, BACKGROUND_CONTEXT);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
      await storage.close(BACKGROUND_CONTEXT).catch(() => {});
    }
    resetGraphReadsForTests();
    engine = await createEngine({ projectDir: dir, dataDir, models: flaky.models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: flaky.model });
    await until("all dead resumes settled", async () => {
      const v = await view(graph.name);
      return v && Object.values(v.nodes).every((n) => n.status !== "running") ? v : null;
    }, 60_000);
    // Each due resume used to re-read and re-parse graph.json; one pass now shares a single read.
    expect(graphReadsForTests()).toBeLessThan(width / 2);
  }, 120_000);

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

  it("A3: a retryable provider error switches to the next fallback model, records it, and completes", async () => {
    const probe = flakyModels(0);
    const primary = `${probe.model.provider}/${probe.model.modelId}`;
    const fallback = `${probe.otherModel.provider}/${probe.otherModel.modelId}`;
    const node = agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"]);
    node.model = [primary, fallback];
    await setup(graphOf([node]), 1, false, MODEL_ERROR);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.attempt).toBe(1);
    expect(done.nodes.a.resumes ?? 0).toBe(0); // a switch spends no resume budget
    expect(done.nodes.a.model).toBe(fallback);
    expect(done.nodes.a.modelSwitches).toHaveLength(1);
    expect(done.nodes.a.modelSwitches![0]).toMatchObject({ from: primary, to: fallback });
    expect(done.nodes.a.modelSwitches![0]!.reason).toContain(MODEL_ERROR);
    expect(Number.isFinite(Date.parse(done.nodes.a.modelSwitches![0]!.at))).toBe(true);
    // The switch is on the persisted node record, not just the live view.
    const stored = await storedNode("g", "a");
    expect(stored.modelSwitches).toHaveLength(1);
    expect(stored.modelSwitches[0]).toMatchObject({ from: primary, to: fallback });
    expect(readFileSync(join(dir, "result.txt"), "utf8")).toBe("ok");
  }, 60_000);

  it("A3: a non-retryable auth error does not switch models", async () => {
    const probe = flakyModels(0);
    const primary = `${probe.model.provider}/${probe.model.modelId}`;
    const fallback = `${probe.otherModel.provider}/${probe.otherModel.modelId}`;
    const node = agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"]);
    node.model = [primary, fallback];
    await setup(graphOf([node]), 100, false, "401 Unauthorized: invalid API key");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("node terminally failed", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "failed" ? v : null;
    });
    const settled = (await view("g"))!;
    expect(settled.nodes.a.modelSwitches).toBeUndefined();
    expect(settled.nodes.a.model).toBe(primary);
    const stored = await storedNode("g", "a");
    expect(stored.modelSwitches ?? []).toEqual([]);
  }, 60_000);

  const chainSetup = async (directive = "WRITE result.txt|ok; BASH sleep 3; SUBMIT") => {
    const probe = flakyModels(0);
    const primary = `${probe.model.provider}/${probe.model.modelId}`;
    const fallback = `${probe.otherModel.provider}/${probe.otherModel.modelId}`;
    const node = agent("a", directive, ["result.txt"]);
    node.model = [primary, fallback];
    await setup(graphOf([node]), 1, false, MODEL_ERROR);
    return { primary, fallback };
  };
  const untilSwitched = () => until("fallback switch recorded", async () => {
    const v = await view("g");
    return v?.nodes.a?.modelSwitches?.length === 1 && v.nodes.a.conversationId ? v : null;
  });

  it("A3: pause/Run after a fallback switch keeps the conversation and its switched model", async () => {
    const { fallback } = await chainSetup();
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const switched = await untilSwitched();
    const id = switched.nodes.a.conversationId!;
    expect(switched.nodes.a.model).toBe(fallback);
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    const paused = await storedNode("g", "a");
    expect(paused.conversationId).toBe(id);
    expect(paused.modelChainIndex).toBe(1);
    expect(paused.conversationModel).toBe(fallback);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.conversationId).toBe(id); // not discarded for a fresh primary conversation
    expect(done.nodes.a.model).toBe(fallback);
    expect(done.nodes.a.modelSwitches).toHaveLength(1);
    expect(done.nodes.a.attempt).toBe(1);
  }, 60_000);

  it("A3: Retry after a fallback switch continues the same conversation on the switched model", async () => {
    const { fallback } = await chainSetup();
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const switched = await untilSwitched();
    const id = switched.nodes.a.conversationId!;
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    const retried = await storedNode("g", "a");
    expect(retried.conversationId).toBe(id);
    expect(retried.modelChainIndex).toBe(1);
    expect(retried.conversationModel).toBe(fallback);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.conversationId).toBe(id);
    expect(done.nodes.a.model).toBe(fallback);
    expect(done.nodes.a.modelSwitches).toHaveLength(1);
  }, 60_000);

  it("A3: the per-provider breaker keys a kept conversation on its switched model, not the chain primary", async () => {
    const { fallback } = await chainSetup();
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const switched = await untilSwitched();
    const id = switched.nodes.a.conversationId!;
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    // The kept conversation now runs on the fallback; cool the fallback provider down.
    // (Pause clears cooldowns, so inject this one directly into the paused run doc,
    // with no engine owning the doc, then reopen the engine.)
    await engine!.close();
    await withRunDoc("g", (doc: any) => {
      doc.providerCooldowns = { [fallback]: new Date(Date.now() + 30_000).toISOString() };
    });
    engine = await createEngine({ projectDir: dir, dataDir, models: flaky.models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: flaky.model });
    expect((await view("g"))!.providerCooldowns).toEqual({ [fallback]: expect.any(String) });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await sleep(2_000); // a breaker keyed on the primary would have started the node by now
    const held = (await view("g"))!;
    expect(held.nodes.a.status).toBe("waiting");
    expect(held.nodes.a.conversationId).toBe(id);
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200); // pause drops the cooldown
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.conversationId).toBe(id);
    expect(done.nodes.a.model).toBe(fallback);
  }, 60_000);

  it("A3: a Pause between the switch commit and configure rolls the switch back off the record", async () => {
    process.env.GV_TEST_SWITCH_HOLD_MS = "3000";
    const { primary, fallback } = await chainSetup("WRITE result.txt|ok; SUBMIT");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const switched = await untilSwitched();
    const id = switched.nodes.a.conversationId!;
    expect(switched.nodes.a.model).toBe(fallback);
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    await sleep(3_500); // past the hold: configure is skipped and the commit is rolled back
    const rolled = await storedNode("g", "a");
    expect(rolled.conversationId).toBe(id);
    expect(rolled.modelChainIndex).toBe(0);
    expect(rolled.conversationModel).toBe(primary);
    expect(rolled.modelSwitches ?? []).toEqual([]);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.conversationId).toBe(id);
    expect(done.nodes.a.model).toBe(primary);
    expect(done.nodes.a.modelSwitches ?? []).toEqual([]);
    expect(readFileSync(join(dir, "result.txt"), "utf8")).toBe("ok");
  }, 60_000);

  it("a recovered transient error is not shown on a later terminal failure", async () => {
    // First call: transient (parked for a resume). Second call: auth failure, which fails the node
    // terminally. The failure card must not also show the stale ECONNRESET-style error.
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 2, false,
      [MODEL_ERROR, "401 Unauthorized: invalid API key"]);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await until("node terminally failed", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "failed" ? v : null;
    });
    expect(failed.nodes.a.failure).toMatch(/401.*Check your API key in Settings/s);
    expect(failed.nodes.a.lastModelError).toBeUndefined();
  }, 60_000);

  it("a Pause that lands during a due resume does not mark the paused node submitted", async () => {
    vi.stubEnv("GV_TEST_SUBMIT_HOLD_MS", "1500");
    // One transient failure arms a resume; HANG keeps the resumed attempt running through the hold.
    await setup(graphOf([agent("a", "HANG; WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 1);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    // The resume was admitted: the pre-submit commit cleared resumeAt and the submit is in flight.
    await until("resume admitted", async () => {
      const n = (await view("g"))?.nodes.a;
      return n?.lastModelError && !n.resumeAt ? true : undefined;
    });
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    const paused = (await view("g"))!;
    expect(paused.status).toBe("paused");
    expect(paused.nodes.a.status).toBe("waiting");
    await sleep(2_000); // past the hold: the post-submit commit has landed
    const rec = await storedNode("g", "a");
    expect(rec.status).toBe("waiting");
    expect(rec.submitted).toBe(false);
  }, 60_000);

  it("quota errors park without burning attempts or resumes, then succeed in the same conversation", async () => {
    // 3 quota failures (below the park bound) would exhaust attempts (5) and resumes (5) under the old path.
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 3, false, "insufficient_quota: quota exceeded");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g", 60_000);
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.attempt).toBe(1);
    expect(done.nodes.a.resumes ?? 0).toBe(0);
    expect(done.nodes.a.quotaResumes).toBe(3);
    expect(readFileSync(join(dir, "result.txt"), "utf8")).toBe("ok");
  }, 60_000);

  it("Retry-After is honored for a rate-limit failure (long park, attempt untouched)", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 1, false, "HTTP 429 insufficient_quota Retry-After: 1");
    const t0 = Date.now();
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const parked = await until("node parked on cooldown", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "running" && v.nodes.a.resumeAt && Date.parse(v.nodes.a.resumeAt) > Date.now() ? v : null;
    });
    expect(Date.parse(parked.nodes.a.resumeAt!) - t0).toBeGreaterThanOrEqual(900);
    expect(parked.nodes.a.attempt).toBe(1);
    expect(Object.keys(parked.providerCooldowns ?? {})).toEqual([`${flaky.model.provider}/${flaky.model.modelId}`]);
    const done = await waitDone("g");
    expect(done.nodes.a).toMatchObject({ status: "done", attempt: 1 });
    expect(done.nodes.a.resumes ?? 0).toBe(0);
    expect(done.nodes.a.quotaResumes).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("a bare 429 still uses the normal short resume path", async () => {
    // More failures than the harness's internal retries, so some settle as transient resumes.
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 6, false, "HTTP 429 rate limit exceeded");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.attempt).toBe(1);
    expect(done.nodes.a.resumes ?? 0).toBeGreaterThanOrEqual(1);
    expect(done.nodes.a.quotaResumes ?? 0).toBe(0);
  }, 60_000);

  it("other providers keep running while one provider cools down", async () => {
    const a = agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]);
    const c = agent("c", "WRITE c.txt|C; SUBMIT", ["c.txt"]);
    const b = { ...agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]), model: "other-faux/faux-1" };
    const graph = graphOf([a, c, b]);
    graph.edges = [{ from: "c", to: "b", label: "c.txt" }];
    await setup(graph, 1, false, "HTTP 429 insufficient_quota Retry-After: 3", /WRITE a\.txt/);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    // B (other provider) completes while A is still parked on its provider's cooldown.
    const both = await until("other provider done while quota node parked", async () => {
      const v = await view("g");
      return v?.nodes.b?.status === "done" && v.nodes.a?.status === "running" && v.nodes.a.resumeAt && Date.parse(v.nodes.a.resumeAt) > Date.now() ? v : null;
    }, 30_000);
    expect(both.nodes.a.attempt).toBe(1);
    expect(Object.keys(both.providerCooldowns ?? {})).toEqual([`${flaky.model.provider}/${flaky.model.modelId}`]);
    const done = await waitDone("g");
    expect(done.nodes.a).toMatchObject({ status: "done", attempt: 1 });
    expect(done.nodes.b).toMatchObject({ status: "done", attempt: 1 });
  }, 60_000);

  it("quota parking stops at the bound and falls back to the normal failure path", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 100, false, "insufficient_quota: quota exceeded");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await until("quota-bound failure", async () => {
      const v = await view("g");
      return v && ["needs-user", "failed"].includes(v.nodes.a?.status ?? "") ? v : null;
    }, 60_000);
    expect(JSON.stringify(failed)).toMatch(/stopped parking/);
    // Parking never silently succeeds, and the bound message survives to the user.
    expect(failed.nodes.a.status).not.toBe("done");
  }, 60_000);

  it("a quota-parked node releases its parallel slot to a healthy provider (cap 1)", async () => {
    const a = agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]);
    const b = { ...agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]), model: "other-faux/faux-1" };
    await setup(graphOf([a, b], 1), 1, false, "HTTP 429 insufficient_quota Retry-After: 3", /WRITE a\.txt/);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    // With cap 1, B can only finish now if parked A no longer holds the slot.
    const both = await until("B done while A parked occupying no slot", async () => {
      const v = await view("g");
      return v?.nodes.b?.status === "done" && v.nodes.a?.status === "running" && v.nodes.a.quotaParked && v.nodes.a.resumeAt && Date.parse(v.nodes.a.resumeAt) > Date.now() ? v : null;
    }, 30_000);
    expect(both.nodes.a.attempt).toBe(1);
    const done = await waitDone("g");
    expect(done.nodes.a).toMatchObject({ status: "done", attempt: 1 });
    expect(done.nodes.b).toMatchObject({ status: "done", attempt: 1 });
  }, 60_000);

  it("a due quota resume waits for a free slot instead of running beside the healthy node (cap 1)", async () => {
    const a = agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]);
    const b = { ...agent("b", "ASK waiting; WRITE b.txt|B; SUBMIT", ["b.txt"]), model: "other-faux/faux-1" };
    await setup(graphOf([a, b], 1), 1, false, "HTTP 429 insufficient_quota Retry-After: 1", /WRITE a\.txt/);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    // B holds the only slot (parked on a question) while A's cooldown runs out.
    const asked = await until("B parked on a question while A cools down", async () => {
      const v = await view("g");
      const q = v?.inbox.find((i) => i.node === "b" && i.kind === "question" && !i.resolved);
      return q && v?.nodes.a?.resumeAt && v.nodes.b?.status === "running" ? { v, q } : null;
    });
    await until("A's cooldown is due", async () => {
      const v = await view("g");
      return v?.nodes.a?.resumeAt && Date.parse(v.nodes.a.resumeAt) <= Date.now() ? true : null;
    });
    await sleep(500); // a submit that ignored the cap would have finished A by now
    const mid = (await view("g"))!;
    expect(mid.nodes.b.status).toBe("running");
    expect(mid.nodes.a.status).not.toBe("done");
    expect(await engine!.run.answerQuestion("g", "b", asked.q.taskId!, "go")).toBe(true);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.b.status).toBe("done");
  }, 60_000);

  it("manual Retry clears a stale provider cooldown and a parked node can be retried", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 1, false, "HTTP 429 insufficient_quota Retry-After: 30");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const parked = await until("node parked on long cooldown", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "running" && v.nodes.a.quotaParked && v.nodes.a.resumeAt && Date.parse(v.nodes.a.resumeAt) > Date.now() + 10_000 ? v : null;
    });
    expect(Object.keys(parked.providerCooldowns ?? {})).toEqual([`${flaky.model.provider}/${flaky.model.modelId}`]);
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    // The 30s cooldown is gone: the node retries now and finishes well before it would have expired.
    const done = await waitDone("g", 20_000);
    expect(done.nodes.a.status).toBe("done");
    expect(done.providerCooldowns ?? {}).toEqual({});
  }, 60_000);

  it("pause drops provider cooldowns so Run continues before the parked cooldown expires", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 1, false, "HTTP 429 insufficient_quota Retry-After: 30");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const parked = await until("node parked on long cooldown", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "running" && v.nodes.a.quotaParked && v.nodes.a.resumeAt && Date.parse(v.nodes.a.resumeAt) > Date.now() + 10_000 ? v : null;
    });
    expect(Object.keys(parked.providerCooldowns ?? {})).toEqual([`${flaky.model.provider}/${flaky.model.modelId}`]);
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    expect((await view("g"))!.providerCooldowns ?? {}).toEqual({});
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    // The 30s cooldown is gone: the run continues now instead of waiting it out.
    const done = await waitDone("g", 20_000);
    expect(done.nodes.a.status).toBe("done");
    expect(done.providerCooldowns ?? {}).toEqual({});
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

  it("pause then Run keeps the spec fingerprint the conversation was started with", async () => {
    await setup(graphOf([agent("a", "BASH sleep 3; WRITE result.txt|ok; SUBMIT", ["result.txt"])]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const started = await until("node started with a spec fingerprint", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "running" && v.nodes.a.specFp ? v : null;
    });
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    expect((await view("g"))?.nodes.a?.specFp).toBe(started.nodes.a.specFp);
    // The graph changes while paused, but the conversation (and its resolved instructions) does not.
    const graphPath = join(dir, ".graph", "g", "graph.json");
    const graphJson = JSON.parse(readFileSync(graphPath, "utf8"));
    graphJson.nodes[0].prompt = "DIRECTIVE: WRITE result.txt|changed; SUBMIT";
    writeFileSync(graphPath, JSON.stringify(graphJson, null, 2));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.specFp).toBe(started.nodes.a.specFp);
  }, 60_000);

  it("an automatic retry that continues the conversation keeps its spec fingerprint", async () => {
    // The node writes and then ends its turn without submitting: recordFailure retries it in the SAME conversation.
    await setup(graphOf([agent("a", "BASH sleep 1; WRITE result.txt|ok", ["result.txt"])]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const started = await until("node started with a spec fingerprint", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "running" && v.nodes.a.specFp ? v : null;
    });
    const firstFp = started.nodes.a.specFp;
    // Edit the graph while the first attempt still runs: the conversation keeps the prompt it was created with,
    // so re-fingerprinting the retry would record a graph that conversation never saw.
    const graphPath = join(dir, ".graph", "g", "graph.json");
    const graphJson = JSON.parse(readFileSync(graphPath, "utf8"));
    graphJson.nodes[0].prompt = "DIRECTIVE: BASH sleep 1; WRITE result.txt|ok; ASK parked?; SUBMIT";
    writeFileSync(graphPath, JSON.stringify(graphJson, null, 2));
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("needs-user");
    expect(done.nodes.a.specFp).toBe(firstFp);
  }, 60_000);

  it("a start clears an invalidated node's stale reasons through clearProvenance", async () => {
    await setup(graphOf([agent("a", "BASH sleep 2; WRITE result.txt|ok; SUBMIT", ["result.txt"])]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("node started", async () => (await view("g"))?.nodes.a?.status === "running" ? true : null);
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    // Seed while no engine owns the doc: an invalidated record from a downstream re-run.
    await engine!.close();
    await withRunDoc("g", (doc) => {
      doc.nodes.a.invalidated = true;
      doc.nodes.a.staleReasons = ["upstream"];
      doc.nodes.a.materialization = { fpVersion: 1, specFp: "old", inputFp: "old", outputFp: "old", commit: "c", tree: "t", outputBlobs: [], attempt: 1, route: null, routeReason: null, containerFp: null, recordedAt: "now" };
    });
    engine = await createEngine({ projectDir: dir, dataDir, models: flaky.models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: flaky.model });
    expect((await view("g"))?.nodes.a?.staleReasons).toEqual(["upstream"]);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    // Starting clears the previous pass's invalidation asynchronously (after the running status commits),
    // so wait for the cleared view instead of sampling it the instant the node is first seen running.
    const started = await until("node started again with cleared invalidation", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "running" && v.nodes.a.staleReasons === undefined ? v : null;
    });
    expect(started.nodes.a.staleReasons).toBeUndefined();
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.staleReasons).toBeUndefined();
  }, 60_000);

  it("Retry clears the previous attempt's fingerprints", async () => {
    await setup(graphOf([agent("a", "BASH sleep 3; WRITE result.txt|ok; SUBMIT", ["result.txt"])]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const started = await until("node started with a spec fingerprint", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "running" && v.nodes.a.specFp ? v : null;
    });
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    expect((await view("g"))?.nodes.a?.specFp).toBe(started.nodes.a.specFp);
    // The graph stays paused, so the cleared record is observable before the next attempt starts.
    expect((await post("/api/graphs/g/nodes/a/retry")).status).toBe(200);
    const retried = (await view("g"))!;
    expect(retried.nodes.a.status).toBe("waiting");
    expect(retried.nodes.a.specFp).toBeUndefined();
    expect(retried.nodes.a.inputFp).toBeUndefined();
    expect(retried.nodes.a.outputFp).toBeUndefined();
  }, 60_000);

  it("a resumed node whose model is unavailable fails instead of submitting into the abandoned conversation", async () => {
    await setup(graphOf([agent("a", "BASH sleep 3; WRITE result.txt|ok; SUBMIT", ["result.txt"])]), 0);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const started = await until("node started", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "running" && v.nodes.a.conversationId ? v : null;
    });
    const oldId = started.nodes.a.conversationId!;
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    // The model disappears while the node is paused: resuming must fail the node, not run a turn
    // in the conversation the resume just abandoned.
    const graphPath = join(dir, ".graph", "g", "graph.json");
    const graphJson = JSON.parse(readFileSync(graphPath, "utf8"));
    graphJson.defaultModel = `${flaky.model.provider}/removed-model`;
    writeFileSync(graphPath, JSON.stringify(graphJson, null, 2));
    const userItems = async () => ((await engine!.items(oldId)).items as any[]).filter((i) => i.kind === "user").length;
    const before = await userItems();
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await until("node failed on the unavailable model", async () => {
      const v = await view("g");
      return v?.nodes.a?.status === "failed" ? v : null;
    });
    expect(failed.nodes.a.failure).toMatch(/cannot start.*not available/s);
    await sleep(250);
    expect(await userItems()).toBe(before);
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
