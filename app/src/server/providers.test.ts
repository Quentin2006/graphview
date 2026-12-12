import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCredentialStore } from "./engine/credentials.ts";
import { createGraphviewModels } from "./engine/models.ts";
import { NO_MODEL_MESSAGE, SettingsError, SettingsService, newestSonnet, parseSettings, savantModel } from "./engine/settings.ts";
import { KEYLESS_PLACEHOLDER, buildEndpointProvider, builtinProviders, checkBaseUrl, checkEndpointId, endpointModels, isBuiltinProvider } from "./engine/providers.ts";
import { BUILTIN_PROVIDER_IDS, RESERVED_PROVIDER_IDS } from "../shared/settings.ts";

let configDir: string;
const settingsFile = () => join(configDir, "settings.json");
const credsFile = () => join(configDir, "credentials.json");

// Ambient credentials must never make a provider look configured in these tests.
const AMBIENT = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY",
  "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "OPENCODE_API_KEY", "COPILOT_GITHUB_TOKEN",
];

beforeEach(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), "graphview-prov-")));
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  for (const name of AMBIENT) vi.stubEnv(name, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  rmSync(configDir, { recursive: true, force: true });
});

const make = () => createGraphviewModels(new FileCredentialStore());
const ep = (over: Record<string, unknown> = {}) => ({
  name: "Local LM Studio", baseUrl: "http://127.0.0.1:1234/v1", keyless: true, models: [{ id: "qwen3-coder" }, { id: "llama-3" }], ...over,
});

describe("built-in providers", () => {
  it("registers the built-in providers with the right login methods", () => {
    const { models } = make();
    expect(models.getProviders().map((p) => p.id)).toEqual(["anthropic", "openai", "openai-codex", "opencode-go", "opencode", "github-copilot"]);
    const [anthropic, openai, codex, opencodeGo, opencode] = [
      "anthropic", "openai", "openai-codex", "opencode-go", "opencode"
    ].map((id) => models.getProvider(id)!);
    expect(!!anthropic!.auth.oauth && !!anthropic!.auth.apiKey).toBe(true);
    expect(!!openai!.auth.apiKey).toBe(true);
    expect(!!codex!.auth.oauth && !codex!.auth.apiKey).toBe(true);
    expect(codex!.auth.oauth!.isSubscription).toBe(true);
    expect(!!opencodeGo!.auth.apiKey && !opencodeGo!.auth.oauth).toBe(true);
    expect(!!opencode!.auth.apiKey && !opencode!.auth.oauth).toBe(true);
    expect(models.getModels("openai-codex").length).toBeGreaterThan(0);
    expect(models.getModels("opencode-go").length).toBeGreaterThan(0);
    expect(models.getModels("opencode").length).toBeGreaterThan(0);
    expect(isBuiltinProvider("github-copilot")).toBe(true);
    expect(checkEndpointId("github-copilot").ok).toBe(false);
    expect(models.getProvider("github-copilot")?.auth.oauth?.isSubscription).toBe(true);
    expect(models.getModels("github-copilot").length).toBeGreaterThan(0);
  });

  it("lists every built-in provider id in display order, GitHub Copilot last", () => {
    expect(BUILTIN_PROVIDER_IDS).toEqual(builtinProviders().map((p) => p.id));
    expect(BUILTIN_PROVIDER_IDS.at(-1)).toBe("github-copilot");
    expect(RESERVED_PROVIDER_IDS.filter((id) => id === "github-copilot")).toHaveLength(1);
    for (const id of BUILTIN_PROVIDER_IDS) expect(isBuiltinProvider(id)).toBe(true);
    expect(isBuiltinProvider("my-gateway")).toBe(false);
  });

  it("sends the OpenCode session header on an opencode-go request with a stored key and a sessionId", async () => {
    const { models, store } = make();
    await store.modify("opencode-go", async () => ({ type: "api_key", key: "sk-opencode-test-123456" }) as any);
    const seen: Record<string, string>[] = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
      return new Response("{}", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const model = models.getModels("opencode-go")[0]!;
      await models.completeSimple(model, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, { sessionId: "sess-1" } as any).catch(() => {});
      expect(fetchMock).toHaveBeenCalled();
      expect(seen[0]!["x-opencode-session"]).toBe("sess-1");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("starts with nothing configured", async () => {
    const { models } = make();
    expect(await models.getAvailable()).toEqual([]);
  });
});

describe("OpenCode custom endpoints", () => {
  let n = 0;
  const sentHeaders = async (baseUrl: string, sessionId?: string) => {
    const id = `oc-custom-${++n}`;
    const { models, settings } = make();
    const seen: Record<string, string>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
      return new Response("{}", { status: 500 });
    }));
    try {
      await settings.addEndpoint(ep({ id, name: "OC", baseUrl, keyless: false, api: "openai-completions", apiKey: "sk-custom-key-123456" } as never));
      const model = models.getModel(id, "qwen3-coder")!;
      await models.completeSimple(model, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, { sessionId } as any).catch(() => {});
      return seen[0] ?? {};
    } finally {
      vi.unstubAllGlobals();
    }
  };

  it("adds x-opencode-session to requests of an endpoint on opencode.ai hosts", async () => {
    expect((await sentHeaders("https://opencode.ai/zen/v1", "sess-oc"))["x-opencode-session"]).toBe("sess-oc");
    expect((await sentHeaders("https://go.opencode.ai/v1", "sess-go"))["x-opencode-session"]).toBe("sess-go");
  });

  it("leaves other hosts alone", async () => {
    expect((await sentHeaders("https://example.com/v1", "sess-x"))["x-opencode-session"]).toBeUndefined();
    expect((await sentHeaders("https://evil-opencode.ai.example.com/v1", "sess-x"))["x-opencode-session"]).toBeUndefined();
  });
});

