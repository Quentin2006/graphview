import { useCallback, useEffect, useState } from "react";
import type {
  CustomEndpoint, EndpointApi, EndpointInput, EndpointPatch, HostReview, LoginAnswer, LoginStarted, LoginState, LoginType, ModelOption, ModelsRefreshResult,
  PodmanStatus, PrBackend, ProbeInput, ProbeResult, ProviderStatus, SettingsPatch, SettingsView, TestResult, RunSettings, WebhookStatus,
} from "../shared/settings.ts";
import type { RuntimeId } from "../shared/runtime.ts";
import type { AutomationCreateInput, AutomationPatch, AutomationRecord } from "../shared/automations.ts";
import type { DoctorReport } from "../shared/doctor.ts";
import type { LibraryListResult } from "./libraryApi.ts";

export type { AutomationCreateInput, AutomationPatch, AutomationRecord } from "../shared/automations.ts";

export type {
  CustomEndpoint, EndpointInput, EndpointPatch, HostReview, LoginAnswer, LoginState, LoginType, ModelOption,
  PodmanStatus, PrBackend, ProbeInput, ProbeResult, ProviderStatus, SettingsPatch, SettingsView, TestResult, WebhookStatus,
};
export type { RuntimeId } from "../shared/runtime.ts";
export type {
  EndpointApi, EndpointModel, LoginEvent, LoginPrompt, ModelRole, ModelSettings,
} from "../shared/settings.ts";

/** Error of a settings route; `errors` mirrors the server's {errors:[...]} body. */
export class SettingsApiError extends Error {
  status: number;
  errors: string[];
  constructor(status: number, errors: string[]) {
    super(errors.join("; "));
    this.status = status;
    this.errors = errors;
  }
}

/** Readable text of anything thrown by the settings client. */
export const settingsErrText = (e: unknown): string =>
  e instanceof SettingsApiError ? e.errors.join("; ") : e instanceof Error ? e.message : String(e);

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errors = (body as { errors?: unknown }).errors;
    throw new SettingsApiError(res.status, Array.isArray(errors) && errors.length ? errors.map(String) : [res.statusText || `HTTP ${res.status}`]);
  }
  return body as T;
}

const send = (method: string, path: string, body?: unknown, signal?: AbortSignal) =>
  fetch(path, {
    method,
    signal,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });

const enc = encodeURIComponent;

export const getSettings = (signal?: AbortSignal) => send("GET", "/api/settings", undefined, signal).then((r) => json<SettingsView>(r));
export const putSettings = (patch: SettingsPatch) => send("PUT", "/api/settings", patch).then((r) => json<SettingsView>(r));
export const putRunSettings = (patch: NonNullable<SettingsPatch["run"]>) =>
  send("PUT", "/api/settings/run", patch).then((r) => json<RunSettings>(r));
/** Server-side notify webhook status; the URL itself is never returned. */
export const getWebhookStatus = (signal?: AbortSignal) => send("GET", "/api/settings/webhook", undefined, signal).then((r) => json<WebhookStatus>(r));
/** Set (`url`) or clear (`null`) the server-side notify webhook URL. */
export const putWebhookUrl = (webhookUrl: string | null) =>
  send("PUT", "/api/settings/webhook", { webhookUrl }).then((r) => json<WebhookStatus>(r));
export const getModels = (signal?: AbortSignal) => send("GET", "/api/models", undefined, signal).then((r) => json<ModelOption[]>(r));
export const refreshModels = (providers?: string[]) => send("POST", "/api/models/refresh", { providers }).then((r) => json<ModelsRefreshResult>(r)).then(async (result) => { markModelsStale(); await load(true).catch(() => {}); return result; });
/** Cached Podman detection; `refresh` forces a recheck (the dialog's Re-check button). */
export const getPodmanStatus = (refresh = false, signal?: AbortSignal) =>
  send("GET", `/api/podman/status${refresh ? "?refresh=1" : ""}`, undefined, signal).then((r) => json<PodmanStatus>(r));
