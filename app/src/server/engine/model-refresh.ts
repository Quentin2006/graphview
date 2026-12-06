import type { CredentialStore, ModelsStore } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { ModelsRefreshResult, ProviderRefresh } from "../../shared/settings.ts";
import { refreshEndpointModels } from "./live-models-others.ts";
import { lastCheckedAt } from "./models-cache.ts";
import type { SettingsService } from "./settings.ts";

let refreshedAt: string | null = null;
let generation = 0;

export function lastRefreshedAt(): string | null { return refreshedAt; }

/** Initialize the in-memory timestamp from the persisted cache without overwriting a newer run. */
export async function initializeModelsRefreshedAt(store: ModelsStore, providerIds: string[]): Promise<number | undefined> {
  const started = generation;
  const checked = await lastCheckedAt(store, providerIds);
  if (checked !== undefined && started === generation && !refreshedAt) {
    const date = new Date(checked);
    if (Number.isFinite(date.getTime())) refreshedAt = date.toISOString();
  }
  return checked;
}

export async function refreshAllModels(
  deps: { models: MutableModels; settings: SettingsService; store: CredentialStore; modelsStore: ModelsStore; fetch?: typeof fetch },
  opts?: { providers?: string[]; force?: boolean; signal?: AbortSignal },
): Promise<ModelsRefreshResult> {
  const { models, settings, store } = deps;
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(opts?.signal ? [opts.signal] : [])]);
  const selected = opts?.providers ? new Set(opts.providers) : undefined;
  const endpoints = settings.get().customEndpoints;
  const endpointIds = new Set(endpoints.map((ep) => ep.id));
  const providers = models.getProviders().filter((p) => !selected || selected.has(p.id));
  const aborted = new Promise<void>((resolve) => {
    if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const before = new Map(providers.map((p) => [p.id, new Set(models.getModels(p.id).map((m) => `${p.id}/${m.id}`))]));
  const results = new Map<string, ProviderRefresh>();
  const configured = new Set<string>();
  await Promise.race([Promise.all(providers.map(async (p) => {
    try {
      const auth = await models.checkAuth(p.id, { signal });
      if (signal.aborted) return;
      if (auth) configured.add(p.id);
      results.set(p.id, { id: p.id, name: p.name, status: !auth ? "skipped" : endpointIds.has(p.id) || p.refreshModels ? "ok" : "static", added: [], removed: [] });
    } catch {
      if (!signal.aborted) results.set(p.id, { id: p.id, name: p.name, status: "error", added: [], removed: [], error: "Failed to check provider configuration" });
    }
  })), aborted]);
  for (const p of providers) if (!results.has(p.id)) {
    results.set(p.id, { id: p.id, name: p.name, status: "error", added: [], removed: [], error: "Model refresh timed out or was cancelled" });
  }
  const builtinIds = providers.filter((p) => !endpointIds.has(p.id) && configured.has(p.id) && p.refreshModels).map((p) => p.id);
  const endpointSelected = new Set(providers.filter((p) => endpointIds.has(p.id) && configured.has(p.id)).map((p) => p.id));
  // refreshEndpointModels takes a SettingsService; restrict its snapshot without changing the live service.
  const endpointSettings = Object.create(settings) as SettingsService;
  endpointSettings.get = () => ({ ...settings.get(), customEndpoints: endpoints.filter((ep) => endpointSelected.has(ep.id)) });
  endpointSettings.endpoint = settings.endpoint.bind(settings);
  endpointSettings.appendEndpointModels = settings.appendEndpointModels.bind(settings);
  const tasks = [
    (async () => {
      if (!builtinIds.length || signal.aborted) return;
      try {
        const result = await models.refresh({ providers: builtinIds, force: opts?.force, allowNetwork: true, signal });
        for (const id of builtinIds) {
          if (result.errors.has(id) || result.aborted) {
            const item = results.get(id)!;
            item.status = "error";
            item.error = "Failed to refresh provider model list";
          }
        }
      } catch {
        for (const id of builtinIds) {
          const item = results.get(id)!;
          item.status = "error";
          item.error = "Failed to refresh provider model list";
        }
      }
    })(),
    (async () => {
      try {
        const entries = await refreshEndpointModels(endpointSettings, store, deps.fetch ?? fetch, signal);
        if (signal.aborted) return;
        for (const entry of entries) if (entry.status === "error") {
          const item = results.get(entry.id);
          if (item) { item.status = "error"; item.error = "Failed to refresh endpoint model list"; }
        }
      } catch {
        for (const id of endpointSelected) {
          const item = results.get(id)!;
          item.status = "error";
          item.error = "Failed to refresh endpoint model list";
        }
      }
    })(),
  ];
  // Also bound implementations that ignore the signal.
  await Promise.race([Promise.all(tasks), aborted]);
  if (signal.aborted) for (const id of [...builtinIds, ...endpointSelected]) {
    const item = results.get(id)!;
    if (item.status === "ok") { item.status = "error"; item.error = "Model refresh timed out or was cancelled"; }
  }
  for (const p of providers) {
    const item = results.get(p.id)!;
    const old = before.get(p.id)!;
    const current = new Set(models.getModels(p.id).map((m) => `${p.id}/${m.id}`));
    item.added = [...current].filter((ref) => !old.has(ref));
    item.removed = [...old].filter((ref) => !current.has(ref));
  }
  refreshedAt = new Date().toISOString();
  generation++;
  return { refreshedAt, providers: providers.map((p) => results.get(p.id)!) };
}
