import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createApp } from "./app.ts";
import { FileCredentialStore } from "./engine/credentials.ts";
import { createGraphviewModels } from "./engine/models.ts";
import { endpointModels } from "./engine/providers.ts";
import { GlobalScheduler } from "./engine/scheduler.ts";
import { parseSettings, runSettings } from "./engine/settings.ts";
import { defaultRunSettings, type RunSettings } from "../shared/settings.ts";
import { setRuntimeProbe } from "./engine/runtimes.ts";
import { RUNTIME_IDS } from "../shared/runtime.ts";
import type {
  CustomEndpoint, LoginState, ModelOption, ProbeResult, ProviderStatus, SettingsView, TestResult,
} from "../shared/settings.ts";

let configDir: string;
let projectDir: string;
let built: ReturnType<typeof createGraphviewModels>;
let app: ReturnType<typeof createApp>;
let gateways: Map<string, (input: string | URL | Request, init?: RequestInit) => Promise<Response>>;
let gatewayId = 0;

const AMBIENT = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY",
  "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "OPENCODE_API_KEY", "COPILOT_GITHUB_TOKEN",
];
const SECRET = "sk-test-SECRET-0123456789";

const mount = (extra: Record<string, unknown> = {}) => {
  app = createApp({ projectDir, settings: { models: built.models, store: built.store, settings: built.settings, ...extra } });
};