describe("settings file", () => {
  it("migrates the legacy {defaultModel} shape to architect + node model", () => {
    writeFileSync(settingsFile(), JSON.stringify({ defaultModel: "anthropic/claude-sonnet-4-5" }));
    const { settings } = make();
    expect(settings.get()).toEqual({
      architectModel: "anthropic/claude-sonnet-4-5", defaultNodeModel: "anthropic/claude-sonnet-4-5", customEndpoints: [],
    });
    const onDisk = JSON.parse(readFileSync(settingsFile(), "utf8"));
    expect(onDisk.defaultModel).toBeUndefined();
    expect(onDisk.architectModel).toBe("anthropic/claude-sonnet-4-5");
  });

  it("an explicit architectModel wins over the legacy default; garbage is dropped", () => {
    const { settings, migrated } = { ...parseSettings(JSON.stringify({ defaultModel: "a/b", architectModel: "c/d", titleModel: "nope", customEndpoints: [{ id: "x" }] })) };
    expect(migrated).toBe(true);
    expect(settings).toEqual({ architectModel: "c/d", defaultNodeModel: "a/b", customEndpoints: [] });
  });

  it("refuses to start on a corrupt file instead of overwriting it", () => {
    writeFileSync(settingsFile(), "{ nope");
    expect(() => make()).toThrow(/cannot read/);
    expect(readFileSync(settingsFile(), "utf8")).toBe("{ nope");
  });

  it("writes atomically and never puts a key in settings.json", async () => {
    const { settings } = make();
    await settings.addEndpoint({ ...ep(), apiKey: "sk-super-secret-1234" });
    const text = readFileSync(settingsFile(), "utf8");
    expect(text).not.toContain("sk-super-secret");
    expect(JSON.parse(text).customEndpoints[0].id).toBe("local-lm-studio");
    expect(readFileSync(credsFile(), "utf8")).toContain("sk-super-secret-1234");
    expect(statSync(credsFile()).mode & 0o777).toBe(0o600);
  });
});

