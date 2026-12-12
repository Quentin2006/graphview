import { readFileSync, rmSync } from "node:fs";
import { mkdtempSync } from "../testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { builtinProviders } from "./providers.ts";
import { FileCredentialStore } from "./credentials.ts";
import { FileModelsStore } from "./models-cache.ts";
import { dynamicCatalogProvider, parseEndpointModelList, refreshEndpointModels } from "./live-models-others.ts";
import { SettingsService } from "./settings.ts";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "other-models-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); vi.unstubAllGlobals(); });
const dev = {
  anthropic: { models: { "claude-sonnet-9": { modalities: { input: ["text", "image"], output: ["text"] }, limit: { context: 200000, output: 42000 }, reasoning: true } } },
  openai: { models: {
    "gpt-99": { modalities: { input: ["text", "image"], output: ["text"] }, limit: { context: 99999, output: 4000 } },
    "text-embedding-99": { modalities: { input: ["text"], output: ["text"] } },
    "tts-99": { modalities: { input: ["text"], output: ["text"] } },
    "not-text": { modalities: { input: ["image"], output: ["text"] } },
  } },
};

async function setup(base: ReturnType<typeof anthropicProvider> | ReturnType<typeof openaiProvider>, fetcher: typeof fetch, oauth = false) {
  const dir = temp();
  const credentials = new FileCredentialStore(join(dir, "auth.json"));
  const store = new FileModelsStore(join(dir, "models.json"));
  const provider = dynamicCatalogProvider(base, fetcher);
  const models = createModels({ credentials, modelsStore: store });
  models.setProvider(provider);
  await credentials.modify(provider.id, async () => oauth
    ? { type: "oauth", access: "oauth-secret", refresh: "refresh-secret", expires: Date.now() + 100000 }
    : { type: "api_key", key: "key-secret" });
  return { models, credentials, store, provider };
}