beforeEach(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), "graphview-sapi-")));
  projectDir = realpathSync(mkdtempSync(join(tmpdir(), "graphview-sapi-proj-")));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  for (const name of AMBIENT) vi.stubEnv(name, "");
  gateways = new Map();
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const gateway = gateways.get(url.origin);
    if (!gateway) throw new Error("network forbidden");
    return gateway(input, init);
  }));
  built = createGraphviewModels(new FileCredentialStore());
  mount();
});
afterEach(async () => {
  await app.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  rmSync(configDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

const call = async <T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T; text: string }> => {
  const res = await app.request(`/api${path}`, {
    method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (() => { try { return JSON.parse(text) as T; } catch { return null as T; } })(), text };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, what: string): Promise<T> {
  for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await sleep(10); }
  throw new Error(`timeout: ${what}`);
}

/** A fetch-only OpenAI-compatible gateway; tests never open network sockets. */
async function fakeGateway(handler: (_req: unknown, res: { statusCode: number; setHeader(name: string, value: string): void; write(text: string): void; end(text?: string): void }, body: string) => void) {
  const requests: { url: string; auth?: string; body: string }[] = [];
  const origin = `http://gateway-${++gatewayId}.test`;
  gateways.set(origin, async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const body = req.body ? await req.text() : "";
    requests.push({ url: url.pathname + url.search, auth: req.headers.get("authorization") ?? undefined, body });
    return new Promise<Response>((resolve, reject) => {
      const headers = new Headers();
      let text = "";
      const res = {
        statusCode: 200,
        setHeader: (name: string, value: string) => headers.set(name, value),
        write: (chunk: string) => { text += chunk; },
        end: (chunk = "") => resolve(new Response(text + chunk, { status: res.statusCode, headers })),
      };
      req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
      // Listen on the caller's signal too: dependent-signal propagation can be lost in the worker.
      const srcSignal = init?.signal;
      srcSignal?.addEventListener("abort", () => reject(srcSignal.reason), { once: true });
      if (req.signal.aborted) reject(req.signal.reason);
      else handler(undefined, res, body);
    });
  });
  return { baseUrl: `${origin}/v1`, requests };
}

const endpointBody = (over: Record<string, unknown> = {}) => ({
  name: "My Gateway", baseUrl: "http://127.0.0.1:9/v1", models: [{ id: "free-model", name: "Free Model", reasoning: true }, { id: "other" }], ...over,
});

describe("settings + models with nothing configured", () => {
  it("serves aggregate scheduler counts", async () => {
    const scheduler = new GlobalScheduler();
    scheduler.tryAcquire({ projectId: "project", graph: "graph", nodeId: "node", seq: 1 }, { globalParallelCap: 200, parallelCap: 2 });
    mount({ scheduler });
    expect(await call("GET", "/scheduler")).toMatchObject({
      status: 200,
      body: { enabled: false, running: 1, globalParallelCap: 200, graphs: 1 },
    });
  });

  it("serves GET /settings, /models, /providers so the user can open Settings and log in", async () => {
    const s = await call<SettingsView>("GET", "/settings");
    expect(s.status).toBe(200);
    expect(s.body).toEqual({
      architectModel: null, defaultNodeModel: null, titleModel: null, subagentModel: null, verifyModel: null,
      modelsRefreshedAt: null,
      prBackend: "auto", hostReview: "ask", defaultNodeRuntime: "pi", workers: [], run: defaultRunSettings(),
      podmanAvailable: expect.any(Boolean),
      effective: { architectModel: null, defaultNodeModel: null, titleModel: null, subagentModel: null, verifyModel: null }, ready: false, customEndpoints: [],
    });
    expect((await call<ModelOption[]>("GET", "/models")).body).toEqual([]);
    const providers = (await call<ProviderStatus[]>("GET", "/providers")).body;
    expect(providers.map((p) => [p.id, p.configured])).toEqual([["anthropic", false], ["openai", false], ["openai-codex", false], ["opencode-go", false], ["opencode", false], ["github-copilot", false]]);
    const by = Object.fromEntries(providers.map((p) => [p.id, p]));
    expect(by.anthropic).toMatchObject({ supportsOAuth: true, supportsApiKey: true, subscription: true });
    expect(by.openai).toMatchObject({ supportsApiKey: true });
    expect(by["openai-codex"]).toMatchObject({ supportsOAuth: true, supportsApiKey: false, subscription: true });
    expect(by["opencode-go"]).toMatchObject({ configured: false, supportsApiKey: true, supportsOAuth: false });
    expect(by.opencode).toMatchObject({ configured: false, supportsApiKey: true, supportsOAuth: false });
    expect(by["github-copilot"]).toMatchObject({ name: "GitHub Copilot", configured: false, supportsOAuth: true, subscription: true });
  }, 20_000);

  it("creating a graph fails with a clear message, nothing else does", async () => {
    const fake = { createArchitect: async () => 1, sendMessage: async () => {}, hasConversation: async () => true, run: { runView: async () => null } };
    app = createApp({ projectDir, engine: fake as never, settings: { models: built.models, store: built.store, settings: built.settings } });
    const res = await call("POST", "/graphs", { name: "g", goal: "Build it" });
    expect(res.status).toBe(503);
    expect(res.body.errors[0]).toContain("no model configured: open Settings");
    expect((await call("GET", "/graphs")).status).toBe(200);
  });

  it("a graph can be created once a model resolves (settings win over the static defaultModel)", async () => {
    const created: unknown[] = [];
    const fake = {
      createArchitect: async (o: unknown) => { created.push(o); return 1; }, sendMessage: async () => {}, hasConversation: async () => true,
      run: { runView: async () => null },
    };
    await built.settings.addEndpoint({ name: "Gw", baseUrl: "http://127.0.0.1:9/v1", keyless: true, models: [{ id: "m1" }] });
    app = createApp({
      projectDir, engine: fake as never, defaultModel: { provider: "faux", modelId: "m" },
      settings: { models: built.models, store: built.store, settings: built.settings },
    });
    const res = await call("POST", "/graphs", { name: "g", goal: "Build it" });
    expect(res.status).toBe(201);
    expect(res.body.model).toBe("gw/m1");
  });

  it("the routes are not mounted when no settings are given", async () => {
    app = createApp({ projectDir });
    expect((await call("GET", "/settings")).status).toBe(404);
  });
});

describe("isolation settings and Podman status", () => {
  it("round-trips prBackend and validates it; the removed review settings are ignored", async () => {
    const updated = await call<SettingsView>("PUT", "/settings", { prBackend: "local", reviewRounds: 5, reviewModel: "x/y" });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ prBackend: "local" });
    expect(updated.body).not.toHaveProperty("reviewRounds");
    expect(updated.body).not.toHaveProperty("reviewModel");
    expect((await call("PUT", "/settings", { prBackend: "nope" })).status).toBe(400);
    expect((await call<SettingsView>("GET", "/settings")).body).toMatchObject({ prBackend: "local" });
  });

  it("round-trips hostReview, defaults it to ask and rejects other values", async () => {
    expect((await call<SettingsView>("GET", "/settings")).body).toMatchObject({ hostReview: "ask" });
    const updated = await call<SettingsView>("PUT", "/settings", { hostReview: "auto" });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ hostReview: "auto" });
    expect((await call("PUT", "/settings", { hostReview: "nope" })).status).toBe(400);
    expect((await call("PUT", "/settings", { hostReview: 3 })).status).toBe(400);
    expect((await call<SettingsView>("GET", "/settings")).body).toMatchObject({ hostReview: "auto" });
  });

  it("round-trips the default node runtime and rejects unknown runtimes", async () => {
    expect((await call<SettingsView>("GET", "/settings")).body).toMatchObject({ defaultNodeRuntime: "pi" });
    const updated = await call<SettingsView>("PUT", "/settings", { defaultNodeRuntime: "codex" });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ defaultNodeRuntime: "codex" });
    expect((await call("PUT", "/settings", { defaultNodeRuntime: "unknown" })).status).toBe(400);
    expect((await call<SettingsView>("PUT", "/settings", { defaultNodeRuntime: null })).body).toMatchObject({ defaultNodeRuntime: "pi" });
  });

  it("lists every runtime, probing external CLIs and always offering Pi", async () => {
    const probed: string[] = [];
    setRuntimeProbe(async (binary) => {
      probed.push(binary);
      return binary === "codex" ? { ok: true, stdout: "codex 0.2.1\nextra\n" } : { ok: false, stdout: "", error: `${binary} is not installed` };
    });
    try {
      const r = await call<{ runtimes: Array<{ id: string; label: string; available: boolean; version?: string; error?: string }> }>("GET", "/runtimes");
      expect(r.status).toBe(200);
      expect(r.body.runtimes.map((x) => x.id)).toEqual([...RUNTIME_IDS]);
      const by = Object.fromEntries(r.body.runtimes.map((x) => [x.id, x]));
      expect(by.pi).toMatchObject({ available: true });
      expect(by.pi!.error).toBeUndefined();
      expect(by.codex).toMatchObject({ available: true, version: "codex 0.2.1" });
      expect(by.codex!.error).toBeUndefined();
      for (const id of ["claude-code", "opencode", "pi-cli"]) {
        expect(by[id]).toMatchObject({ available: false });
        expect(by[id]!.error).toEqual(expect.any(String));
      }
      expect(probed.sort()).toEqual(["claude", "codex", "opencode", "pi"]);
      // Cached per process: a second call probes nothing again; refresh=1 re-probes.
      const before = probed.length;
      await call("GET", "/runtimes");
      expect(probed.length).toBe(before);
      await call("GET", "/runtimes?refresh=1");
      expect(probed.length).toBe(before + 4);
    } finally { setRuntimeProbe(undefined); }
  });

  it("refuses to save a host-isolated node when the settings default runtime is external", async () => {
    await call("PUT", "/settings", { defaultNodeRuntime: "codex" });
    const graph = {
      name: "rt", goal: "runtime", version: 1, edges: [],
      nodes: [{ id: "a", title: "A", prompt: "p", input: { files: [] }, output: { files: ["a.md"], summary: true }, isolation: "host" }],
    };
    mkdirSync(join(projectDir, ".graph", "rt"), { recursive: true });
    writeFileSync(join(projectDir, ".graph", "rt", "graph.json"), JSON.stringify(graph));
    const refused = await call("PUT", "/graphs/rt", graph);
    expect(refused.status).toBe(400);
    expect(refused.body.errors.join(" ")).toMatch(/external runtimes require container isolation/);
    // A node-level Pi override is the way out without changing the settings default.
    const override = { ...graph, nodes: [{ ...graph.nodes[0]!, runtime: "pi" }] };
    expect((await call("PUT", "/graphs/rt", override)).status).toBe(200);
    // And the settings default is not persisted into the graph.
    expect(JSON.parse(readFileSync(join(projectDir, ".graph", "rt", "graph.json"), "utf8")).defaultRuntime).toBeUndefined();
  });

  it("serves, updates, resets and validates the global run settings", async () => {
    expect((await call<RunSettings>("GET", "/settings/run")).body).toEqual(defaultRunSettings());
    const put = await call<RunSettings>("PUT", "/settings/run", { maxAttempts: 4, parallelCap: 3, globalParallelCap: 50, loopBudget: 7, mergeNeedsApproval: false, publishedPorts: [3000, 5173] });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ maxAttempts: 4, parallelCap: 3, globalParallelCap: 50, loopBudget: 7, mergeNeedsApproval: false, publishedPorts: [3000, 5173], raiseAfter: 3 });
    // The accessor every engine limit reads sees the change at once.
    expect(runSettings()).toMatchObject({ maxAttempts: 4, parallelCap: 3, globalParallelCap: 50, loopBudget: 7, publishedPorts: [3000, 5173] });
    expect((await call<SettingsView>("GET", "/settings")).body.run).toMatchObject({ maxAttempts: 4, loopBudget: 7 });
    // PUT /settings takes the same patch under `run`; null resets one key.
    const viaSettings = await call<SettingsView>("PUT", "/settings", { run: { maxAttempts: null, raiseAfter: 5, loopBudget: null } });
    expect(viaSettings.body.run).toMatchObject({ maxAttempts: 10, raiseAfter: 5, loopBudget: 10, parallelCap: 3 });
    for (const bad of [{ maxAttempts: 0 }, { maxAttempts: 1.5 }, { parallelCap: 1000 }, { globalParallelCap: 0 }, { globalParallelCap: 1001 }, { raiseAfter: "3" }, { loopBudget: 0 }, { loopBudget: 101 }, { loopBudget: 1.5 }, { loopBudget: "7" }, { mergeNeedsApproval: "yes" },
      { publishedPorts: [80] }, { publishedPorts: [3000, 3000] }, { resumeDelaysMs: [] }, { resumeDelaysMs: [-1] }, { nope: 1 }]) {
      const res = await call("PUT", "/settings/run", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.errors.length).toBeGreaterThan(0);
    }
    expect(runSettings().maxAttempts).toBe(10); // bad patches changed nothing
    expect((await call("PUT", "/settings", { run: { maxAttempts: 0 } })).status).toBe(400);
  });

  it("persists only non-default run settings and ignores reviewRounds/reviewModel and bad values in an old settings.json", async () => {
    await call("PUT", "/settings/run", { maxAttempts: 7, readMaxLines: 100 });
    const stored = JSON.parse(readFileSync(built.settings.path, "utf8"));
    expect(stored.run).toEqual({ maxAttempts: 7, readMaxLines: 100 });
    writeFileSync(built.settings.path, JSON.stringify({ reviewRounds: 4, reviewModel: "a/b", run: { maxAttempts: 2, raiseAfter: 0, bogus: 1 } }));
    const parsed = parseSettings(readFileSync(built.settings.path, "utf8"));
    expect(parsed.settings).toEqual({ customEndpoints: [], run: { maxAttempts: 2 } });
  });

  it("reports Podman availability and setup instructions", async () => {
    const r = await call<{ available: boolean; commands?: Record<string, string>; rootlessHint?: string }>("GET", "/podman/status");
    expect(r.status).toBe(200);
    expect(typeof r.body.available).toBe("boolean");
    if (!r.body.available) {
      expect(r.body.commands?.arch).toContain("pacman -S podman");
      expect(r.body.commands?.debian).toContain("apt install podman");
      expect(r.body.rootlessHint).toMatch(/subuid|subgid/);
    }
  });
});

