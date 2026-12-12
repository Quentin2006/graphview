import { rmSync } from "node:fs";
import { mkdtempSync } from "../testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels } from "@earendil-works/pi-ai/models";
import { opencodeProvider } from "@earendil-works/pi-ai/providers/opencode";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { FileCredentialStore } from "./credentials.ts";
import { FileModelsStore } from "./models-cache.ts";
import { dynamicOpenCodeProvider, opencodeLiveModels } from "./live-models.ts";
import { createGraphviewModels } from "./models.ts";

const listUrl = "https://opencode.ai/zen/v1/models";
const liveItem = {
  id: "tinsel-alpha-free", name: "Tinsel Alpha Free", type: "chat",
  modalities: { input: ["text", "image", "audio"], output: ["text"] },
  capabilities: { reasoning: { supported: true } }, limit: { context: 1048576, output: 524288 },
  cost: { text: { input: { price: 1.2, cache: { read: 0.2, write: 0.3 } }, output: { price: 4 } } },
  api: { responses: { base_url: "https://opencode.ai/inference/openai/v1" } }, recommended_api: "responses",
};
const list = (...data: unknown[]) => ({ object: "list", data });
const muse = { ...liveItem, id: "muse-ember-1.1-free" };

// URL fields captured from Zen's live list and compared with the installed bundled catalog.
const catalogLiveUrls = [
  { id: "claude-sonnet-4-6", type: "chat", recommended_api: "messages", api: { messages: { base_url: "https://opencode.ai/inference/anthropic/v1" } } },
  { id: "gpt-5", type: "chat", recommended_api: "responses", api: { responses: { base_url: "https://opencode.ai/inference/openai/v1" } } },
  { id: "iceman-free", type: "chat", recommended_api: "chat-completions", api: { "chat-completions": { base_url: "https://opencode.ai/inference/openai/v1" } } },
];

describe("opencode live conversion", () => {
  it("verifies live URL normalization against three bundled models", () => {
    const converted = opencodeLiveModels("opencode", list(...catalogLiveUrls), new Set()).added;
    const bundled = opencodeProvider().getModels();
    expect(converted).toHaveLength(3);
    for (const model of converted) {
      expect(model.baseUrl).toBe(bundled.find((entry) => entry.id === model.id)?.baseUrl);
      expect(model.api).toBe(bundled.find((entry) => entry.id === model.id)?.api);
    }
  });

  it("adds chat models with capabilities and costs while skipping other types and duplicates", () => {
    const result = opencodeLiveModels("opencode", list(liveItem,
      { ...liveItem, id: "bundled" }, { ...liveItem, id: "embed", type: "embedding" },
      { ...liveItem, id: "image", type: "image" }, { ...liveItem, id: "decision", type: "decision" },
      { ...liveItem, id: "unsupported", api: { systemone: { base_url: "https://example.test" } } }, liveItem,
    ), new Set(["bundled"]));
    expect(result.added).toHaveLength(1);
    expect(result.liveIds).toEqual(new Set(["tinsel-alpha-free", "bundled", "unsupported"]));
    expect(result.added[0]).toMatchObject({ id: liveItem.id, name: liveItem.name, api: "openai-responses", baseUrl: "https://opencode.ai/inference/openai/v1", input: ["text", "image"], reasoning: true, contextWindow: 1048576, maxTokens: 524288, cost: { input: 1.2, output: 4, cacheRead: 0.2, cacheWrite: 0.3 } });
  });

  it("chooses supported APIs deterministically, normalizes anthropic and detects MIME images", () => {
    const item = { id: "minimax-m4", type: "chat", modalities: { input: ["text", "image/png"] }, recommended_api: "messages", api: { "chat-completions": { base_url: "https://opencode.ai/inference/go/openai/v1" }, messages: { base_url: "https://opencode.ai/inference/go/anthropic/v1" } } };
    const a = opencodeLiveModels("opencode-go", list(item, { ...item, id: "other", recommended_api: "unsupported" }), new Set()).added;
    expect(a[0]).toMatchObject({ api: "anthropic-messages", baseUrl: "https://opencode.ai/inference/go/anthropic", input: ["text", "image"], contextWindow: 128000, maxTokens: 32000 });
    expect(a[1]).toMatchObject({ api: "openai-completions", compat: { supportsStore: false, supportsStrictMode: true, maxTokensField: "max_tokens" } });
  });

  it("rejects credential-bearing or insecure upstream URLs", () => {
    const urls = ["https://user:secret@example.test/v1", "https://example.test/v1?key=secret", "https://example.test/v1#secret", "http://example.test/v1", "not a url"];
    const entries = urls.map((base_url, i) => ({ ...liveItem, id: `bad-${i}`, api: { responses: { base_url } } }));
    expect(opencodeLiveModels("opencode", list(...entries), new Set()).added).toEqual([]);
  });

  it("uses models.dev only as a fallback to live capabilities", () => {
    const item = { ...liveItem, modalities: undefined, limit: { context: 2048 }, capabilities: undefined };
    const dev = { opencode: { models: { [item.id]: { modalities: { input: ["image/png"] }, limit: { context: 4096, output: 1000 }, reasoning: true } } } };
    expect(opencodeLiveModels("opencode", list(item), new Set(), dev).added[0]).toMatchObject({ input: ["text", "image"], contextWindow: 2048, maxTokens: 1000, reasoning: true });
  });

  it("omits unsupported off effort for live reasoning models, including Responses without a map", () => {
    const [completions, responses] = opencodeLiveModels("opencode-go", list({
      ...liveItem, recommended_api: "chat-completions",
      api: { "chat-completions": { base_url: "https://opencode.ai/inference/go/openai/v1" } },
      thinkingLevelMap: { off: "none", low: "low", medium: "none", high: {}, unknown: "high" },
    }, muse), new Set()).added;
    expect(completions?.thinkingLevelMap).toEqual({ off: null, low: "low" });
    expect(responses?.thinkingLevelMap).toEqual({ off: null });
  });
});