describe("other built-in catalogs", () => {
  it.each([false, true])("refreshes Anthropic with paging and correct auth (oauth=%s)", async (oauth) => {
    const fetcher = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      const u = String(url);
      if (u.includes("models.dev")) return Response.json(dev);
      if (u.includes("after_id=")) return Response.json({ data: [{ id: "claude-sonnet-9", display_name: "New Sonnet" }], has_more: false });
      return Response.json({ data: [{ id: "claude-sonnet-4-6", display_name: "changed" }], has_more: true, last_id: "claude-sonnet-4-6" });
    });
    const base = anthropicProvider();
    const original = base.getModels();
    const { models, credentials, store } = await setup(base, fetcher as typeof fetch, oauth);
    const result = await models.refresh({ providers: ["anthropic"], force: true });
    expect(result.errors.size).toBe(0);
    expect(models.getModels("anthropic").slice(0, original.length)).toEqual(original);
    const added = models.getModel("anthropic", "claude-sonnet-9");
    const sibling = original.find((m) => m.id === "claude-sonnet-5-5")!;
    expect(added).toMatchObject({ name: "New Sonnet", api: sibling.api, baseUrl: sibling.baseUrl, compat: sibling.compat, thinkingLevelMap: sibling.thinkingLevelMap, input: ["text", "image"], contextWindow: 200000, maxTokens: 42000, reasoning: true });
    const headers = new Headers(fetcher.mock.calls[0]![1]?.headers);
    expect(headers.get("anthropic-version")).toBe("2023-06-01");
    expect(headers.get("x-api-key")).toBe(oauth ? null : "key-secret");
    expect(headers.get("authorization")).toBe(oauth ? "Bearer oauth-secret" : null);
    expect(headers.get("anthropic-beta")).toBe(oauth ? "oauth-2025-04-20" : null);
    expect(String(fetcher.mock.calls[1]![0])).toContain("after_id=claude-sonnet-4-6");
    const restart = createModels({ credentials, modelsStore: store });
    restart.setProvider(dynamicCatalogProvider(anthropicProvider(), (() => { throw new Error("network forbidden"); }) as typeof fetch));
    await restart.refresh({ providers: ["anthropic"], allowNetwork: false });
    expect(restart.getModel("anthropic", "claude-sonnet-9")).toEqual(added);
  });

  it("only admits OpenAI text chat models listed by models.dev", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => String(url).includes("models.dev") ? Response.json(dev) : Response.json({ data: ["gpt-99", "text-embedding-99", "tts-99", "unknown", "not-text"].map((id) => ({ id })) }));
    const base = openaiProvider();
    const original = base.getModels();
    const { models } = await setup(base, fetcher as typeof fetch);
    expect((await models.refresh({ force: true })).errors.size).toBe(0);
    expect(models.getModels("openai").slice(0, original.length)).toEqual(original);
    expect(models.getModels("openai").slice(original.length).map((m) => m.id)).toEqual(["gpt-99"]);
    expect(models.getModel("openai", "gpt-99")).toMatchObject({ input: ["text", "image"], contextWindow: 99999 });
    expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get("authorization")).toBe("Bearer key-secret");
    fetcher.mockImplementation(async (url) => String(url).includes("models.dev") ? Response.json(dev) : Response.json({ data: [] }));
    await models.refresh({ force: true });
    expect(models.getModel("openai", "gpt-99")).toBeDefined();
  });

  it("normalizes inherited and cached Anthropic thinking mappings", async () => {
    const base = anthropicProvider();
    const template = { ...base.getModels().find((model) => model.id === "claude-sonnet-5-5")!,
      thinkingLevelMap: { off: "none", low: "low", medium: "none" } };
    const fetcher: typeof fetch = async (url) => String(url).includes("models.dev")
      ? Response.json(dev) : Response.json({ data: [{ id: "claude-sonnet-9" }] });
    const { models, store } = await setup({ ...base, getModels: () => [template] }, fetcher);
    await store.write("anthropic", { models: [{ ...template, id: "cached-sonnet" }] });
    expect((await models.refresh({ force: true })).errors.size).toBe(0);
    for (const id of ["cached-sonnet", "claude-sonnet-9"]) {
      expect(models.getModel("anthropic", id)?.thinkingLevelMap).toEqual({ off: null, low: "low" });
    }
    expect(template.thinkingLevelMap.off).toBe("none");
  });

  it("keeps Codex catalog-only and preserves Copilot's installed provider", () => {
    const providers = builtinProviders();
    expect(providers.find((p) => p.id === "openai-codex")?.refreshModels).toBeUndefined();
    // The installed pi-ai version discovers Copilot account IDs during OAuth login,
    // but does not expose a refreshModels hook.
    expect(providers.find((p) => p.id === "github-copilot")?.auth.oauth).toBeDefined();
    expect(providers.find((p) => p.id === "anthropic")?.refreshModels).toBeTypeOf("function");
    expect(providers.find((p) => p.id === "openai")?.refreshModels).toBeTypeOf("function");
  });

  it("includes a configured Copilot refresh hook without selecting providers explicitly", async () => {
    const dir = temp();
    const credentials = new FileCredentialStore(join(dir, "auth.json"));
    const models = createModels({ credentials });
    const copilot = builtinProviders().find((p) => p.id === "github-copilot")!;
    const refreshModels = vi.fn(async () => {});
    models.setProvider({ ...copilot, refreshModels });
    await models.refresh({ force: true });
    expect(refreshModels.mock.calls).toHaveLength(1); // offline/cache phase only
    refreshModels.mockClear();
    await credentials.modify(copilot.id, async () => ({ type: "api_key", key: "copilot-secret" }));
    await models.refresh({ force: true });
    expect(refreshModels.mock.calls).toHaveLength(2); // configured: cache and network phases
  });

  it("retains prior state and returns a safe error on failure", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("key-secret leaked"));
    const { models } = await setup(anthropicProvider(), fetcher as typeof fetch);
    const before = models.getModels("anthropic");
    const result = await models.refresh({ force: true });
    expect(result.errors.get("anthropic")?.message).not.toContain("key-secret");
    expect(models.getModels("anthropic")).toEqual(before);
  });
});