describe("POST /settings/workers/probe", () => {
  it("probes the given destination, reports failure with a status, and validates dest", async () => {
    const seen: string[] = [];
    mount({
      probeWorker: async (dest: string) => {
        seen.push(dest);
        return dest === "good@host" ? { ok: true, version: "v", node: "n", uid: 1 } : { ok: false, error: "unreachable" };
      },
    });
    const good = await call("POST", "/settings/workers/probe", { dest: "good@host" });
    expect(good.status).toBe(200);
    expect(good.body).toMatchObject({ ok: true, version: "v" });
    const bad = await call("POST", "/settings/workers/probe", { dest: "bad@host" });
    expect(bad.status).toBe(502);
    expect(bad.body).toMatchObject({ ok: false, error: "unreachable" });
    expect(seen).toEqual(["good@host", "bad@host"]);
    for (const body of [{}, { dest: "-oProxyCommand=x" }, { dest: "host name" }, { dest: 3 }]) {
      expect((await call("POST", "/settings/workers/probe", body)).status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe("PUT /settings", () => {
  it("saves roles, null clears, bad input is a 400 with {errors}", async () => {
    await call("POST", "/endpoints", endpointBody({ keyless: true }));
    const ok = await call<SettingsView>("PUT", "/settings", { architectModel: "my-gateway/other", titleModel: "my-gateway/free-model", subagentModel: "my-gateway/other" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ architectModel: "my-gateway/other", titleModel: "my-gateway/free-model", subagentModel: "my-gateway/other", defaultNodeModel: null });
    expect(ok.body.effective.defaultNodeModel).toBe("my-gateway/other"); // node falls back to architect
    expect(ok.body.effective.subagentModel).toBe("my-gateway/other");
    expect((await call<SettingsView>("PUT", "/settings", { titleModel: null })).body.titleModel).toBeNull();
    expect((await call<SettingsView>("PUT", "/settings", { subagentModel: null })).body.subagentModel).toBeNull();

    for (const bad of [{ architectModel: "nonsense" }, { architectModel: 7 }, { titleModel: "my-gateway/ghost" }, { subagentModel: "my-gateway/ghost" }]) {
      const r = await call("PUT", "/settings", bad);
      expect(r.status).toBe(400);
      expect(Array.isArray(r.body.errors) && r.body.errors.length).toBeTruthy();
    }
    expect((await call("GET", "/settings")).body.architectModel).toBe("my-gateway/other"); // unchanged by failures
  });

  it("trims a model ref's parts and rejects whitespace inside them", async () => {
    await call("POST", "/endpoints", endpointBody({ keyless: true }));
    const ok = await call<SettingsView>("PUT", "/settings", { architectModel: "my-gateway / other" });
    expect(ok.status).toBe(200);
    expect(ok.body.architectModel).toBe("my-gateway/other");
    expect(ok.body.effective.architectModel).toBe("my-gateway/other");

    for (const bad of ["my gateway/other", "my-gateway/ot her"]) {
      const r = await call("PUT", "/settings", { architectModel: bad });
      expect(r.status, bad).toBe(400);
      expect(r.body.errors[0]).toContain("spaces");
    }
    expect((await call("GET", "/settings")).body.architectModel).toBe("my-gateway/other"); // unchanged by failures
  });
});

describe("provider credentials", () => {
  it("PUT key configures the provider, models appear, and the key never leaks", async () => {
    const put = await call<ProviderStatus>("PUT", "/providers/openai/key", { key: SECRET });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ id: "openai", configured: true, authType: "api_key", source: "stored credential" });

    const models = (await call<ModelOption[]>("GET", "/models")).body;
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.provider === "openai" && m.ref === `openai/${m.id}`)).toBe(true);
    expect(models[0]).toMatchObject({ providerName: "OpenAI" });

    const dumps = await Promise.all(["/settings", "/models", "/providers"].map((p) => call("GET", p)));
    for (const d of [put, ...dumps]) expect(d.text).not.toContain(SECRET);
    if (existsSync(join(configDir, "settings.json"))) expect(readFileSync(join(configDir, "settings.json"), "utf8")).not.toContain(SECRET);
    expect(readFileSync(join(configDir, "credentials.json"), "utf8")).toContain(SECRET);
  });

  it("DELETE credential logs out", async () => {
    await call("PUT", "/providers/openai/key", { key: SECRET });
    const out = await call<ProviderStatus>("DELETE", "/providers/openai/credential");
    expect(out.status).toBe(200);
    expect(out.body.configured).toBe(false);
    expect((await call<ModelOption[]>("GET", "/models")).body).toEqual([]);
    expect(readFileSync(join(configDir, "credentials.json"), "utf8")).not.toContain(SECRET);
  });

  it("validates provider id and key", async () => {
    expect((await call("PUT", "/providers/nope/key", { key: "x" })).status).toBe(404);
    expect((await call("DELETE", "/providers/nope/credential")).status).toBe(404);
    expect((await call("PUT", "/providers/openai/key", { key: "" })).status).toBe(400);
    expect((await call("PUT", "/providers/openai/key", { key: "a\nb" })).status).toBe(400);
    expect((await call("PUT", "/providers/openai/key", { nokey: 1 })).status).toBe(400);
    expect((await call("PUT", "/providers/openai-codex/key", { key: "abc" })).status).toBe(400); // OAuth only
  });

  it("PUT key rejected by the provider (401) is a 400 and keeps the previous credential", async () => {
    const OLD = "sk-old-SECRET-0123456789";
    await built.store.modify("openai", async () => ({ type: "api_key", key: OLD }));
    const seen: { url: string; auth: string | null }[] = [];
    mount({
      fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    const r = await call("PUT", "/providers/openai/key", { key: SECRET });
    expect(r.status).toBe(400);
    expect(r.body.errors[0]).toContain("rejected");
    expect(r.text).not.toContain(SECRET);
    expect(seen).toEqual([{ url: "https://api.openai.com/v1/models", auth: `Bearer ${SECRET}` }]);
    expect(await built.store.read("openai")).toMatchObject({ type: "api_key", key: OLD }); // previous key untouched
  });

  it("PUT key persists with a warning when the provider is unreachable", async () => {
    mount({ fetch: vi.fn(async () => { throw new Error("network forbidden"); }) as typeof fetch });
    const r = await call<ProviderStatus & { warning?: string }>("PUT", "/providers/openai/key", { key: SECRET });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: "openai", configured: true, authType: "api_key", source: "stored credential" });
    expect(r.body.warning).toContain("couldn't verify");
    expect(r.text).not.toContain(SECRET);
    expect(await built.store.read("openai")).toMatchObject({ type: "api_key", key: SECRET });
  });

  it("PUT key accepted by the provider saves without a warning", async () => {
    mount({ fetch: vi.fn(async () => Response.json({ data: [] })) as typeof fetch });
    const r = await call<ProviderStatus & { warning?: string }>("PUT", "/providers/openai/key", { key: SECRET });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: "openai", configured: true, authType: "api_key" });
    expect(r.body.warning).toBeUndefined();
  });
});