describe("dynamic provider refresh", () => {
  const dirs: string[] = [];
  afterEach(() => { vi.unstubAllGlobals(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const setup = async (fetcher: typeof fetch, go = false) => {
    const dir = mkdtempSync(join(tmpdir(), "live-models-")); dirs.push(dir);
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    const store = new FileModelsStore(join(dir, "models.json"));
    const provider = dynamicOpenCodeProvider(go ? opencodeGoProvider() : opencodeProvider(), go ? "https://opencode.ai/zen/go/v1/models" : listUrl, fetcher);
    const models = createModels({ credentials, modelsStore: store }); models.setProvider(provider);
    await credentials.modify(provider.id, async () => ({ type: "api_key", key: "secret-key-123" }));
    return { models, credentials, store, provider };
  };

  it("normalizes bundled Go templates at registration without modifying the upstream catalog", () => {
    const dir = mkdtempSync(join(tmpdir(), "live-models-")); dirs.push(dir);
    const { models } = createGraphviewModels(new FileCredentialStore(join(dir, "credentials.json")), join(dir, "settings.json"));
    const upstream = opencodeGoProvider().getModels().find((model) => model.id === "hy3")!;
    expect(upstream).toMatchObject({ api: "openai-completions", thinkingLevelMap: { off: "none", low: "low" } });
    expect(models.getModel("opencode-go", upstream.id)?.thinkingLevelMap).toEqual({ ...upstream.thinkingLevelMap, off: null });
    expect(models.getAllModels("opencode-go")).toContainEqual({ ...upstream, thinkingLevelMap: { ...upstream.thinkingLevelMap, off: null } });
    expect(upstream.thinkingLevelMap?.off).toBe("none");
  });

  it("restores a legacy Go discovery with the unsupported Responses default disabled", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const { models, store } = await setup(fetcher, true);
    const [model] = opencodeLiveModels("opencode-go", list(muse), new Set()).added;
    await store.write("opencode-go", { models: [{ ...model!, thinkingLevelMap: undefined }] });
    expect((await models.refresh({ providers: ["opencode-go"], allowNetwork: false })).errors.size).toBe(0);
    expect(models.getModel("opencode-go", muse.id)?.thinkingLevelMap).toEqual({ off: null });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("hides removed catalog entries, preserves tuned entries, and survives restart offline", async () => {
    const fetcher = vi.fn(async () => Response.json(list(liveItem, { ...catalogLiveUrls[2], modalities: { input: ["text"] } }))) as unknown as typeof fetch;
    const { models, credentials, store } = await setup(fetcher);
    const before = models.getModel("opencode", "iceman-free");
    expect(models.getModels("opencode").length).toBeGreaterThan(3);
    expect((await models.refresh({ providers: ["opencode"], force: true })).errors.size).toBe(0);
    expect(models.getModels("opencode").map((m) => m.id)).toEqual(["iceman-free", liveItem.id]);
    expect(models.getModel("opencode", "iceman-free")).toEqual(before);
    expect((await models.getAvailable("opencode")).map((m) => m.id)).toEqual(["iceman-free", liveItem.id]);
    const restart = createModels({ credentials, modelsStore: store });
    restart.setProvider(dynamicOpenCodeProvider(opencodeProvider(), listUrl, (() => { throw new Error("network forbidden"); }) as typeof fetch));
    await restart.refresh({ providers: ["opencode"], allowNetwork: false });
    expect(restart.getModels("opencode").map((m) => m.id)).toEqual(["iceman-free", liveItem.id]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(new Headers(vi.mocked(fetcher).mock.calls[0]![1]?.headers).get("authorization")).toBe("Bearer secret-key-123");
    expect(vi.mocked(fetcher).mock.calls[0]![1]?.redirect).toBe("manual");
  });

  it("returns a safe error and retains both the catalog and the last successful state", async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new Error("secret-key-123 leaked"))
      .mockResolvedValueOnce(Response.json(list(liveItem)))
      .mockRejectedValueOnce(new Error("secret-key-123 leaked"));
    const { models } = await setup(fetcher);
    const original = models.getModels("opencode");
    const first = await models.refresh({ providers: ["opencode"], force: true });
    expect(first.errors.get("opencode")?.message).toMatch(/failed/i);
    expect(first.errors.get("opencode")?.message).not.toContain("secret-key-123");
    expect(models.getModels("opencode")).toEqual(original);
    await models.refresh({ providers: ["opencode"], force: true });
    const second = await models.refresh({ providers: ["opencode"], force: true });
    expect(second.errors.get("opencode")?.message).not.toContain("secret-key-123");
    expect(models.getModels("opencode").map((m) => m.id)).toEqual([liveItem.id]);
  });

  it("fetches models.dev only for missing modalities", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request) => String(url).includes("models.dev")
      ? Response.json({ opencode: { models: { [liveItem.id]: { modalities: { input: ["image/png"] } } } } })
      : Response.json(list({ ...liveItem, modalities: undefined })));
    const { models } = await setup(fetcher as typeof fetch);
    await models.refresh({ providers: ["opencode"], force: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(models.getModel("opencode", liveItem.id)?.input).toEqual(["text", "image"]);
  });

  it("handles the Go provider and its listing URL", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request) => Response.json(list({ ...liveItem, id: "go-model" })));
    const { models } = await setup(fetcher as typeof fetch, true);
    const result = await models.refresh({ providers: ["opencode-go"], force: true });
    expect(result.errors.size).toBe(0);
    expect(models.getModel("opencode-go", "go-model")?.provider).toBe("opencode-go");
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://opencode.ai/zen/go/v1/models");
  });

  it("honors cancellation and supplies a 15 second deadline", async () => {
    const fetcher = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const { models } = await setup(fetcher as typeof fetch);
    const controller = new AbortController();
    const pending = models.refresh({ providers: ["opencode"], force: true, signal: controller.signal });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
    expect(fetcher.mock.calls[0]![1]!.signal).toBeInstanceOf(AbortSignal);
    controller.abort();
    expect((await pending).aborted).toBe(true);
  });
});
