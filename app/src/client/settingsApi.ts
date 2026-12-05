import { useCallback, useEffect, useState } from "react";
import type {
  CustomEndpoint, EndpointInput, EndpointPatch, LoginAnswer, LoginStarted, LoginState, LoginType, ModelOption, ModelsRefreshResult,
  PodmanStatus, PrBackend, ProbeInput, ProbeResult, ProviderStatus, SettingsPatch, SettingsView, TestResult, RunSettings,
} from "../shared/settings.ts";

export type {
  CustomEndpoint, EndpointInput, EndpointPatch, LoginAnswer, LoginState, LoginType, ModelOption,
  PodmanStatus, PrBackend, ProbeInput, ProbeResult, ProviderStatus, SettingsPatch, SettingsView, TestResult,
};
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
export const getModels = (signal?: AbortSignal) => send("GET", "/api/models", undefined, signal).then((r) => json<ModelOption[]>(r));
export const refreshModels = (providers?: string[]) => send("POST", "/api/models/refresh", { providers }).then((r) => json<ModelsRefreshResult>(r));
/** Cached Podman detection; `refresh` forces a recheck (the dialog's Re-check button). */
export const getPodmanStatus = (refresh = false, signal?: AbortSignal) =>
  send("GET", `/api/podman/status${refresh ? "?refresh=1" : ""}`, undefined, signal).then((r) => json<PodmanStatus>(r));
export const getProviders = (signal?: AbortSignal) => send("GET", "/api/providers", undefined, signal).then((r) => json<ProviderStatus[]>(r));
export const putProviderKey = (id: string, key: string) =>
  send("PUT", `/api/providers/${enc(id)}/key`, { key }).then((r) => json<ProviderStatus>(r));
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
export const testEndpoint = (id: string, model?: string) =>
  send("POST", `/api/endpoints/${enc(id)}/test`, model ? { model } : {}).then((r) => json<TestResult>(r));

/* --- useModels: GET /models loaded once, cached module-level ---------------- */

let cache: ModelOption[] | null = null;
let cacheError = "";
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function load(force: boolean): Promise<void> {
  if (inflight) return force ? inflight.then(() => load(true)) : inflight;
  if (cache && !force) return Promise.resolve();
  inflight = getModels()
    .then((m) => { cache = m; cacheError = ""; })
    .catch((e) => { cacheError = settingsErrText(e); })
    .finally(() => { inflight = null; notify(); });
  notify();
  return inflight;
}

/** Drop the cached model list and reload it (call after accounts or endpoints change). */
export function reloadModels(): Promise<void> { return load(true); }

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
    void load(false);
    return () => { listeners.delete(l); };
  }, []);
  const refresh = useCallback(() => load(true), []);
  return { models: cache ?? [], loading: inflight !== null || (cache === null && !cacheError), error: cacheError, refresh };
}