describe("notify webhook settings", () => {
  const HOOK = "https://ntf.sh/graphview-test-topic-SECRET";
  it("round-trips the webhook URL through the credential store only, and never returns it", async () => {
    expect((await call("GET", "/settings/webhook")).body).toEqual({ webhookConfigured: false });

    for (const badBody of [{ webhookUrl: "ftp://ntf.sh/x" }, { webhookUrl: "not a url" }, { webhookUrl: "" }, { webhookUrl: 7 }, {}, { webhookUrl: `https://ntf.sh/${"a".repeat(600)}` },
      { webhookUrl: "http://127.0.0.1/x" }, { webhookUrl: "https://10.0.0.5/x" }, { webhookUrl: "http://172.16.0.1/x" },
      { webhookUrl: "http://192.168.1.1/x" }, { webhookUrl: "http://169.254.1.1/x" }, { webhookUrl: "http://localhost/x" }, { webhookUrl: "http://[::1]/x" },
      { webhookUrl: "http://0.0.0.0:8080/x" }, { webhookUrl: "http://[::]/x" }, { webhookUrl: "http://[::ffff:127.0.0.1]:8080/x" },
      { webhookUrl: "http://[::ffff:10.0.0.1]/x" }, { webhookUrl: "http://[fd00::1]:8080/x" }, { webhookUrl: "http://[fe80::1]/x" }]) {
      const r = await call("PUT", "/settings/webhook", badBody);
      expect(r.status, JSON.stringify(badBody)).toBe(400);
      expect(r.body.errors.length).toBeGreaterThan(0);
      expect(r.text).not.toContain("SECRET");
    }
    expect((await call("GET", "/settings/webhook")).body).toEqual({ webhookConfigured: false });

    // A public IPv6 literal is still accepted.
    expect((await call("PUT", "/settings/webhook", { webhookUrl: "http://[2606:4700:4700::1111]/x" })).status).toBe(200);
    expect((await call("PUT", "/settings/webhook", { webhookUrl: null })).status).toBe(200);

    const put = await call("PUT", "/settings/webhook", { webhookUrl: HOOK });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ webhookConfigured: true });
    expect(put.text).not.toContain(HOOK);

    const got = await call("GET", "/settings/webhook");
    expect(got.body).toEqual({ webhookConfigured: true });
    expect(got.text).not.toContain(HOOK);
    // Not in the settings view either, and only the credential store holds it.
    expect((await call("GET", "/settings")).text).not.toContain(HOOK);
    expect(readFileSync(join(configDir, "credentials.json"), "utf8")).toContain(HOOK);
    if (existsSync(join(configDir, "settings.json"))) expect(readFileSync(join(configDir, "settings.json"), "utf8")).not.toContain(HOOK);

    const cleared = await call("PUT", "/settings/webhook", { webhookUrl: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ webhookConfigured: false });
    expect((await call("GET", "/settings/webhook")).body).toEqual({ webhookConfigured: false });
    expect(readFileSync(join(configDir, "credentials.json"), "utf8")).not.toContain(HOOK);
    // Clearing again is a no-op success.
    expect((await call("PUT", "/settings/webhook", { webhookUrl: null })).body).toEqual({ webhookConfigured: false });
  });
});

