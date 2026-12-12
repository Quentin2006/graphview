import type { ModelsStore } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { FileCredentialStore } from "./credentials.ts";
import { FileModelsStore } from "./models-cache.ts";
import { PoolRegistry, PooledModels } from "./pool.ts";
import { builtinProviders, registerEndpoint } from "./providers.ts";
import { SettingsService } from "./settings.ts";

/** Multi-account provider pool is opt-in until it has shipped one release (design H8). */
export function providerPoolEnabled(env = process.env): boolean {
  return /^(1|true|on)$/i.test(env.GRAPHVIEW_PROVIDER_POOL ?? "");
}

/**
 * Real-provider Models wired to Graphview's own credential store only (never ~/.pi):
 * anthropic (OAuth + key), openai (key), openai-codex (ChatGPT subscription) and every custom endpoint in settings.json.
 * Custom endpoints can be added/changed/removed later through `settings` and are live immediately.
 * With GRAPHVIEW_PROVIDER_POOL on, the engine sees the multi-account facade instead of the raw collection.
 */
export function createGraphviewModels(store = new FileCredentialStore(), settingsFile?: string, modelsStore: ModelsStore = new FileModelsStore()) {
  const inner = createModels({ credentials: store, modelsStore });
  let settings: SettingsService | undefined;
  const pooled = providerPoolEnabled()
    ? new PooledModels(new PoolRegistry({
      inner,
      store,
      settings: {
        accounts: () => settings?.accounts() ?? {},
        saveAccounts: (provider, accounts) => settings ? settings.saveAccounts(provider, accounts) : Promise.resolve(),
      },
    }))
    : undefined;
  const models: MutableModels = pooled ?? inner;
  if (!pooled) for (const p of builtinProviders()) inner.setProvider(p);
  settings = new SettingsService({ models, store, ...(settingsFile ? { path: settingsFile } : {}) });
  if (pooled) for (const p of builtinProviders()) pooled.setProvider(p);
  for (const ep of settings.get().customEndpoints) registerEndpoint(models, ep);
  return { models, store, settings, modelsStore };
}