describe("model validation", () => {
  it("rejects malformed refs and unknown models of known providers; accepts unknown providers", async () => {
    const { settings } = make();
    await expect(settings.update({ architectModel: "just-a-name" })).rejects.toBeInstanceOf(SettingsError);
    await expect(settings.update({ architectModel: "anthropic/not-a-real-model" })).rejects.toThrow(/no model/);
    await expect(settings.update({ titleModel: "anthropic/" })).rejects.toThrow(/provider\/modelId/);
    const sonnet = newestSonnet(make().models)!;
    expect(sonnet).toMatch(/^claude-sonnet-/);
    await settings.update({ architectModel: `anthropic/${sonnet}`, titleModel: "future-provider/x" });
    expect(settings.get().architectModel).toBe(`anthropic/${sonnet}`);
    expect(settings.get().titleModel).toBe("future-provider/x");
    await settings.update({ titleModel: null });
    expect(settings.get().titleModel).toBeUndefined();
  });
});

describe("model fallback order", () => {
  it("throws a clear error when nothing is configured", async () => {
    const { settings } = make();
    await expect(settings.resolveArchitectModel()).rejects.toThrow(NO_MODEL_MESSAGE);
    await expect(settings.resolveNodeModel()).rejects.toThrow("open Settings");
    await expect(settings.resolveTitleModel()).rejects.toThrow("open Settings");
    expect(await settings.effective()).toEqual({ architectModel: null, defaultNodeModel: null, titleModel: null, subagentModel: null, verifyModel: null });
  });

  it("explicit -> other role -> newest Sonnet (anthropic configured) -> first available", async () => {
    const { settings, models, store } = make();
    // first available model of any configured provider (only a keyless custom endpoint here)
    await settings.addEndpoint(ep());
    expect(await settings.resolveArchitectModel()).toEqual({ provider: "local-lm-studio", modelId: "qwen3-coder" });

    // anthropic configured: newest Sonnet beats the custom endpoint
    await store.modify("anthropic", async () => ({ type: "api_key", key: "sk-ant-test-key" }));
    const sonnet = newestSonnet(models)!;
    expect(await settings.resolveArchitectModel()).toEqual({ provider: "anthropic", modelId: sonnet });

    // title falls back to node model, which falls back to architect
    await settings.update({ architectModel: "local-lm-studio/llama-3" });
    expect(await settings.resolveNodeModel()).toEqual({ provider: "local-lm-studio", modelId: "llama-3" });
    expect(await settings.resolveTitleModel()).toEqual({ provider: "local-lm-studio", modelId: "llama-3" });
    await settings.update({ defaultNodeModel: "local-lm-studio/qwen3-coder" });
    expect(await settings.resolveNodeModel()).toEqual({ provider: "local-lm-studio", modelId: "qwen3-coder" });
    expect(await settings.resolveTitleModel()).toEqual({ provider: "local-lm-studio", modelId: "qwen3-coder" });
    await settings.update({ titleModel: `anthropic/${sonnet}` });
    expect(await settings.resolveTitleModel()).toEqual({ provider: "anthropic", modelId: sonnet });
  });

  it("fallback chains (A3): stored in order, resolved in order, single refs unchanged", async () => {
    const { settings } = make();
    await settings.addEndpoint(ep());
    await settings.update({ defaultNodeModel: ["local-lm-studio/qwen3-coder", "local-lm-studio/llama-3"] });
    expect(settings.get().defaultNodeModel).toEqual(["local-lm-studio/qwen3-coder", "local-lm-studio/llama-3"]);
    expect(await settings.resolveNodeModels()).toEqual([
      { provider: "local-lm-studio", modelId: "qwen3-coder" },
      { provider: "local-lm-studio", modelId: "llama-3" },
    ]);
    // The single-model resolvers still return the primary, and effective() too.
    expect(await settings.resolveNodeModel()).toEqual({ provider: "local-lm-studio", modelId: "qwen3-coder" });
    expect((await settings.effective()).defaultNodeModel).toBe("local-lm-studio/qwen3-coder");
    // Chains survive a settings.json round-trip, and only the two chain roles accept them.
    const again = make();
    expect(again.settings.get().defaultNodeModel).toEqual(["local-lm-studio/qwen3-coder", "local-lm-studio/llama-3"]);
    await expect(settings.update({ titleModel: ["local-lm-studio/qwen3-coder"] })).rejects.toBeInstanceOf(SettingsError);
    await expect(settings.update({ defaultNodeModel: ["local-lm-studio/ghost"] })).rejects.toThrow(/no model/);
    await settings.update({ defaultNodeModel: "local-lm-studio/llama-3" });
    expect(settings.get().defaultNodeModel).toBe("local-lm-studio/llama-3");
    expect(await settings.resolveNodeModels()).toEqual([{ provider: "local-lm-studio", modelId: "llama-3" }]);
  });

  it("a saved model that no longer exists is skipped", async () => {
    const { settings } = make();
    await settings.addEndpoint(ep());
    // a hand-edited file points at a model its endpoint does not declare
    writeFileSync(settingsFile(), JSON.stringify({ ...settings.get(), architectModel: "local-lm-studio/ghost" }));
    const again = make();
    expect(await again.settings.resolveArchitectModel()).toEqual({ provider: "local-lm-studio", modelId: "qwen3-coder" });
  });

  it("the legacy default keeps working after migration", async () => {
    const { settings } = make();
    await settings.addEndpoint(ep());
    await settings.update({ architectModel: null });
    writeFileSync(settingsFile(), JSON.stringify({ ...settings.get(), defaultModel: "local-lm-studio/llama-3", architectModel: undefined }));
    const again = createGraphviewModels(new FileCredentialStore());
    expect(await again.settings.resolveArchitectModel()).toEqual({ provider: "local-lm-studio", modelId: "llama-3" });
    expect(await again.settings.resolveNodeModel()).toEqual({ provider: "local-lm-studio", modelId: "llama-3" });
  });
});