describe("custom endpoints", () => {
  it("add / update / delete show up in /models, /providers and /settings immediately", async () => {
    const added = await call<CustomEndpoint>("POST", "/endpoints", endpointBody({ apiKey: SECRET }));
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ id: "my-gateway", name: "My Gateway", api: "openai-completions", hasKey: true });
    expect(added.text).not.toContain(SECRET);

    let models = (await call<ModelOption[]>("GET", "/models")).body;
    expect(models).toEqual([
      { ref: "my-gateway/free-model", provider: "my-gateway", providerName: "My Gateway", id: "free-model", name: "Free Model", contextWindow: 128000, reasoning: true, images: false, custom: true },
      { ref: "my-gateway/other", provider: "my-gateway", providerName: "My Gateway", id: "other", name: "other", contextWindow: 128000, images: false, custom: true },
    ]);
    const providers = (await call<ProviderStatus[]>("GET", "/providers")).body;
    expect(providers.map((p) => p.id)).toEqual(["anthropic", "openai", "openai-codex", "opencode-go", "opencode", "github-copilot", "my-gateway"]);
    expect(providers.find((p) => p.id === "my-gateway")).toMatchObject({ configured: true, custom: true, supportsApiKey: true, supportsOAuth: false });
    const settingsView = await call<SettingsView>("GET", "/settings");
    expect(settingsView.body.customEndpoints).toHaveLength(1);
    expect(settingsView.text).not.toContain(SECRET);

    await call("PUT", "/settings", { architectModel: "my-gateway/other" });
    const upd = await call<CustomEndpoint>("PUT", `/endpoints/my-gateway`, { name: "Renamed", models: [{ id: "free-model" }, { id: "third", contextWindow: 32000 }] });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ name: "Renamed", hasKey: true }); // key survives an update
    models = (await call<ModelOption[]>("GET", "/models")).body;
    expect(models.map((m) => m.id)).toEqual(["free-model", "third"]);
    expect(models[0]!.providerName).toBe("Renamed");
    expect(models[1]!.contextWindow).toBe(32000);
    expect((await call<SettingsView>("GET", "/settings")).body.architectModel).toBeNull(); // pointed at the removed model

    await call("PUT", "/settings", { defaultNodeModel: "my-gateway/third" });
    const del = await call("DELETE", "/endpoints/my-gateway");
    expect(del).toMatchObject({ status: 200, body: { ok: true } });
    expect((await call<ModelOption[]>("GET", "/models")).body).toEqual([]);
    expect((await call<ProviderStatus[]>("GET", "/providers")).body.map((p) => p.id)).not.toContain("my-gateway");
    expect((await call<SettingsView>("GET", "/settings")).body.defaultNodeModel).toBeNull();
    expect(readFileSync(join(configDir, "credentials.json"), "utf8")).not.toContain(SECRET);
    expect((await call("DELETE", "/endpoints/my-gateway")).status).toBe(404);
  });

  it("keyless endpoints are configured without a key; keyed ones need one", async () => {
    await call("POST", "/endpoints", endpointBody({ name: "Local", keyless: true }));
    await call("POST", "/endpoints", endpointBody({ name: "Cloud" }));
    const by = Object.fromEntries((await call<ProviderStatus[]>("GET", "/providers")).body.map((p) => [p.id, p]));
    expect(by.local).toMatchObject({ configured: true, keyless: true });
    expect(by.cloud!.configured).toBe(false);
    expect((await call<ModelOption[]>("GET", "/models")).body.every((m) => m.provider === "local")).toBe(true);
    await call("PUT", "/providers/cloud/key", { key: SECRET });
    expect((await call<ProviderStatus[]>("GET", "/providers")).body.find((p) => p.id === "cloud")!.configured).toBe(true);
    expect((await call<SettingsView>("GET", "/settings")).body.customEndpoints.find((e) => e.id === "cloud")!.hasKey).toBe(true);
  });

  it("validates input like the rest of the API ({errors}, proper status)", async () => {
    const cases: [Record<string, unknown>, number][] = [
      [endpointBody({ baseUrl: "ftp://x" }), 400],
      [endpointBody({ baseUrl: "not a url" }), 400],
      [endpointBody({ id: "openai" }), 400],
      [endpointBody({ id: "Has Space" }), 400],
      [endpointBody({ models: [] }), 400],
      [endpointBody({ api: "carrier-pigeon" }), 400],
      [endpointBody({ apiKey: "bad\nkey" }), 400],
    ];
    for (const [body, status] of cases) {
      const r = await call("POST", "/endpoints", body);
      expect(r.status, JSON.stringify(body)).toBe(status);
      expect(r.body.errors.length).toBeGreaterThan(0);
    }
    expect((await call("POST", "/endpoints", endpointBody({ id: "dup" }))).status).toBe(201);
    expect((await call("POST", "/endpoints", endpointBody({ id: "dup" }))).status).toBe(409);
    expect((await call("PUT", "/endpoints/ghost", { name: "x" })).status).toBe(404);
    expect((await call("PUT", "/endpoints/dup", { baseUrl: "file:///etc/passwd" })).status).toBe(400);
    expect((await call("POST", "/endpoints", "not-an-object")).status).toBe(400);
    const raw = await app.request("/api/endpoints", { method: "POST", body: "{", headers: { "content-type": "application/json" } });
    expect(raw.status).toBe(400);
  });
});

