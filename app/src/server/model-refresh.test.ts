import { rmSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.ts";
import { FileCredentialStore } from "./engine/credentials.ts";
import { FileModelsStore } from "./engine/models-cache.ts";
import { createGraphviewModels } from "./engine/models.ts";
import { listAvailableModels } from "./engine/prompt.ts";
import type { ModelsRefreshResult, ModelOption, SettingsView } from "../shared/settings.ts";

const secret = "sk-refresh-SECRET-0123456789";
const item = {
  id: "brand-new-vision", type: "chat", name: "Vision", recommended_api: "responses",
  api: { responses: { base_url: "https://opencode.ai/inference/openai/v1" } },
};
let dir: string;
let built: ReturnType<typeof createGraphviewModels>;
let app: ReturnType<typeof createApp>;
let failOpenAI: boolean;
let fetcher: ReturnType<typeof vi.fn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "model-refresh-"));
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "OPENCODE_API_KEY", "COPILOT_GITHUB_TOKEN"]) vi.stubEnv(name, "");
  failOpenAI = false;
  fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://opencode.ai/zen/v1/models") return Response.json({ data: [item] });
    if (url === "https://models.dev/api.json") return Response.json({ opencode: { models: { [item.id]: { modalities: { input: ["text", "image"] } } } } });
    if (url === "https://api.openai.com/v1/models" && failOpenAI) throw new Error(secret);
    if (url === "http://example.test/v1/models") return Response.json({ data: [{ id: "new-endpoint", modalities: { input: ["text", "image"] } }] });
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const store = new FileCredentialStore(join(dir, "credentials.json"));
  const modelsStore = new FileModelsStore(join(dir, "models.json"));
  built = createGraphviewModels(store, join(dir, "settings.json"), modelsStore);
  app = createApp({ projectDir: dir, settings: { ...built, fetch: fetcher as typeof fetch } });
});

afterEach(async () => {
  await app.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const post = (body?: unknown) => app.request("/api/models/refresh", { method: "POST", ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });

describe("model refresh API", () => {
  it("diffs the live OpenCode list, reports skipped providers, and exposes updated models and timestamp without secrets", async () => {
    await built.store.modify("opencode", async () => ({ type: "api_key", key: secret }));
    const old = built.models.getModels("opencode").map((m) => `opencode/${m.id}`);
    const response = await post();
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain(secret);
    const result = JSON.parse(text) as ModelsRefreshResult;
    expect(result.providers.find((p) => p.id === "opencode")).toMatchObject({ status: "ok", added: ["opencode/brand-new-vision"], removed: old });
    expect(result.providers.find((p) => p.id === "anthropic")).toMatchObject({ status: "skipped", added: [], removed: [] });
    const modelsResponse = await app.request("/api/models");
    const modelsText = await modelsResponse.text();
    expect(modelsText).not.toContain(secret);
    expect(JSON.parse(modelsText) as ModelOption[]).toContainEqual(expect.objectContaining({ ref: "opencode/brand-new-vision", images: true }));
    expect(await listAvailableModels(built.models)).toContainEqual(expect.objectContaining({ ref: "opencode/brand-new-vision" }));
    const settingsResponse = await app.request("/api/settings");
    const settingsText = await settingsResponse.text();
    expect(settingsText).not.toContain(secret);
    expect((JSON.parse(settingsText) as SettingsView).modelsRefreshedAt).toBe(result.refreshedAt);
  });

  it("isolates a failed provider, never reveals its key, and keeps other providers working", async () => {
    failOpenAI = true;
    for (const id of ["opencode", "openai"]) await built.store.modify(id, async () => ({ type: "api_key", key: secret }));
    const response = await post({ providers: ["openai", "opencode"] });
    const text = await response.text();
    expect(text).not.toContain(secret);
    const result = JSON.parse(text) as ModelsRefreshResult;
    expect(result.providers.find((p) => p.id === "openai")).toMatchObject({ status: "error", error: expect.any(String) });
    expect(result.providers.find((p) => p.id === "openai")!.error!.length).toBeLessThanOrEqual(300);
    expect(result.providers.find((p) => p.id === "opencode")).toMatchObject({ status: "ok", added: ["opencode/brand-new-vision"] });
  });

  it("selects configured endpoints without contacting unselected endpoints", async () => {
    await built.settings.addEndpoint({ id: "local-one", name: "Local", baseUrl: "http://example.test/v1", keyless: true, models: [{ id: "old" }] });
    await built.settings.addEndpoint({ id: "not-selected", name: "Other", baseUrl: "http://other.test/v1", keyless: true, models: [{ id: "old" }] });
    const response = await post({ providers: ["local-one"] });
    const result = await response.json() as ModelsRefreshResult;
    expect(result.providers).toEqual([expect.objectContaining({ id: "local-one", status: "ok", added: ["local-one/new-endpoint"], removed: [] })]);
    expect(built.models.getModel("local-one", "new-endpoint")?.input).toContain("image");
    expect(fetcher.mock.calls.some(([url]) => String(url).includes("other.test"))).toBe(false);
  });

  it("reports catalog-only providers as static after configuration", async () => {
    await built.store.modify("openai-codex", async () => ({ type: "oauth", access: "access-token", refresh: "refresh-token", expires: Date.now() + 60_000 }));
    const result = await (await post({ providers: ["openai-codex"] })).json() as ModelsRefreshResult;
    expect(result.providers).toEqual([expect.objectContaining({ id: "openai-codex", status: "static", added: [], removed: [] })]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps a cancelled auth check from changing a completed result", async () => {
    const { refreshAllModels } = await import("./engine/model-refresh.ts");
    let resolveAuth!: (value: { source: string; type: "api_key" }) => void;
    const check = new Promise<{ source: string; type: "api_key" }>((resolve) => { resolveAuth = resolve; });
    vi.spyOn(built.models, "checkAuth").mockReturnValue(check);
    const controller = new AbortController();
    const pending = refreshAllModels(built, { providers: ["opencode"], signal: controller.signal });
    controller.abort();
    const result = await pending;
    expect(result.providers[0]?.status).toBe("error");
    resolveAuth({ source: "test", type: "api_key" });
    await check;
    await Promise.resolve();
    expect(result.providers[0]?.status).toBe("error");
  });

  it("does not invoke builtin refresh when only an endpoint is selected", async () => {
    await built.settings.addEndpoint({ id: "local-one", name: "Local", baseUrl: "http://example.test/v1", keyless: true, models: [{ id: "old" }] });
    const refresh = vi.spyOn(built.models, "refresh");
    await post({ providers: ["local-one"] });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("validates bodies and permits an empty request", async () => {
    for (const invalid of [{ providers: "openai" }, { providers: [1] }, [], null]) expect((await post(invalid)).status).toBe(400);
    expect((await app.request("/api/models/refresh", { method: "POST", body: "{" })).status).toBe(400);
    expect((await post({ providers: [] })).status).toBe(200);
  });

  it("refreshes in the background when a key is saved", async () => {
    const response = await app.request("/api/providers/opencode/key", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: secret }) });
    expect(await response.text()).not.toContain(secret);
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(built.models.getModel("opencode", item.id)).toBeDefined());
    expect(fetcher).toHaveBeenCalled();
  });
});
