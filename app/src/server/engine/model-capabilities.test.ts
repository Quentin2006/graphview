import { describe, expect, it, vi } from "vitest";
import { detectCapabilities, fetchModelsDev, lookupModelsDev, mergeCapabilities, type ModelsDevCatalog } from "./model-capabilities.ts";

describe("detectCapabilities", () => {
  it("reads OpenCode metadata", () => {
    expect(detectCapabilities({ id: "tinsel-alpha-free", type: "chat", modalities: { input: ["text", "image", "application/pdf"] }, limit: { context: 1048576, output: 524288 }, capabilities: { reasoning: { supported: true } } })).toEqual({ images: true, contextWindow: 1048576, maxTokens: 524288, reasoning: true });
  });
  it("recognizes text-only modalities", () => expect(detectCapabilities({ modalities: { input: ["text"] } })).toEqual({ images: false }));
  it("recognizes image MIME types", () => expect(detectCapabilities({ modalities: { input: ["text", "image/png"] } })).toEqual({ images: true }));
  it("reads OpenRouter metadata", () => expect(detectCapabilities({ architecture: { input_modalities: ["text", "image"] }, context_length: 123, top_provider: { max_completion_tokens: 45 }, name: " Model " })).toEqual({ images: true, contextWindow: 123, maxTokens: 45, name: "Model" }));
  it("reads Copilot metadata", () => expect(detectCapabilities({ capabilities: { supports: { vision: true } } })).toEqual({ images: true }));
  it("reads LM Studio metadata", () => expect(detectCapabilities({ type: "vlm" })).toEqual({ images: true }));
  it("reads Ollama metadata", () => expect(detectCapabilities({ capabilities: ["completion", "vision"] })).toEqual({ images: true }));
  it("reads llama.cpp metadata", () => expect(detectCapabilities({ modalities: { vision: true } })).toEqual({ images: true }));
  it("reads direct vision flags", () => {
    expect(detectCapabilities({ vision: true })).toEqual({ images: true });
    expect(detectCapabilities({ supports_vision: true })).toEqual({ images: true });
    expect(detectCapabilities({ vision: false })).toEqual({});
  });
  it("does not invent metadata", () => expect(detectCapabilities({ id: "x" })).toEqual({}));
  it.each([null, 5, "x", []])("ignores garbage %j", (item) => expect(detectCapabilities(item)).toEqual({}));
  it("prefers positive vision evidence and handles empty arrays", () => {
    expect(detectCapabilities({ modalities: { input: ["text"] }, supports_vision: true })).toEqual({ images: true });
    expect(detectCapabilities({ architecture: { input_modalities: ["text"] } })).toEqual({ images: false });
    expect(detectCapabilities({ modalities: { input: [] } })).toEqual({});
  });
  it("uses first valid numeric, reasoning, and name values", () => {
    expect(detectCapabilities({ limit: { context: 0, output: 1.5 }, context_length: -1, context_window: 100, max_output_tokens: 50, capabilities: { reasoning: { supported: false } }, reasoning: true, name: " ", display_name: " Name " })).toEqual({ contextWindow: 100, maxTokens: 50, reasoning: false, name: "Name" });
    expect(detectCapabilities({ max_context_length: 200, max_tokens: 75 })).toEqual({ contextWindow: 200, maxTokens: 75 });
    expect(detectCapabilities({ max_input_tokens: 300, top_provider: { max_completion_tokens: 80 } })).toEqual({ contextWindow: 300, maxTokens: 80 });
    expect(detectCapabilities({ top_provider: { context_length: 400 }, reasoning: false })).toEqual({ contextWindow: 400, reasoning: false });
    expect(detectCapabilities({ name: "x".repeat(201) })).toEqual({});
  });
});

describe("models.dev", () => {
  const catalog: ModelsDevCatalog = {
    first: { models: { shared: { name: "First", modalities: { input: ["image"] } } } },
    second: { models: { shared: { name: "Second", limit: { context: 100, output: 10 }, reasoning: true } } },
  };
  it("looks up the exact provider first and falls back by id", () => {
    expect(lookupModelsDev(catalog, "second", "shared")).toEqual({ name: "Second", contextWindow: 100, maxTokens: 10, reasoning: true });
    expect(lookupModelsDev(catalog, "missing", "shared")).toEqual({ name: "First", images: true });
    expect(lookupModelsDev(catalog, "first", "missing")).toEqual({});
    expect(lookupModelsDev(undefined, "first", "shared")).toEqual({});
  });
  it("merges detected values first and defaults images to false", () => {
    expect(mergeCapabilities({ images: false, reasoning: false, contextWindow: 10 }, { images: true, reasoning: true, contextWindow: 20, maxTokens: 30, name: "Name" })).toEqual({ images: false, reasoning: false, contextWindow: 10, maxTokens: 30, name: "Name" });
    expect(mergeCapabilities({}, {})).toEqual({ images: false });
    expect(mergeCapabilities({ images: undefined }, { images: true })).toEqual({ images: true });
  });
  it("fetches the catalog with a timeout", async () => {
    const doFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(catalog)));
    expect(await fetchModelsDev(doFetch)).toEqual(catalog);
    expect(doFetch).toHaveBeenCalledWith("https://models.dev/api.json", { signal: expect.any(AbortSignal) });
  });
  it("returns undefined for non-200 responses", async () => {
    expect(await fetchModelsDev(vi.fn<typeof fetch>().mockResolvedValue(new Response("error", { status: 500 })))).toBeUndefined();
  });
  it("returns undefined for invalid JSON", async () => {
    expect(await fetchModelsDev(vi.fn<typeof fetch>().mockResolvedValue(new Response("not json")))).toBeUndefined();
  });
  it("returns undefined for network failure and non-object catalogs", async () => {
    expect(await fetchModelsDev(vi.fn<typeof fetch>().mockRejectedValue(new Error("offline")))).toBeUndefined();
    expect(await fetchModelsDev(vi.fn<typeof fetch>().mockResolvedValue(new Response("[]")))).toBeUndefined();
  });
  it("combines an external abort signal with the timeout", async () => {
    const controller = new AbortController();
    const doFetch = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      expect(init?.signal?.aborted).toBe(true);
      throw new Error("aborted");
    });
    controller.abort();
    expect(await fetchModelsDev(doFetch, controller.signal)).toBeUndefined();
  });
});