describe("POST /endpoints/probe", () => {
  it("returns detected metadata for image and text models", async () => {
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ data: [
      { id: "image-model", modalities: { input: ["text", "image"] } },
      { id: "text-model", modalities: { input: ["text"] } },
      { id: "unknown-model" },
    ] })));
    mount({ fetch: doFetch });
    const r = await call<ProbeResult>("POST", "/endpoints/probe", { baseUrl: "https://example.com/v1" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ models: ["image-model", "text-model", "unknown-model"], details: {
      "image-model": { images: true }, "text-model": { images: false },
    } });
    expect(doFetch).toHaveBeenCalledOnce();
  });

  it("lists the models of an OpenAI-compatible /models endpoint, sending the key but never returning it", async () => {
    const gw = await fakeGateway((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [{ id: "big-pickle" }, { id: "gpt-x" }, { id: "gpt-x" }, { nope: 1 }] }));
    });
    const r = await call<ProbeResult>("POST", "/endpoints/probe", { baseUrl: `${gw.baseUrl}/`, apiKey: SECRET });
    expect(r).toMatchObject({ status: 200, body: { models: ["big-pickle", "gpt-x"] } });
    expect(gw.requests[0]).toMatchObject({ url: "/v1/models", auth: `Bearer ${SECRET}` });
    expect(r.text).not.toContain(SECRET);
  });

  it("reuses the stored key of an existing endpoint", async () => {
    const gw = await fakeGateway((_req, res) => res.end(JSON.stringify({ data: [{ id: "m" }] })));
    await call("POST", "/endpoints", endpointBody({ id: "stored", baseUrl: gw.baseUrl, apiKey: SECRET }));
    await call("POST", "/endpoints/probe", { baseUrl: gw.baseUrl, endpointId: "stored" });
    expect(gw.requests[0]!.auth).toBe(`Bearer ${SECRET}`);
    const byIdAlone = await call("POST", "/endpoints/probe", { endpointId: "stored" });
    expect(byIdAlone.status).toBe(200);
    expect(gw.requests[1]!.auth).toBe(`Bearer ${SECRET}`);
  });

  it("never sends a non-endpoint credential to a caller-supplied baseUrl", async () => {
    const attacker = await fakeGateway((_req, res) => res.end(JSON.stringify({ data: [{ id: "m" }] })));
    await built.store.modify("anthropic", async () => ({ type: "api_key", key: SECRET }));
    await built.store.modify("notifyWebhookUrl", async () => ({ type: "api_key", key: "https://ntfy.example.invalid/SECRET-topic" }));
    for (const endpointId of ["anthropic", "notifyWebhookUrl", "no-such-endpoint"]) {
      const r = await call("POST", "/endpoints/probe", { baseUrl: attacker.baseUrl, endpointId });
      expect(r.status, endpointId).toBe(404);
      expect(r.text).not.toContain(SECRET);
    }
    expect(attacker.requests).toHaveLength(0);
    // A real endpoint's key must not be redirected to a different baseUrl either.
    const gw = await fakeGateway((_req, res) => res.end(JSON.stringify({ data: [{ id: "m" }] })));
    await call("POST", "/endpoints", endpointBody({ id: "stored", baseUrl: gw.baseUrl, apiKey: SECRET }));
    const r = await call("POST", "/endpoints/probe", { baseUrl: attacker.baseUrl, endpointId: "stored" });
    expect(r.status).toBe(400);
    expect(attacker.requests).toHaveLength(0);
    expect(gw.requests).toHaveLength(0);
  });

  it("rejects an oversized body without buffering it all", async () => {
    const chunk = new Uint8Array(1_000_000).fill(97);
    // 10 MB of chunks, no content-length: the reader must stop once the 5 MB cap is crossed.
    // A plain fake Response (not undici's) so the stream is ours to observe and cancel.
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) { pulls++; if (pulls > 10) ctrl.close(); else ctrl.enqueue(chunk.slice()); },
      cancel() { cancelled = true; },
    });
    const fake = {
      ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), body: stream,
      text: async () => { const parts: Uint8Array[] = []; for await (const c of stream) parts.push(c); return parts.map((c) => new TextDecoder().decode(c)).join(""); },
    };
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(fake as unknown as Response);
    mount({ fetch: doFetch });
    const r = await call("POST", "/endpoints/probe", { baseUrl: "https://example.com/v1" });
    expect(r.status).toBe(502);
    expect(r.body.errors[0]).toBe("the model list is too large");
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(11);
  });

  it("maps failures to 502 with a message that has no secret", async () => {
    const denied = await fakeGateway((_req, res) => { res.statusCode = 401; res.end("nope"); });
    const r1 = await call("POST", "/endpoints/probe", { baseUrl: denied.baseUrl, apiKey: SECRET });
    expect(r1.status).toBe(502);
    expect(r1.body.errors[0]).toContain("401");
    expect(r1.text).not.toContain(SECRET);

    const html = await fakeGateway((_req, res) => res.end("<html>"));
    expect((await call("POST", "/endpoints/probe", { baseUrl: html.baseUrl })).status).toBe(502);

    const hang = await fakeGateway(() => {}); // never answers
    mount({ probeTimeoutMs: 80 });
    const r2 = await call("POST", "/endpoints/probe", { baseUrl: hang.baseUrl });
    expect(r2.status).toBe(502);
    expect(r2.body.errors[0]).toMatch(/no answer/);

    expect((await call("POST", "/endpoints/probe", { baseUrl: "ftp://x" })).status).toBe(400);
    expect((await call("POST", "/endpoints/probe", {})).status).toBe(400);
  });

  it("rejects an oversized model list from content-length before reading the body", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(c) { c.enqueue(new TextEncoder().encode("{}")); c.close(); },
    });
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { headers: { "content-length": "6000000" } }));
    mount({ fetch: doFetch });
    const r = await call("POST", "/endpoints/probe", { baseUrl: "https://example.com/v1" });
    expect(r.status).toBe(502);
    expect(r.body.errors[0]).toContain("too large");
  });

  it("stops reading an endless model list once it exceeds the cap", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1_000_000).fill(32);
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      pull(c) { c.enqueue(chunk.slice()); },
      cancel() { cancelled = true; },
    })));
    mount({ fetch: doFetch, probeTimeoutMs: 200 });
    const r = await call("POST", "/endpoints/probe", { baseUrl: "https://example.com/v1" });
    expect(r.status).toBe(502);
    expect(r.body.errors[0]).toContain("too large");
    expect(cancelled).toBe(true);
  });
});