describe("endpoint refresh", () => {
  it("excludes explicitly non-chat models from discovery", () => {
    expect(parseEndpointModelList({ data: ["unknown", { id: "chat", type: "chat" }, { id: "local", type: "llm" }, { id: "vision", type: "vlm" }, { id: "embed", type: "embedding" }, { id: "image", type: "image" }, { id: "audio", type: "audio" }] })?.models)
      .toEqual(["unknown", "chat", "local", "vision"]);
  });
  it("caps additions at 500 without changing existing models", async () => {
    const dir = temp();
    const store = new FileCredentialStore(join(dir, "auth.json"));
    const models = createModels({ credentials: store });
    const settings = new SettingsService({ models, store, path: join(dir, "settings.json") });
    const existing = Array.from({ length: 499 }, (_, i) => ({ id: `existing-${i}`, reasoning: true }));
    await settings.addEndpoint({ id: "local", name: "Local", baseUrl: "https://local.test/v1", api: "openai-completions", keyless: true, models: existing });
    const fetcher = vi.fn(async (url: string | URL | Request) => String(url).includes("models.dev") ? Response.json({}) : Response.json({ data: ["first", "second"] }));
    const result = await refreshEndpointModels(settings, store, fetcher as typeof fetch);
    expect(result[0]?.added).toEqual(["first"]);
    expect(settings.endpoint("local")?.models).toEqual([...existing, { id: "first" }]);
  });

  it("adds discovered capabilities without changing existing flags, persists and reports failures safely", async () => {
    const dir = temp();
    const store = new FileCredentialStore(join(dir, "auth.json"));
    const models = createModels({ credentials: store });
    const settings = new SettingsService({ models, store, path: join(dir, "settings.json") });
    await settings.addEndpoint({ id: "local", name: "Local", baseUrl: "https://local.test/v1", api: "openai-completions", apiKey: "super-secret", models: [{ id: "old", images: true, reasoning: false, contextWindow: 1234 }] });
    await settings.addEndpoint({ id: "broken", name: "Broken", baseUrl: "https://broken.test/v1", api: "anthropic-messages", apiKey: "another-secret", models: [{ id: "existing" }] });
    const fetcher = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      if (String(url).includes("broken.test")) throw new Error("another-secret leaked");
      if (String(url).includes("models.dev")) return Response.json({ local: { models: { fallback: { modalities: { input: ["text", "image"] } } } } });
      return Response.json({ data: [{ id: "old", modalities: { input: ["text"] }, reasoning: true }, { id: "vision", modalities: { input: ["text", "image"] }, limit: { context: 20000 } }, { id: "fallback" }, "unknown"] });
    });
    const result = await refreshEndpointModels(settings, store, fetcher as typeof fetch);
    expect(result[0]).toEqual({ id: "local", name: "Local", status: "ok", added: ["vision", "fallback", "unknown"] });
    expect(result[1]).toMatchObject({ id: "broken", status: "error", added: [] });
    expect(JSON.stringify(result)).not.toContain("another-secret");
    expect(settings.endpoint("local")?.models).toEqual([{ id: "old", images: true, reasoning: false, contextWindow: 1234 }, { id: "vision", images: true, contextWindow: 20000 }, { id: "fallback", images: true }, { id: "unknown" }]);
    expect(models.getModel("local", "vision")?.input).toEqual(["text", "image"]);
    expect(readFileSync(settings.path, "utf8")).toContain('"vision"');
    expect(new Headers(fetcher.mock.calls.find(([url]) => String(url).includes("local.test"))?.[1]?.headers).get("authorization")).toBe("Bearer super-secret");
    expect(new Headers(fetcher.mock.calls.find(([url]) => String(url).includes("broken.test"))?.[1]?.headers).get("x-api-key")).toBe("another-secret");
  });
});