/** Environment doctor report for the current (or given) project; `refresh` re-probes the runtime. */
export const getDoctor = (projectId?: string | null, refresh = false, signal?: AbortSignal) => {
  const q = new URLSearchParams();
  if (projectId) q.set("project", projectId);
  if (refresh) q.set("refresh", "1");
  const query = q.toString();
  return send("GET", `/api/doctor${query ? `?${query}` : ""}`, undefined, signal).then((r) => json<DoctorReport>(r));
};
export const getProviders = (signal?: AbortSignal) => send("GET", "/api/providers", undefined, signal).then((r) => json<ProviderStatus[]>(r));
export const putProviderKey = (id: string, key: string) =>
  send("PUT", `/api/providers/${enc(id)}/key`, { key }).then((r) => json<ProviderStatus & { warning?: string }>(r));
export const deleteProviderCredential = (id: string) =>
  send("DELETE", `/api/providers/${enc(id)}/credential`).then((r) => json<ProviderStatus>(r));

export const startLogin = (id: string, type: LoginType) =>
  send("POST", `/api/providers/${enc(id)}/login`, { type }).then((r) => json<LoginStarted>(r));
export const getLogin = (sid: string, signal?: AbortSignal) =>
  send("GET", `/api/logins/${enc(sid)}`, undefined, signal).then((r) => json<LoginState>(r));
export const answerLogin = (sid: string, answer: LoginAnswer) =>
  send("POST", `/api/logins/${enc(sid)}/answer`, answer).then((r) => json<{ ok: true }>(r));
export const cancelLogin = (sid: string) =>
  send("DELETE", `/api/logins/${enc(sid)}`).then((r) => json<{ ok: true }>(r));

export const createEndpoint = (input: EndpointInput) =>
  send("POST", "/api/endpoints", input).then((r) => json<CustomEndpoint>(r));
export const updateEndpoint = (id: string, patch: EndpointPatch) =>
  send("PUT", `/api/endpoints/${enc(id)}`, patch).then((r) => json<CustomEndpoint>(r));
export const deleteEndpoint = (id: string) =>
  send("DELETE", `/api/endpoints/${enc(id)}`).then((r) => json<{ ok: true }>(r));
export const probeEndpoint = (input: ProbeInput) =>
  send("POST", "/api/endpoints/probe", input).then((r) => json<ProbeResult>(r));
/** Probe body for the endpoint form: reuse the stored key via endpointId only while baseUrl/api still match the saved endpoint; an unsaved edit probes the typed values without it (the server rejects a mismatched pair). Trailing slashes don't count as an edit. */
export const endpointProbeInput = (input: {
  id: string | null; saved: { baseUrl: string; api: EndpointApi } | null;
  baseUrl: string; api: EndpointApi; apiKey?: string; useStoredKey: boolean;
}): ProbeInput => {
  const baseUrl = input.baseUrl.trim();
  const strip = (u: string) => u.replace(/\/+$/, "");
  const endpointId = input.useStoredKey && input.id && input.saved && strip(baseUrl) === strip(input.saved.baseUrl) && input.api === input.saved.api ? input.id : undefined;
  return { baseUrl, api: input.api, ...(input.apiKey ? { apiKey: input.apiKey } : {}), ...(endpointId ? { endpointId } : {}) };
};
export const testEndpoint = (id: string, model?: string) =>
  send("POST", `/api/endpoints/${enc(id)}/test`, model ? { model } : {}).then((r) => json<TestResult>(r));

/* --- Automations: project-scoped, on the per-project API base (see api.ts) -------------------- */

const automationBase = (projectId: string) => `/api/projects/${enc(projectId)}/automations`;

export const listAutomations = (projectId: string, signal?: AbortSignal) =>
  send("GET", automationBase(projectId), undefined, signal).then((r) => json<AutomationRecord[]>(r));