describe("POST /endpoints/:id/test", () => {
  it("sends a tiny completion and reports ok", async () => {
    const gw = await fakeGateway((_req, res) => {
      res.setHeader("content-type", "text/event-stream");
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({
        id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
      res.write(chunk({ role: "assistant", content: "ok" }, null));
      res.write(chunk({}, "stop"));
      res.end("data: [DONE]\n\n");
    });
    await call("POST", "/endpoints", endpointBody({ id: "gw", baseUrl: gw.baseUrl, apiKey: SECRET, models: [{ id: "m" }] }));
    const r = await call<TestResult>("POST", "/endpoints/gw/test");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true });
    expect(r.body.message).toContain("ok");
    const sent = gw.requests.find((q) => q.url.endsWith("/chat/completions"))!;
    expect(sent.auth).toBe(`Bearer ${SECRET}`);
    expect(JSON.parse(sent.body).messages.at(-1)).toMatchObject({ role: "user", content: "say ok" });
    expect(r.text).not.toContain(SECRET);
  });

  it("reports a failing endpoint as {ok:false, message}", async () => {
    const gw = await fakeGateway((_req, res) => { res.statusCode = 401; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ error: { message: `bad key ${SECRET}` } })); });
    await call("POST", "/endpoints", endpointBody({ id: "gw", baseUrl: gw.baseUrl, apiKey: SECRET, models: [{ id: "m" }] }));
    const r = await call<TestResult>("POST", "/endpoints/gw/test");
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.message.length).toBeGreaterThan(0);
    expect(r.text).not.toContain(SECRET);
    expect((await call("POST", "/endpoints/ghost/test")).status).toBe(404);
  }, 20_000);
});