describe("subagent model resolution", () => {
  const available = (entries: [string, string][]) => ({
    getAvailable: async () => entries.map(([provider, id]) => ({ provider, id, name: id })),
  }) as never;

  it("finds the available Savant, preferring opencode-go/opencode over any other provider", async () => {
    expect(await savantModel(available([["anthropic", "savant-x"]]))).toEqual({ provider: "anthropic", modelId: "savant-x" });
    expect(await savantModel(available([["opencode", "savant-a"], ["opencode-go", "savant-b"]]))).toEqual({ provider: "opencode-go", modelId: "savant-b" });
    expect(await savantModel(available([["anthropic", "claude-sonnet-5"]]))).toBeUndefined();
  });

  it("explicit subagent model -> Savant -> parent -> node chain", async () => {
    const { settings } = make();
    await settings.addEndpoint(ep({ models: [{ id: "worker" }, { id: "subq-savant-1.4-free" }] }));
    // no explicit role: the Savant in the catalog wins over the parent and the node chain
    expect(await settings.resolveSubagentModel({ provider: "local-lm-studio", modelId: "qwen3-coder" }))
      .toEqual({ provider: "local-lm-studio", modelId: "subq-savant-1.4-free" });
    await settings.update({ subagentModel: "local-lm-studio/worker" });
    expect(await settings.resolveSubagentModel({ provider: "local-lm-studio", modelId: "qwen3-coder" }))
      .toEqual({ provider: "local-lm-studio", modelId: "worker" });
    expect((await settings.effective()).subagentModel).toBe("local-lm-studio/worker");
  });

  it("falls back to the parent model, then the node chain, when no Savant is available", async () => {
    const { settings } = make();
    await settings.addEndpoint(ep()); // no Savant
    expect(await settings.resolveSubagentModel({ provider: "local-lm-studio", modelId: "llama-3" }))
      .toEqual({ provider: "local-lm-studio", modelId: "llama-3" });
    expect(await settings.resolveSubagentModel()).toEqual(await settings.resolveNodeModel());
  });
});

