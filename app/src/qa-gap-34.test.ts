import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SettingsApiError, settingsErrText, getSettings, putSettings, putRunSettings, getModels,
  getPodmanStatus, getProviders, putProviderKey, deleteProviderCredential, startLogin, getLogin,
  answerLogin, cancelLogin, createEndpoint, updateEndpoint, deleteEndpoint, probeEndpoint, testEndpoint, endpointProbeInput,
} from "./client/settingsApi.ts";
import type { SettingsView } from "./shared/settings.ts";

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sampleSettings = { architectModel: null, defaultNodeModel: null, titleModel: null, subagentModel: null, verifyModel: null, effective: { architectModel: null, defaultNodeModel: null, titleModel: null, subagentModel: null, verifyModel: null }, ready: false, customEndpoints: [], modelsRefreshedAt: null } satisfies SettingsView;

describe("settings API contract", () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal("fetch", fetchMock); });
  afterEach(() => vi.unstubAllGlobals());

  it("sends GET settings with abort signal and returns decoded view", async () => {
    fetchMock.mockResolvedValue(ok(sampleSettings));
    const controller = new AbortController();
    await expect(getSettings(controller.signal)).resolves.toEqual(sampleSettings);
    expect(fetchMock).toHaveBeenCalledWith("/api/settings", { method: "GET", signal: controller.signal });
  });

  it("sends JSON bodies and supports reset/run endpoints", async () => {
    fetchMock.mockResolvedValueOnce(ok(sampleSettings)).mockResolvedValueOnce(ok({ maxAttempts: 4 }));
    const patch = { architectModel: "vendor/model", run: { maxAttempts: 4 } };
    await putSettings(patch);
    await putRunSettings({ maxAttempts: 4 });
    expect(fetchMock.mock.calls).toEqual([
      ["/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }],
      ["/api/settings/run", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxAttempts: 4 }) }],
    ]);
  });

  it("covers reads, optional refresh, URL encoding and endpoint/login verbs", async () => {
    fetchMock.mockImplementation(async () => ok({}));
    await getModels(); await getPodmanStatus(); await getPodmanStatus(true); await getProviders();
    await putProviderKey("a/b", "secret"); await deleteProviderCredential("a/b");
    await startLogin("a/b", "oauth"); await getLogin("s/1"); await answerLogin("s/1", { promptId: "p", text: "x" }); await cancelLogin("s/1");
    await createEndpoint({ name: "Test", baseUrl: "https://example.test", models: [] });
    await updateEndpoint("id/x", { apiKey: null }); await deleteEndpoint("id/x");
    await probeEndpoint({ baseUrl: "https://example.test" }); await testEndpoint("id/x"); await testEndpoint("id/x", "m");
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ["/api/models", "GET"], ["/api/podman/status", "GET"], ["/api/podman/status?refresh=1", "GET"], ["/api/providers", "GET"],
      ["/api/providers/a%2Fb/key", "PUT"], ["/api/providers/a%2Fb/credential", "DELETE"], ["/api/providers/a%2Fb/login", "POST"],
      ["/api/logins/s%2F1", "GET"], ["/api/logins/s%2F1/answer", "POST"], ["/api/logins/s%2F1", "DELETE"],
      ["/api/endpoints", "POST"], ["/api/endpoints/id%2Fx", "PUT"], ["/api/endpoints/id%2Fx", "DELETE"],
      ["/api/endpoints/probe", "POST"], ["/api/endpoints/id%2Fx/test", "POST"], ["/api/endpoints/id%2Fx/test", "POST"],
    ]);
    expect(fetchMock.mock.calls[4][1]?.body).toBe(JSON.stringify({ key: "secret" }));
    expect(fetchMock.mock.calls[14][1]?.body).toBe(JSON.stringify({}));
    expect(fetchMock.mock.calls[15][1]?.body).toBe(JSON.stringify({ model: "m" }));
  });

  it("probes a saved endpoint by id alone, without baseUrl", async () => {
    fetchMock.mockResolvedValue(ok({ models: [] }));
    await probeEndpoint({ endpointId: "stored" });
    expect(fetchMock.mock.calls[0][1]?.body).toBe(JSON.stringify({ endpointId: "stored" }));
  });

  it("only reuses a stored key via endpointId while baseUrl/api still match the saved endpoint", () => {
    const saved = { baseUrl: "https://example.test/v1", api: "openai-completions" as const };
    const base = { id: "stored", saved, baseUrl: saved.baseUrl, api: saved.api, useStoredKey: true };
    expect(endpointProbeInput(base)).toEqual({ baseUrl: saved.baseUrl, api: saved.api, endpointId: "stored" });
    expect(endpointProbeInput({ ...base, baseUrl: `${saved.baseUrl}/` }).endpointId).toBe("stored");
    expect(endpointProbeInput({ ...base, baseUrl: "https://other.test/v1" })).toEqual({ baseUrl: "https://other.test/v1", api: saved.api });
    expect(endpointProbeInput({ ...base, api: "anthropic-messages" })).toEqual({ baseUrl: saved.baseUrl, api: "anthropic-messages" });
    expect(endpointProbeInput({ ...base, useStoredKey: false }).endpointId).toBeUndefined();
    expect(endpointProbeInput({ ...base, id: null, saved: null }).endpointId).toBeUndefined();
    expect(endpointProbeInput({ ...base, apiKey: "typed" })).toMatchObject({ apiKey: "typed", endpointId: "stored" });
  });

  it("decodes API errors, falls back for malformed error bodies and preserves network errors", async () => {
    fetchMock.mockResolvedValueOnce(ok({ errors: ["bad", 7] }, 422));
    const apiError = await putSettings({}).catch((e: unknown) => e);
    expect(apiError).toBeInstanceOf(SettingsApiError);
    expect(apiError).toMatchObject({ status: 422, errors: ["bad", "7"], message: "bad; 7" });
    expect(settingsErrText(apiError)).toBe("bad; 7");

    fetchMock.mockResolvedValueOnce(new Response("not json", { status: 503, statusText: "Unavailable" }));
    await expect(getModels()).rejects.toMatchObject({ status: 503, errors: ["Unavailable"] });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 500, statusText: "" }));
    await expect(getModels()).rejects.toMatchObject({ errors: ["HTTP 500"] });
    const network = new Error("offline"); fetchMock.mockRejectedValueOnce(network);
    await expect(getModels()).rejects.toBe(network);
    expect(settingsErrText(network)).toBe("offline");
    expect(settingsErrText("unknown")).toBe("unknown");
  });
});