/** The server forces `projectId` from the route; the caller only supplies the rest. */
export const createAutomation = (projectId: string, input: Omit<AutomationCreateInput, "projectId">) =>
  send("POST", automationBase(projectId), { ...input, projectId }).then((r) => json<AutomationRecord>(r));

export const updateAutomation = (projectId: string, id: string, patch: AutomationPatch) =>
  send("PUT", `${automationBase(projectId)}/${enc(id)}`, patch).then((r) => json<AutomationRecord>(r));

export const setAutomationEnabled = (projectId: string, id: string, enabled: boolean) =>
  updateAutomation(projectId, id, { enabled });

export const deleteAutomation = (projectId: string, id: string) =>
  send("DELETE", `${automationBase(projectId)}/${enc(id)}`).then((r) => json<{ ok: true }>(r));

export const runAutomationNow = (projectId: string, id: string) =>
  send("POST", `${automationBase(projectId)}/${enc(id)}/run-now`).then((r) => json<AutomationRecord>(r));

/** Template names usable as an automation target in this project (GET /library?kind=template), plus blocked ids. */
export const listAutomationTemplates = (projectId: string, signal?: AbortSignal) =>
  send("GET", `/api/projects/${enc(projectId)}/library?kind=template`, undefined, signal).then((r) => json<LibraryListResult>(r));

/* --- project secrets: names only, values write-only ------------------------- */

const secretsBase = (projectId: string | null) => projectId ? `/api/projects/${enc(projectId)}/secrets` : "/api/secrets";

export interface SecretsView { names: string[] }

export const listSecrets = (projectId: string | null, signal?: AbortSignal) =>
  send("GET", secretsBase(projectId), undefined, signal).then((r) => json<SecretsView>(r));

/** Store (or replace) one secret. The server never returns the value. */
export const putSecret = (projectId: string | null, name: string, value: string) =>
  send("PUT", `${secretsBase(projectId)}/${enc(name)}`, { value }).then((r) => json<{ name: string }>(r));

export const deleteSecret = (projectId: string | null, name: string) =>
  send("DELETE", `${secretsBase(projectId)}/${enc(name)}`).then((r) => json<{ ok: true }>(r));

/* --- useModels: GET /models loaded once, cached module-level ---------------- */

let cache: ModelOption[] | null = null;
let cacheError = "";
let cacheStale = false;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function load(force: boolean): Promise<void> {
  if (inflight) return force ? inflight.then(() => load(true)) : inflight;
  if (cache && !force) return Promise.resolve();
  inflight = getModels()
    .then((m) => { cache = m; cacheError = ""; cacheStale = false; })
    .catch((e) => { cacheError = settingsErrText(e); })
    .finally(() => { inflight = null; notify(); });
  notify();
  return inflight;
}

/** Drop the cached model list and reload it (call after accounts or endpoints change). */
export function reloadModels(): Promise<void> { return load(true); }

/** Mark the module cache stale (a refresh happened elsewhere); next useModels subscribes reloads. */
export function markModelsStale() { cacheStale = true; }

export interface UseModels {
  models: ModelOption[];
  loading: boolean;
  error: string;
  refresh: () => Promise<void>;
}

/** Models of configured providers. Fetched once per page load, shared by all callers. */
export function useModels(): UseModels {
  const [, setTick] = useState(0);
  useEffect(() => {
    const l = () => setTick((n) => n + 1);
    listeners.add(l);
    // Reload if a refresh happened since the cache was populated (e.g. POST
    // /models/refresh from elsewhere): otherwise pickers serve the stale list.
    void load(cacheStale).catch(() => {});
    return () => { listeners.delete(l); };
  }, []);
  const refresh = useCallback(() => load(true), []);
  return { models: cache ?? [], loading: inflight !== null || (cache === null && !cacheError), error: cacheError, refresh };
}