describe("custom endpoints", () => {
  it("add makes the provider and its models live immediately", async () => {
    const { settings, models } = make();
    const added = await settings.addEndpoint(ep({ models: [{ id: "big", name: "Big", contextWindow: 200000, reasoning: true, maxTokens: 8000 }, { id: "small" }] }));
    expect(added.id).toBe("local-lm-studio");
    expect(added.api).toBe("openai-completions");
    const big = models.getModel("local-lm-studio", "big")!;
    expect(big).toMatchObject({ name: "Big", contextWindow: 200000, reasoning: true, maxTokens: 8000, api: "openai-completions", baseUrl: "http://127.0.0.1:1234/v1" });
    expect(models.getModel("local-lm-studio", "small")).toMatchObject({ name: "small", contextWindow: 128000, maxTokens: 16384, reasoning: false });
    expect((await models.getAvailable()).map((m) => m.id)).toEqual(["big", "small"]);
  });

  it("supports the other two apis", async () => {
    const { settings, models } = make();
    await settings.addEndpoint(ep({ name: "Gateway A", api: "anthropic-messages" }));
    await settings.addEndpoint(ep({ name: "Gateway B", api: "openai-responses" }));
    expect(models.getModel("gateway-a", "llama-3")!.api).toBe("anthropic-messages");
    expect(models.getModel("gateway-b", "llama-3")!.api).toBe("openai-responses");
    await expect(settings.addEndpoint(ep({ name: "C", api: "bedrock" }))).rejects.toThrow(/api must be one of/);
  });

  it("is not configured without a key unless keyless; the stored key resolves", async () => {
    const { settings, models } = make();
    await settings.addEndpoint(ep({ name: "Keyed", keyless: false }));
    await settings.addEndpoint(ep({ name: "Free", keyless: true }));
    expect(await models.checkAuth("keyed")).toBeUndefined();
    expect(await models.checkAuth("free")).toMatchObject({ type: "api_key" });
    expect((await models.getAuth("free"))!.auth.apiKey).toBe(KEYLESS_PLACEHOLDER);
    await settings.updateEndpoint("keyed", { apiKey: "k-123456" });
    expect((await models.getAuth("keyed"))!.auth.apiKey).toBe("k-123456");
    expect(await settings.hasKey("keyed")).toBe(true);
    await settings.updateEndpoint("keyed", { apiKey: null });
    expect(await models.checkAuth("keyed")).toBeUndefined();
  });

  it("a failed settings write does not change the stored key (replace or delete)", async () => {
    const { settings, store } = make();
    await settings.addEndpoint(ep({ name: "Gw", keyless: false, apiKey: "old-key" }));
    expect(await store.read("gw")).toMatchObject({ type: "api_key", key: "old-key" });
    // A directory at settings.json makes the atomic rename fail.
    rmSync(settingsFile());
    mkdirSync(settingsFile());
    await expect(settings.updateEndpoint("gw", { name: "Renamed", apiKey: "new-key" })).rejects.toThrow();
    expect(await store.read("gw")).toMatchObject({ type: "api_key", key: "old-key" });
    expect(settings.endpoint("gw")?.name).toBe("Gw");
    await expect(settings.updateEndpoint("gw", { apiKey: null })).rejects.toThrow();
    expect(await store.read("gw")).toMatchObject({ type: "api_key", key: "old-key" });
  });

  it("a failed credential write rolls the settings back", async () => {
    const { settings } = make();
    await settings.addEndpoint(ep({ name: "Gw", keyless: false, apiKey: "old-key" }));
    // A directory at credentials.json makes the credential store fail.
    rmSync(credsFile());
    mkdirSync(credsFile());
    await expect(settings.updateEndpoint("gw", { name: "Renamed", apiKey: "new-key" })).rejects.toThrow();
    expect(settings.endpoint("gw")?.name).toBe("Gw");
    expect(JSON.parse(readFileSync(settingsFile(), "utf8")).customEndpoints[0].name).toBe("Gw");
  });

  it("update changes models live and clears settings that pointed at removed ones", async () => {
    const { settings, models } = make();
    await settings.addEndpoint(ep());
    await settings.update({ architectModel: "local-lm-studio/llama-3", defaultNodeModel: "local-lm-studio/qwen3-coder" });
    await settings.updateEndpoint("local-lm-studio", { name: "Renamed", models: [{ id: "qwen3-coder" }, { id: "new-one" }] });
    expect(models.getProvider("local-lm-studio")!.name).toBe("Renamed");
    expect(models.getModel("local-lm-studio", "llama-3")).toBeUndefined();
    expect(models.getModel("local-lm-studio", "new-one")).toBeDefined();
    expect(settings.get().architectModel).toBeUndefined();
    expect(settings.get().defaultNodeModel).toBe("local-lm-studio/qwen3-coder");
    await expect(settings.updateEndpoint("nope", { name: "x" })).rejects.toMatchObject({ status: 404 });
  });

  it("delete removes the provider, its stored key and settings that referenced it", async () => {
    const { settings, models, store } = make();
    await settings.addEndpoint({ ...ep(), apiKey: "k-abcdef" });
    await settings.update({ titleModel: "local-lm-studio/llama-3" });
    expect(await store.read("local-lm-studio")).toBeDefined();
    await settings.removeEndpoint("local-lm-studio");
    expect(models.getProvider("local-lm-studio")).toBeUndefined();
    expect(await store.read("local-lm-studio")).toBeUndefined();
    expect(settings.get().titleModel).toBeUndefined();
    expect(settings.get().customEndpoints).toEqual([]);
    expect(readFileSync(credsFile(), "utf8")).not.toContain("k-abcdef");
    await expect(settings.removeEndpoint("local-lm-studio")).rejects.toMatchObject({ status: 404 });
  });

  it("is rebuilt from settings.json on the next start", async () => {
    const first = make();
    await first.settings.addEndpoint(ep());
    const second = make();
    expect(second.models.getModel("local-lm-studio", "qwen3-coder")).toBeDefined();
  });

  it("validates ids, urls and models; ids cannot collide with built-ins", async () => {
    const { settings } = make();
    for (const id of ["anthropic", "openai", "openai-codex"]) await expect(settings.addEndpoint(ep({ id }))).rejects.toThrow(/built-in/);
    await expect(settings.addEndpoint(ep({ id: "Bad Id" }))).rejects.toThrow(/slug/);
    await expect(settings.addEndpoint(ep({ baseUrl: "ftp://x" }))).rejects.toThrow(/http/);
    await expect(settings.addEndpoint(ep({ baseUrl: "http://u:p@x/v1" }))).rejects.toThrow(/credentials/);
    await expect(settings.addEndpoint(ep({ models: [] }))).rejects.toThrow(/at least one/);
    await expect(settings.addEndpoint(ep({ models: [{ id: "a" }, { id: "a" }] }))).rejects.toThrow(/twice/);
    await expect(settings.addEndpoint(ep({ models: [{ id: "a", contextWindow: -1 }] }))).rejects.toThrow(/contextWindow/);
    await expect(settings.addEndpoint(ep({ name: "" }))).rejects.toThrow(/name/);
    await settings.addEndpoint(ep({ id: "mine" }));
    await expect(settings.addEndpoint(ep({ id: "mine" }))).rejects.toMatchObject({ status: 409 });
    // a name that slugs to an existing id gets a free one
    const second = await settings.addEndpoint(ep({ name: "mine" }));
    expect(second.id).toBe("mine-2");
  });

  it("exposes small pure helpers", () => {
    expect(checkBaseUrl("https://api.example.com/v1/")).toEqual({ ok: true, value: "https://api.example.com/v1" });
    expect(checkBaseUrl("localhost:1234").ok).toBe(false);
    expect(checkEndpointId("openai").ok).toBe(false);
    expect(endpointModels({ id: "e", name: "E", baseUrl: "http://x", api: "openai-completions", models: [{ id: "m", contextWindow: 4096 }] })[0]).toMatchObject({ maxTokens: 4096 });
  });
});