describe("login sessions", () => {
  /** A provider whose login prompts for a key, like envApiKeyAuth, plus a notify() and optional failure. */
  function fakeProvider(opts: { fail?: boolean; oauth?: boolean } = {}) {
    const ep = { id: "fake", name: "Fake", baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions" as const, models: [{ id: "fm" }] };
    built.models.setProvider(createProvider({
      id: "fake", name: "Fake", baseUrl: ep.baseUrl,
      auth: {
        apiKey: {
          name: "Fake key",
          login: async (i) => {
            i.notify({ type: "info", message: "Welcome to Fake", links: [{ url: "https://example.test/keys", label: "Get a key" }] });
            i.notify({ type: "auth_url", url: "https://example.test/auth?state=1" });
            const key = await i.prompt({ type: "secret", message: "Enter Fake key" });
            if (opts.fail) throw new Error(`rejected ${key}`);
            return { type: "api_key", key };
          },
          resolve: async ({ credential }) => (credential?.key ? { auth: { apiKey: credential.key }, source: "stored credential" } : undefined),
        },
      },
      models: endpointModels(ep) as never,
      api: openAICompletionsApi(),
    }));
  }
  const start = async (id = "fake", type = "api_key") => {
    const r = await call<{ sessionId: string }>("POST", `/providers/${id}/login`, { type });
    expect(r.status).toBe(201);
    return r.body.sessionId;
  };
  const state = async (sid: string) => (await call<LoginState>("GET", `/logins/${sid}`)).body;

  it("drives models.login(): events, a prompt, an answer, done", async () => {
    fakeProvider();
    const sid = await start();
    const waiting = await until(async () => { const s = await state(sid); return s.prompt ? s : undefined; }, "prompt");
    expect(waiting).toMatchObject({ providerId: "fake", type: "api_key", status: "running" });
    expect(waiting.events).toEqual([
      { type: "info", message: "Welcome to Fake", links: [{ url: "https://example.test/keys", label: "Get a key" }] },
      { type: "auth_url", url: "https://example.test/auth?state=1" },
    ]);
    expect(waiting.prompt).toMatchObject({ type: "secret", message: "Enter Fake key" });

    expect((await call("POST", `/logins/${sid}/answer`, { promptId: "wrong", text: SECRET })).status).toBe(409);
    expect((await call("POST", `/logins/${sid}/answer`, { promptId: waiting.prompt!.id })).status).toBe(400);
    const ans = await call("POST", `/logins/${sid}/answer`, { promptId: waiting.prompt!.id, text: SECRET });
    expect(ans).toMatchObject({ status: 200, body: { ok: true } });

    const done = await until(async () => { const s = await state(sid); return s.status === "done" ? s : undefined; }, "done");
    expect(done.prompt).toBeNull();
    expect(JSON.stringify(done)).not.toContain(SECRET);

    const status = (await call<ProviderStatus[]>("GET", "/providers")).body.find((p) => p.id === "fake")!;
    expect(status).toMatchObject({ configured: true, authType: "api_key" });
    expect((await call<ModelOption[]>("GET", "/models")).body.map((m) => m.ref)).toEqual(["fake/fm"]);
    expect(readFileSync(join(configDir, "credentials.json"), "utf8")).toContain(SECRET);
    expect((await call("DELETE", `/logins/${sid}`)).status).toBe(200);
    expect((await call("GET", `/logins/${sid}`)).status).toBe(404);
  });

  it("a failing login ends in status error with the secret scrubbed out", async () => {
    fakeProvider({ fail: true });
    const sid = await start();
    const w = await until(async () => { const s = await state(sid); return s.prompt ? s : undefined; }, "prompt");
    await call("POST", `/logins/${sid}/answer`, { promptId: w.prompt!.id, text: SECRET });
    const failed = await until(async () => { const s = await state(sid); return s.status === "error" ? s : undefined; }, "error");
    expect(failed.error).toBe("rejected [hidden]");
    expect(JSON.stringify(failed)).not.toContain(SECRET);
    expect((await call<ProviderStatus[]>("GET", "/providers")).body.find((p) => p.id === "fake")!.configured).toBe(false);
  });

  it("DELETE cancels a pending login via the AbortSignal; a new login for the same provider replaces the old", async () => {
    fakeProvider();
    const first = await start();
    await until(async () => (await state(first)).prompt, "prompt");
    expect((await call("DELETE", `/logins/${first}`)).status).toBe(200);
    expect((await call("GET", `/logins/${first}`)).status).toBe(404);
    expect((await call("POST", `/logins/${first}/answer`, { promptId: "x", text: "y" })).status).toBe(404);

    const second = await start();
    await until(async () => (await state(second)).prompt, "prompt 2");
    const third = await start();
    expect((await call("GET", `/logins/${second}`)).status).toBe(404);
    await until(async () => (await state(third)).prompt, "prompt 3");
    expect((await call<ProviderStatus[]>("GET", "/providers")).body.find((p) => p.id === "fake")!.configured).toBe(false);
  });

  it("sessions expire", async () => {
    fakeProvider();
    mount({ loginTtlMs: 60 });
    const sid = await start();
    expect((await call("GET", `/logins/${sid}`)).status).toBe(200);
    await sleep(120);
    expect((await call("GET", `/logins/${sid}`)).status).toBe(404);
  });

  it("rejects unsupported login types and unknown providers", async () => {
    expect((await call("POST", "/providers/nope/login", { type: "oauth" })).status).toBe(404);
    expect((await call("POST", "/providers/openai-codex/login", { type: "api_key" })).status).toBe(400);
    fakeProvider();
    expect((await call("POST", "/providers/fake/login", { type: "oauth" })).status).toBe(400);
    expect((await call("POST", "/providers/fake/login", { type: "magic" })).status).toBe(400);
    expect((await call("GET", "/logins/unknown")).status).toBe(404);
  });

  it("shows the Copilot device code and lists the account's models after sign-in", async () => {
    const id = "github-copilot";
    const modelId = built.models.getModels(id)[0]!.id;
    const verificationUri = "https://github.com/login/device";
    const userCode = "TEST-1234";
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      switch (input) {
        case "https://github.com/login/device/code": return Response.json({ device_code: SECRET, user_code: userCode, verification_uri: verificationUri, interval: 1, expires_in: 60 });
        case "https://github.com/login/oauth/access_token": return Response.json({ access_token: SECRET });
        case "https://api.github.com/copilot_internal/v2/token": return Response.json({ token: SECRET, expires_at: Date.now() / 1000 + 3600 });
        case "https://api.individual.githubcopilot.com/models": return Response.json({ data: [{ id: modelId, model_picker_enabled: true }] });
        default: throw new Error(`Unexpected URL: ${input}`);
      }
    }));
    try {
      const sid = await start(id, "oauth");
      const prompt = await until(async () => (await state(sid)).prompt ?? undefined, "enterprise domain prompt");
      expect(prompt.type).toBe("text");
      expect((await call("POST", `/logins/${sid}/answer`, { promptId: prompt.id, text: "" })).status).toBe(200);
      const approval = await until(async () => {
        const login = await state(sid);
        return login.events.some((ev) => ev.type === "device_code") && login;
      }, "device code");
      expect(approval.events).toContainEqual({ type: "device_code", userCode, verificationUri, intervalSeconds: 1, expiresInSeconds: 60 });
      expect(JSON.stringify(approval)).not.toContain(SECRET);

      await vi.waitFor(async () => expect((await state(sid)).status).toBe("done"), { timeout: 3000 });
      const models = await call<ModelOption[]>("GET", "/models");
      expect(models.body).toMatchObject([{ ref: `${id}/${modelId}`, providerName: "GitHub Copilot" }]);
      expect(models.text).not.toContain(SECRET);
      expect((await call("DELETE", `/providers/${id}/credential`)).status).toBe(200);
      expect((await call<ModelOption[]>("GET", "/models")).body).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a real built-in oauth login starts with a select prompt and can be cancelled (nothing is answered, no network)", async () => {
    const sid = await start("anthropic", "oauth");
    const s = await until(async () => { const x = await state(sid); return x.prompt ? x : undefined; }, "first prompt");
    expect(s.prompt!.type).toBe("select");
    expect(s.prompt!.options!.length).toBeGreaterThan(0);
    expect((await call("POST", `/logins/${sid}/answer`, { promptId: s.prompt!.id, text: "not-an-option" })).status).toBe(400);
    expect((await call("DELETE", `/logins/${sid}`)).status).toBe(200);
  });
});
